import type { PositionSource } from './shadeController.js';
import type {
  CharacteristicValue,
  Logging,
  PlatformAccessory,
  Service,
} from 'homebridge';

import { HubPosition, type PowerViewShade, type ShadePositions } from './powerviewHub.js';
import type { PowerViewPlatform } from './platform.js';
import {
  MAX_POSITION_KINDS,
  POSITION_KIND_ERROR,
  decodeBase64Name,
  formatShadeFirmware,
  resolveBatteryReading,
} from './shadeUtils.js';
import { ShadeKind, SUBTYPE, type ShadeContext } from './settings.js';

type PositionMap = Partial<Record<HubPosition, number>> | null;

export class PowerViewPlatformAccessory {
  private lastShade?: PowerViewShade;
  private lastLoggedPositions?: string;

  constructor(
    private readonly platform: PowerViewPlatform,
    public readonly accessory: PlatformAccessory<ShadeContext>,
    private readonly log: Logging,
  ) {
    this.configure();
    this.updateAccessoryInformation();
  }

  /** `Transom North (8517)`: how log lines name this shade. */
  private get label(): string {
    return this.platform.shadeLabel(this.shadeId);
  }

  private get Service() {
    return this.platform.Service;
  }

  private get Characteristic() {
    return this.platform.Characteristic;
  }

  get shadeId(): number {
    return this.accessory.context.shadeId;
  }

  get shadeType(): ShadeKind {
    return this.accessory.context.shadeType;
  }

  set shadeType(type: ShadeKind) {
    this.accessory.context.shadeType = type;
  }

  /**
   * Finds a Window Covering service by subtype, including cached accessories that
   * predate subtypes (empty subtype on a single covering service).
   */
  private resolveWindowCoveringService(subtype: string): Service | undefined {
    const match = this.accessory.getServiceById(this.Service.WindowCovering, subtype);
    if (match) {
      return match;
    }

    if (subtype === SUBTYPE.BOTTOM) {
      const legacy = this.accessory.getService(this.Service.WindowCovering);
      if (legacy && legacy.subtype !== SUBTYPE.TOP) {
        return legacy;
      }
    }

    return undefined;
  }

  private ensureWindowCoveringService(subtype: string, displayName?: string): Service {
    const existing = this.resolveWindowCoveringService(subtype);
    if (existing) {
      if (displayName) {
        existing.setCharacteristic(this.Characteristic.Name, displayName);
      }
      return existing;
    }

    return this.accessory.addService(
      this.Service.WindowCovering,
      displayName ?? this.accessory.displayName,
      subtype,
    );
  }

  /** Undo an accepted HomeKit target when the hub rejects the write. */
  restoreTarget(position: HubPosition): void {
    const service = this.resolveWindowCoveringService(position === HubPosition.TOP ? SUBTYPE.TOP : SUBTYPE.BOTTOM);
    if (!service) {
      return;
    }
    const c = this.Characteristic;
    if (position !== HubPosition.VANES) {
      const value = service.getCharacteristic(c.CurrentPosition).value;
      if (typeof value === 'number') {
        this.applyCoveringPosition(service, value);
      }
      return;
    }
    const [target, current] = this.shadeType === ShadeKind.VERTICAL
      ? [c.TargetVerticalTiltAngle, c.CurrentVerticalTiltAngle]
      : [c.TargetHorizontalTiltAngle, c.CurrentHorizontalTiltAngle];
    const value = service.getCharacteristic(current).value;
    if (typeof value === 'number') {
      service.updateCharacteristic(target, value);
    }
  }

  /**
   * Offers HoldPosition (stop) where the hub honours it, and drops it elsewhere.
   *
   * Build 827 (Gen 1) answers `motion: "stop"` with a 200 and lets the shade
   * finish its move, so offering Hold there claims a stop that never happens.
   * Build 1056 (Gen 2) halts the shade. Called again once the hub's generation
   * is known, since cached accessories are configured before it is.
   */
  applyStopSupport(): void {
    const services = [
      this.resolveWindowCoveringService(SUBTYPE.BOTTOM),
      this.resolveWindowCoveringService(SUBTYPE.TOP),
    ].filter((service): service is Service => service !== undefined);

    for (const service of services) {
      if (!this.platform.stopEnabled) {
        if (service.testCharacteristic(this.Characteristic.HoldPosition)) {
          service.removeCharacteristic(service.getCharacteristic(this.Characteristic.HoldPosition));
        }
        continue;
      }

      service
        .getCharacteristic(this.Characteristic.HoldPosition)
        .removeAllListeners('set')
        .on('set', (value, callback) => {
          if (value !== true && value !== 1) {
            callback(null);
            return;
          }
          void this.platform.stopShade(this.shadeId).then(
            () => callback(null),
            (err) => callback(err instanceof Error ? err : new Error(String(err))),
          );
        });
    }
  }

  /** Ends any reported travel where the tile now stands, until the shade is asked. */
  reportStopped(): void {
    for (const subtype of [SUBTYPE.BOTTOM, SUBTYPE.TOP]) {
      const service = this.resolveWindowCoveringService(subtype);
      if (!service) {
        continue;
      }
      const current = service.getCharacteristic(this.Characteristic.CurrentPosition).value;
      if (typeof current === 'number') {
        service.updateCharacteristic(this.Characteristic.TargetPosition, current);
      }
      service.updateCharacteristic(
        this.Characteristic.PositionState,
        this.Characteristic.PositionState.STOPPED,
      );
    }
  }

  private wireIdentify(): void {
    const info = this.accessory.getService(this.Service.AccessoryInformation);
    if (!info) {
      return;
    }

    info
      .getCharacteristic(this.Characteristic.Identify)
      .removeAllListeners('set')
      .on('set', () => {
        void this.platform.jogShadeOnIdentify(this.shadeId);
      });
  }

  /** Reports a shade at rest: current and target agree, nothing in motion. */
  private applyCoveringPosition(service: Service, value: number): void {
    if (Number.isNaN(value)) {
      return;
    }

    service.setCharacteristic(this.Characteristic.CurrentPosition, value);
    service.updateCharacteristic(this.Characteristic.TargetPosition, value);
    service.setCharacteristic(
      this.Characteristic.PositionState,
      this.Characteristic.PositionState.STOPPED,
    );
  }

  /**
   * Reports a shade on its way somewhere: target is where it is headed, current
   * stays where it actually is, and the state says which way it is travelling.
   *
   * Without this the plugin wrote the commanded position straight into
   * CurrentPosition, so the Home app showed the shade arrived the instant the
   * command was sent while the motor still had seconds of travel left.
   */
  reportMovement(position: HubPosition, from: number, to: number): void {
    const service = position === HubPosition.TOP
      ? this.resolveWindowCoveringService(SUBTYPE.TOP)
      : this.resolveWindowCoveringService(SUBTYPE.BOTTOM);
    if (!service) {
      return;
    }

    service.updateCharacteristic(this.Characteristic.TargetPosition, to);
    service.updateCharacteristic(this.Characteristic.CurrentPosition, from);
    service.updateCharacteristic(
      this.Characteristic.PositionState,
      to > from
        ? this.Characteristic.PositionState.INCREASING
        : this.Characteristic.PositionState.DECREASING,
    );
  }

  /** Reports arrival at `value`, ending a movement started by reportMovement. */
  reportArrival(position: HubPosition, value: number): void {
    const service = position === HubPosition.TOP
      ? this.resolveWindowCoveringService(SUBTYPE.TOP)
      : this.resolveWindowCoveringService(SUBTYPE.BOTTOM);
    if (service) {
      this.applyCoveringPosition(service, value);
    }
  }

  configure(): void {
    const shadeId = this.shadeId;
    const topDisplayName = this.lastShade?.secondaryName
      ? decodeBase64Name(this.lastShade.secondaryName, this.accessory.displayName)
      : undefined;

    const service = this.ensureWindowCoveringService(SUBTYPE.BOTTOM);
    // Seed from the restored cache. Slamming this to 0 would undo the whole
    // point of persisting positions: HomeKit renders 0 as "fully closed".
    this.applyCoveringPosition(
      service,
      this.platform.getCachedPosition(shadeId, HubPosition.BOTTOM) ?? 0,
    );

    service
      .getCharacteristic(this.Characteristic.CurrentPosition)
      .removeAllListeners('get')
      .on('get', (callback) => {
        void this.platform.getPosition(shadeId, HubPosition.BOTTOM, callback);
      });

    service
      .getCharacteristic(this.Characteristic.TargetPosition)
      .removeAllListeners('set')
      .on('set', (value, callback) => {
        void this.platform.setPosition(shadeId, HubPosition.BOTTOM, value as number, callback, 'accepted');
      });

    if (this.shadeType === ShadeKind.HORIZONTAL) {
      service
        .getCharacteristic(this.Characteristic.CurrentHorizontalTiltAngle)
        .setProps({ minValue: 0 })
        .removeAllListeners('get')
        .on('get', (callback) => {
          void this.platform.getPosition(shadeId, HubPosition.VANES, callback);
        });

      service
        .getCharacteristic(this.Characteristic.TargetHorizontalTiltAngle)
        .setProps({ minValue: 0 })
        .removeAllListeners('set')
        .on('set', (value, callback) => {
          void this.platform.setPosition(shadeId, HubPosition.VANES, value as number, callback, 'accepted');
        });
    } else {
      this.resetOptionalTiltCharacteristics(service, 'horizontal');
    }

    if (this.shadeType === ShadeKind.VERTICAL) {
      service
        .getCharacteristic(this.Characteristic.CurrentVerticalTiltAngle)
        .removeAllListeners('get')
        .on('get', (callback) => {
          void this.platform.getPosition(shadeId, HubPosition.VANES, callback);
        });

      service
        .getCharacteristic(this.Characteristic.TargetVerticalTiltAngle)
        .removeAllListeners('set')
        .on('set', (value, callback) => {
          void this.platform.setPosition(shadeId, HubPosition.VANES, value as number, callback, 'accepted');
        });
    } else {
      this.resetOptionalTiltCharacteristics(service, 'vertical');
    }

    let topService = this.resolveWindowCoveringService(SUBTYPE.TOP);
    if (this.shadeType === ShadeKind.TOP_BOTTOM) {
      if (!topService) {
        topService = this.ensureWindowCoveringService(SUBTYPE.TOP, topDisplayName);
      } else if (topDisplayName) {
        topService.setCharacteristic(this.Characteristic.Name, topDisplayName);
      }
      this.applyCoveringPosition(
        topService,
        this.platform.getCachedPosition(shadeId, HubPosition.TOP) ?? 0,
      );

      topService
        .getCharacteristic(this.Characteristic.CurrentPosition)
        .removeAllListeners('get')
        .on('get', (callback) => {
          void this.platform.getPosition(shadeId, HubPosition.TOP, callback);
        });

      topService
        .getCharacteristic(this.Characteristic.TargetPosition)
        .removeAllListeners('set')
        .on('set', (value, callback) => {
          void this.platform.setPosition(shadeId, HubPosition.TOP, value as number, callback, 'accepted');
        });
    } else if (topService) {
      this.accessory.removeService(topService);
    }

    this.applyStopSupport();
    this.wireIdentify();
    this.updateAccessoryInformation();
  }

  private resetOptionalTiltCharacteristics(
    service: Service,
    axis: 'horizontal' | 'vertical',
  ): void {
    const targets = axis === 'horizontal'
      ? [
        this.Characteristic.TargetHorizontalTiltAngle,
        this.Characteristic.CurrentHorizontalTiltAngle,
      ]
      : [
        this.Characteristic.TargetVerticalTiltAngle,
        this.Characteristic.CurrentVerticalTiltAngle,
      ];

    for (const characteristic of targets) {
      if (service.testCharacteristic(characteristic)) {
        const ch = service.getCharacteristic(characteristic);
        service.removeCharacteristic(ch);
        service.addOptionalCharacteristic(characteristic);
      }
    }
  }

  /**
   * HomeKit shows battery % via a linked {@link Service.Battery} service (not on Window Covering).
   * AccessoryInformation.StatusLowBattery alone only drives the low-battery warning state.
   */
  private updateBatteryService(shade: PowerViewShade | undefined): void {
    const reading = shade
      ? resolveBatteryReading(shade.batteryStatus, shade.batteryStrength)
      : undefined;

    const existing = this.accessory.getService(this.Service.Battery);
    if (!reading) {
      if (existing) {
        this.accessory.removeService(existing);
      }
      return;
    }

    const batteryService = existing
      ?? this.accessory.addService(this.Service.Battery, `${this.accessory.displayName} Battery`);

    batteryService
      .updateCharacteristic(this.Characteristic.BatteryLevel, reading.level)
      .updateCharacteristic(
        this.Characteristic.StatusLowBattery,
        reading.low
          ? this.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
          : this.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL,
      );

    const chargingState = reading.mainsPowered
      ? this.Characteristic.ChargingState.NOT_CHARGEABLE
      : this.Characteristic.ChargingState.NOT_CHARGING;
    batteryService.updateCharacteristic(this.Characteristic.ChargingState, chargingState);

    const primary = this.resolveWindowCoveringService(SUBTYPE.BOTTOM)
      ?? this.accessory.getService(this.Service.WindowCovering);
    if (primary && typeof primary.addLinkedService === 'function') {
      try {
        primary.addLinkedService(batteryService);
      } catch {
        // Already linked or platform does not support linking.
      }
    }
  }

  updateAccessoryInformation(shade?: PowerViewShade): void {
    const shadeData = shade ?? this.lastShade;
    let info = this.accessory.getService(this.Service.AccessoryInformation);
    if (!info) {
      info = this.accessory.addService(this.Service.AccessoryInformation);
    }

    info.setCharacteristic(this.Characteristic.Manufacturer, 'Hunter Douglas');
    info.setCharacteristic(
      this.Characteristic.Model,
      this.platform.hubVersion ?? 'PowerView',
    );
    info.setCharacteristic(this.Characteristic.SerialNumber, String(this.shadeId));

    const firmwareRevision = formatShadeFirmware(shadeData?.firmware);
    if (firmwareRevision) {
      info.setCharacteristic(this.Characteristic.FirmwareRevision, firmwareRevision);
    }

    // StatusLowBattery is not a valid characteristic on AccessoryInformation; setting
    // it here made Homebridge log a warning for every shade on every refresh. The
    // Battery service (below) is the correct and only place for it.
    this.updateBatteryService(shadeData);
  }

  batteryDescription(): string {
    const shade = this.lastShade;
    const reading = resolveBatteryReading(shade?.batteryStatus, shade?.batteryStrength);
    return reading
      ? `${reading.level}% (batteryStatus=${shade?.batteryStatus ?? 'unknown'}, batteryStrength=${shade?.batteryStrength ?? 'unknown'})`
      : 'unknown';
  }

  updateShadeValues(shade: PowerViewShade, current = false, source: PositionSource = 'hub'): PositionMap {
    // A position-only timeout is not a new battery reading. Never merge
    // individual fields from different replies: old status can override fresh strength.
    if (shade.timedOut && shade.batteryStatus == null && shade.batteryStrength == null) {
      shade = { ...shade,
        batteryStatus: this.lastShade?.batteryStatus,
        batteryStrength: this.lastShade?.batteryStrength,
      };
    }
    this.lastShade = shade;

    if (shade.secondaryName && this.shadeType === ShadeKind.TOP_BOTTOM) {
      const topService = this.resolveWindowCoveringService(SUBTYPE.TOP);
      const topName = decodeBase64Name(shade.secondaryName, this.accessory.displayName);
      if (topService) {
        topService.setCharacteristic(this.Characteristic.Name, topName);
      }
    }

    this.updateAccessoryInformation(shade);

    return this.applyHubPositions(shade.id, shade.positions, current, source);
  }

  /**
   * Applies hub-format positions to the HomeKit characteristics.
   *
   * Separate from updateShadeValues because a scene knows its members' target
   * positions but nothing about their batteries or firmware — and
   * updateAccessoryInformation removes the Battery service when handed a shade
   * with no battery fields.
   */
  applyHubPositions(
    shadeId: number,
    hubPositions: ShadePositions | undefined,
    current = false,
    source: PositionSource = 'hub',
  ): PositionMap {
    const shade = { id: shadeId, positions: hubPositions } as PowerViewShade;
    const positions: PositionMap = {};

    if (!shade.positions) {
      this.platform.cachePositions(shade.id, positions, source);
      return positions;
    }

    // Logged only on change: this fires on every read, and four identical
    // lines in twelve seconds is noise, not signal.
    const serialised = JSON.stringify(shade.positions);
    if (serialised !== this.lastLoggedPositions) {
      this.lastLoggedPositions = serialised;
      this.log.info('Shade %s reported positions %s', this.label, serialised);
    }

    // Bounded rather than stopping at the first gap: the old loop broke on a
    // missing posKind and silently dropped every kind after it.
    const slots = Array.from({ length: MAX_POSITION_KINDS }, (_, index) => index + 1);
    // The bottom rail goes first because applying it resets the tilt. Taken in
    // the hub's own order, a vane value listed before it would be wiped.
    const isBottom = (slot: number) => shade.positions?.[`posKind${slot}`] === HubPosition.BOTTOM;
    slots.sort((a, b) => Number(isBottom(b)) - Number(isBottom(a)));

    for (const i of slots) {
      const position = shade.positions[`posKind${i}`];
      if (position == null) {
        continue;
      }

      if (position === POSITION_KIND_ERROR) {
        this.platform.warnPositionKindErrorOnce(shade.id);
        continue;
      }

      const hubValue = shade.positions[`position${i}`];
      if (typeof hubValue !== 'number' || !Number.isFinite(hubValue)) {
        // A NaN here would reach the position map, where it defeats
        // positionMapsEqual (NaN !== NaN) and rewrites the cache on every read.
        this.log.warn(
          'Shade %s reported position kind %d with no usable value (%s)',
          this.label, position, String(hubValue),
        );
        continue;
      }

      if (position === HubPosition.BOTTOM) {
        positions[HubPosition.BOTTOM] = Math.round(100 * hubValue / 65535);
        const service = this.resolveWindowCoveringService(SUBTYPE.BOTTOM);
        if (!service) {
          this.log.warn('No bottom Window Covering service for shade %s', this.label);
          continue;
        }

        if (!Number.isNaN(positions[HubPosition.BOTTOM])) {
          if (current) {
            this.log.info('Shade %s: setting position to %d', this.label, positions[HubPosition.BOTTOM]);
          }
          this.applyCoveringPosition(service, positions[HubPosition.BOTTOM]!);
        } else {
          this.log.warn('Shade %s: invalid position value %s', this.label, String(positions[HubPosition.BOTTOM]));
        }

        if (this.shadeType === ShadeKind.HORIZONTAL && current) {
          service.setCharacteristic(this.Characteristic.CurrentHorizontalTiltAngle, 0);
          service.updateCharacteristic(this.Characteristic.TargetHorizontalTiltAngle, 0);
        }

        if (this.shadeType === ShadeKind.VERTICAL && current) {
          service.setCharacteristic(this.Characteristic.CurrentVerticalTiltAngle, 0);
          service.updateCharacteristic(this.Characteristic.TargetVerticalTiltAngle, 0);
        }
      }

      if (position === HubPosition.VANES && this.shadeType === ShadeKind.HORIZONTAL) {
        positions[HubPosition.VANES] = Math.round(90 * hubValue / 32767);
        const service = this.resolveWindowCoveringService(SUBTYPE.BOTTOM);
        if (!service) {
          continue;
        }

        // The covering position is not touched here. Forcing it to 0 clobbered
        // whatever the BOTTOM kind set earlier in this same loop, so a tilted
        // shade reported itself fully closed while the cache held the truth.

        if (current && !Number.isNaN(positions[HubPosition.VANES])) {
          service.setCharacteristic(
            this.Characteristic.CurrentHorizontalTiltAngle,
            positions[HubPosition.VANES]!,
          );
        }
        if (!Number.isNaN(positions[HubPosition.VANES])) {
          service.updateCharacteristic(
            this.Characteristic.TargetHorizontalTiltAngle,
            positions[HubPosition.VANES]!,
          );
        }
      }

      if (position === HubPosition.VANES && this.shadeType === ShadeKind.VERTICAL) {
        positions[HubPosition.VANES] = 90 - Math.round(180 * hubValue / 65535);
        const service = this.resolveWindowCoveringService(SUBTYPE.BOTTOM);
        if (!service) {
          continue;
        }

        if (current) {
          service.setCharacteristic(
            this.Characteristic.CurrentVerticalTiltAngle,
            positions[HubPosition.VANES]!,
          );
        }
        service.updateCharacteristic(
          this.Characteristic.TargetVerticalTiltAngle,
          positions[HubPosition.VANES]!,
        );
      }

      if (position === HubPosition.TOP && this.shadeType === ShadeKind.TOP_BOTTOM) {
        positions[HubPosition.TOP] = Math.round(100 * hubValue / 65535);
        const service = this.resolveWindowCoveringService(SUBTYPE.TOP);
        if (!service) {
          continue;
        }

        if (!Number.isNaN(positions[HubPosition.TOP])) {
          this.applyCoveringPosition(service, positions[HubPosition.TOP]!);
        }
      }
    }

    this.platform.cachePositions(shade.id, positions, source);
    return positions;
  }
}

export type CharacteristicCallback = (
  error: Error | null,
  value?: CharacteristicValue,
) => void;
