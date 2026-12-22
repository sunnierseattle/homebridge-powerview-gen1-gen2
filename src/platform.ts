import { RefreshScheduler } from './refreshScheduler.js';
import { ShadeController, type PositionSource } from './shadeController.js';
import { Inventory } from './inventory.js';
import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  Service,
} from 'homebridge';

import {
  HubError,
  HubErrorCode,
  formatError,
  isHubError,
  logError,
} from './errors.js';
import {
  detectGen3Gateway,
  type HubCapabilities,
  probeHubCapabilities,
} from './hubCapabilities.js';
import {
  HubPosition,
  PowerViewHub,
  type PowerViewScene,
  type PowerViewSceneMember,
  type PowerViewShade,
} from './powerviewHub.js';
import {
  PowerViewPlatformAccessory,
  type CharacteristicCallback,
} from './platformAccessory.js';
import {
  POSITION_KIND_ERROR,
  type BatteryPollSettings,
  type PositionMap,
  type QuietHours,
  decodeBase64Name,
  isWithinQuietHours,
  lookupPosition,
  msUntilNextDailyRun,
  positionMapsEqual,
  positionsSettled,
  resolveBatteryPollSettings,
  resolveHubHost,
  isSceneExcluded,
  resolveQuietHours,
  resolveSceneExclusions,
  unmatchedSceneExclusions,
  type SceneExclusions,
  resolveShadeCapability,
  resolveStopCommand,
  shadeKindForCapability,
  sanitizePositionMap,
  formatSceneLabel,
  formatShadeLabel,
} from './shadeUtils.js';
import {
  PLUGIN_NAME,
  PLATFORM_NAME,
  SHADE_POLL_INTERVAL_MS,
  BACKGROUND_REFRESH_INTERVAL_MS,
  STOP_FINAL_READ_MS,
  STOP_SETTLED_TOLERANCE,
  STOP_SETTLE_MS,
  HEAL_SWEEP_GAP_MS,
  MIN_HEAL_SWEEP_GAP_MS,
  MIN_HEAL_SWEEP_INTERVAL_MINUTES,
  VERIFY_DELAY_MS,
  MIN_VERIFY_DELAY_MS,
  MAX_VERIFY_DELAY_MS,
  MAX_SET_POSITION_DEBOUNCE_MS,
  FULLY_SUPPORTED_KINDS,
  ShadeKind,
  SUBTYPE,
  type PowerViewPlatformConfig,
  type SceneContext,
  type ShadeContext,
  type StopSwitchContext,
} from './settings.js';

const POLL_FAILURE_GRACE_MS = 2 * 60_000;

function verifyDelay(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(MAX_VERIFY_DELAY_MS, Math.max(MIN_VERIFY_DELAY_MS, value))
    : VERIFY_DELAY_MS;
}

function shadeIdArray(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((id): id is number => typeof id === 'number') : [];
}

export class PowerViewPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly accessories = new Map<number, PlatformAccessory<ShadeContext>>();
  private readonly handlers: Map<number, PowerViewPlatformAccessory> = new Map();

  public hubVersion?: string;
  public hubCapabilities?: HubCapabilities;
  private hubName?: string;

  private readonly hub: PowerViewHub;
  private readonly batteryPoll: BatteryPollSettings;
  private readonly quietHours: QuietHours;
  private readonly healSweepIntervalMs: number;
  private readonly syncPositionsOnStart: boolean;
  private readonly exposeScenes: boolean;
  private readonly excludedScenes: SceneExclusions;
  /** excludeScenes entries already warned about, so each is reported once. */
  private readonly unmatchedExclusionsLogged = new Set<string>();
  private readonly sceneNamePrefix: string;
  private readonly reportTravel: boolean;
  private readonly verifyAfterMove: boolean;
  private readonly verifyDelayMs: number;
  private readonly setPositionDebounceMs: number;
  private readonly stopCommand: unknown;
  private readonly stopSwitch: boolean;
  private stopSwitchAccessory?: PlatformAccessory<StopSwitchContext>;
  private readonly stopBeforeRetarget: boolean;
  private readonly hubHost: string;
  private readonly refreshShades: boolean;
  private readonly pollShadesForUpdate: boolean;
  private readonly strictErrors: boolean;
  private readonly forceRollerShades: number[];
  private readonly forceTopBottomShades: number[];
  private readonly forceHorizontalShades: number[];
  private readonly forceVerticalShades: number[];

  private readonly lastUnansweredWarning = new Map<number, string>();
  private readonly unansweredShades = new Set<number>();

  private listFailingSince?: number;
  private listWarned = false;
  private readonly controllers = new Map<number, ShadeController>();
  private sceneActivation?: Promise<void>;
  private pendingScenes = 0;
  private stopAllTimer?: ReturnType<typeof setTimeout>;

  private controller(id: number): ShadeController {
    let state = this.controllers.get(id);
    if (!state) {
      state = new ShadeController();
      this.controllers.set(id, state);
    }
    return state;
  }

  private readonly shadeInventory = new Inventory();
  private readonly sceneInventory = new Inventory();
  private sceneRetry?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private launching = false;
  private ready = false;
  private synced = false;
  private retryDelay = 5_000;
  private readonly positionsOmittedLogged = new Set<number>();
  private readonly unsupportedCapabilityLogged = new Set<number>();

  /** Each shade's hub group, from the shade list, so one command can stop a group. */
  private readonly shadeGroups = new Map<number, number>();
  /** Shade names from the last hub list, for log lines about a shade with no accessory yet. */
  private readonly hubShadeNames = new Map<number, string>();
  public readonly sceneAccessories = new Map<number, PlatformAccessory<SceneContext>>();
  private readonly batteryRefreshDisabled = new Set<number>();
  private readonly posKindErrorLogged = new Set<number>();
  private batteryPollTimer?: ReturnType<typeof setTimeout>;
  private healSweepTimer?: ReturnType<typeof setTimeout>;
  private readonly refreshes: RefreshScheduler;
  private shadePollTimer?: ReturnType<typeof setTimeout>;
  private shuttingDown = false;

  constructor(
    public readonly log: Logging,
    config: PowerViewPlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    this.log.info('PowerView init');

    const host = resolveHubHost(config.host, 'powerview-hub.local');
    this.hubHost = host;
    if (config.host && host !== config.host) {
      this.log.warn(
        'Ignoring configured host %j: it is not a plain hostname or IP address. Using %s.',
        config.host, host,
      );
    }
    const requestIntervalMs = typeof config.requestIntervalMs === 'number'
      && Number.isFinite(config.requestIntervalMs)
      && config.requestIntervalMs >= 0
      ? config.requestIntervalMs
      : undefined;
    this.hub = new PowerViewHub(log, host, requestIntervalMs);
    this.hub.shadeLabel = (id) => this.shadeLabel(id);

    this.batteryPoll = resolveBatteryPollSettings(config);
    this.quietHours = resolveQuietHours(config);
    const sweepMinutes = config.healSweepIntervalMinutes;
    this.healSweepIntervalMs = typeof sweepMinutes === 'number' && Number.isFinite(sweepMinutes) && sweepMinutes > 0
      ? Math.max(sweepMinutes, MIN_HEAL_SWEEP_INTERVAL_MINUTES) * 60_000
      : 0;
    const gap = typeof config.healSweepGapMs === 'number' && Number.isFinite(config.healSweepGapMs)
      ? Math.max(config.healSweepGapMs, MIN_HEAL_SWEEP_GAP_MS)
      : HEAL_SWEEP_GAP_MS;
    this.refreshes = new RefreshScheduler(gap);
    this.syncPositionsOnStart = config.syncPositionsOnStart !== false;
    this.exposeScenes = config.exposeScenes !== false;
    this.excludedScenes = resolveSceneExclusions(config.excludeScenes);
    this.sceneNamePrefix = typeof config.sceneNamePrefix === 'string' ? config.sceneNamePrefix : '';
    this.reportTravel = config.reportTravel === true;
    this.verifyAfterMove = config.verifyAfterMove === true;
    this.verifyDelayMs = verifyDelay(config.verifyDelayMs);
    this.setPositionDebounceMs = typeof config.setPositionDebounceMs === 'number'
      && Number.isFinite(config.setPositionDebounceMs)
      && config.setPositionDebounceMs > 0
      ? Math.min(config.setPositionDebounceMs, MAX_SET_POSITION_DEBOUNCE_MS)
      : 0;
    this.stopCommand = config.stopCommand;
    this.stopSwitch = config.stopSwitch === true;
    this.stopBeforeRetarget = config.stopBeforeRetarget === true;
    this.refreshShades = config.refreshShades === true;
    this.pollShadesForUpdate = config.pollShadesForUpdate === true;
    this.strictErrors = config.strictErrors === true;

    this.forceRollerShades = shadeIdArray(config.forceRollerShades);
    this.forceTopBottomShades = shadeIdArray(config.forceTopBottomShades);
    this.forceHorizontalShades = shadeIdArray(config.forceHorizontalShades);
    this.forceVerticalShades = shadeIdArray(config.forceVerticalShades);

    this.api.on('didFinishLaunching', () => {
      void this.onLaunch();
    });

    this.api.on('shutdown', () => {
      // The flag matters as much as the timers: updateShades() may be in
      // flight, and its finally block would otherwise schedule the next poll
      // after shutdown has already cleared the handle.
      this.shuttingDown = true;
      clearTimeout(this.retryTimer);
      this.shadeInventory.close();
      this.sceneInventory.close();
      clearTimeout(this.sceneRetry);
      clearTimeout(this.stopAllTimer);
      if (this.batteryPollTimer) {
        clearTimeout(this.batteryPollTimer);
        this.batteryPollTimer = undefined;
      }
      if (this.healSweepTimer) {
        clearTimeout(this.healSweepTimer);
        this.healSweepTimer = undefined;
      }
      if (this.shadePollTimer) {
        clearTimeout(this.shadePollTimer);
        this.shadePollTimer = undefined;
      }
      this.refreshes.close();
      this.hub.close();
      for (const state of this.controllers.values()) {
        state.cancel();
      }
    });
  }

  private async onLaunch(): Promise<void> {
    if (this.shuttingDown || this.launching || this.ready) {
      return;
    }
    this.launching = true;
    clearTimeout(this.retryTimer);
    try {
      await this.updateHubInfo();
      if (this.shuttingDown) {
        return;
      }
      await this.updateShades(!this.pollShadesForUpdate);
      if (this.shuttingDown) {
        return;
      }
      await this.updateScenes();
      if (this.shuttingDown) {
        return;
      }
      if (this.pollShadesForUpdate) {
        this.schedulePoll();
      }
      this.syncStopSwitch();
      this.scheduleBatteryPoll();
      this.scheduleHealSweep();
      this.ready = true;
      this.startSync();
    } catch (err) {
      logError(this.log, 'Failed to start PowerView platform:', err);
      if (this.shuttingDown) {
        return;
      }
      if (isHubError(err) && [HubErrorCode.NotFound, HubErrorCode.BadRequest].includes(err.code)) {
        await this.explainStartupFailure(err);
        return;
      }
      this.log.warn('Retrying PowerView startup in %ds', this.retryDelay / 1000);
      this.retryTimer = setTimeout(() => void this.onLaunch(), this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, 300_000);
    } finally {
      this.launching = false;
    }
  }

  /**
   * Turns a bare NotFound into an answer.
   *
   * A Generation 3 Gateway serves a different API entirely, so every /api/ path
   * this plugin uses returns 404 and the user sees only "NotFound" — with
   * nothing to suggest the hub is simply the wrong generation rather than
   * misconfigured or unreachable.
   */
  private async explainStartupFailure(err: unknown): Promise<void> {
    if (!isHubError(err) || err.code !== HubErrorCode.NotFound) {
      return;
    }

    const gen3 = await detectGen3Gateway(this.hubHost);
    if (!gen3) {
      return;
    }

    this.log.warn(
      '%s answered at %s, which is the PowerView Generation 3 Gateway API. This plugin '
      + 'supports Generation 1 and 2 hubs only — they speak a different API, so none of its '
      + 'requests will work against a Gen 3 gateway.',
      this.hubHost, gen3,
    );
  }

  /**
   * Names a shade in a log line: `Transom North (8517)`. Uses the name from the
   * last hub list, else the accessory's name, else the ID alone. The hub name
   * comes first because the accessory keeps the name the shade was added with:
   * a shade renamed in the PowerView app, or added before it had a name, would
   * otherwise log under a stale name or the placeholder.
   */
  shadeLabel(shadeId: number): string {
    return formatShadeLabel(shadeId, this.hubShadeNames.get(shadeId) ?? this.accessories.get(shadeId)?.displayName);
  }

  /** Names a scene in a log line: `Morning (3)`, or the ID alone. */
  private sceneLabel(sceneId: number): string {
    return formatSceneLabel(sceneId, this.sceneAccessories.get(sceneId)?.displayName);
  }

  cachePositions(shadeId: number, positions: PositionMap | null, source: PositionSource = 'hub'): void {
    if (!positions) {
      return;
    }
    const state = this.controller(shadeId);
    const merged = state.record(positions, source);

    // Persisted so a restart answers HomeKit with the last known position rather
    // than resolvePositionValue()'s 0, which reads as "fully closed" until the
    // background refresh lands — and sticks if that refresh times out.
    //
    // Mutating context alone does not write cachedAccessories to disk;
    // updatePlatformAccessories() is what schedules the save. Only call it when
    // the map actually changed, so ordinary reads don't rewrite the cache file.
    const accessory = this.accessories.get(shadeId);
    if (accessory && !positionMapsEqual(accessory.context.lastPositions, merged)) {
      this.log.debug('Shade %s positions=%j sources=%j revision=%d', this.shadeLabel(shadeId),
        merged, Object.fromEntries(state.sources), state.revision);
      accessory.context.lastPositions = merged;
      this.api.updatePlatformAccessories([accessory]);
    }
  }

  getCachedPosition(shadeId: number, position: HubPosition): number | undefined {
    const cached = this.controllers.get(shadeId)?.positions?.[position];
    return typeof cached === 'number' && Number.isFinite(cached) ? cached : undefined;
  }

  shadeType(shade: PowerViewShade): ShadeKind {
    if (this.forceRollerShades.includes(shade.id)) {
      return ShadeKind.ROLLER;
    }
    if (this.forceTopBottomShades.includes(shade.id)) {
      return ShadeKind.TOP_BOTTOM;
    }
    if (this.forceHorizontalShades.includes(shade.id)) {
      return ShadeKind.HORIZONTAL;
    }
    if (this.forceVerticalShades.includes(shade.id)) {
      return ShadeKind.VERTICAL;
    }

    const capability = resolveShadeCapability(shade);
    if (capability === undefined) {
      this.log.warn(
        'Shade %s has undocumented type %s; treating as roller. '
        + 'Override with forceRollerShades / forceTopBottomShades / '
        + 'forceHorizontalShades / forceVerticalShades if that is wrong.',
        this.shadeLabel(shade.id),
        String(shade.type ?? 'none'),
      );
      return ShadeKind.ROLLER;
    }

    const kind = shadeKindForCapability(capability) ?? ShadeKind.ROLLER;

    if (!FULLY_SUPPORTED_KINDS.includes(kind)) {
      // Say so rather than silently driving it as a roller: capability 6 runs
      // its primary rail reversed, 2 and 5 tilt through 180 rather than 90,
      // and 8/9 have overlapped panels. Positions will be wrong for these.
      this.warnUnsupportedCapabilityOnce(shade.id, capability, kind);
    }

    return kind;
  }

  private warnUnsupportedCapabilityOnce(
    shadeId: number,
    capability: number,
    kind: ShadeKind,
  ): void {
    if (this.unsupportedCapabilityLogged.has(shadeId)) {
      return;
    }
    this.unsupportedCapabilityLogged.add(shadeId);
    this.log.warn(
      'Shade %s is capability %d (%s), which this plugin does not fully implement. '
      + 'Its reported position or tilt may be wrong. Logged once per shade.',
      this.shadeLabel(shadeId),
      capability,
      ShadeKind[kind],
    );
  }

  configureAccessory(accessory: PlatformAccessory): void {
    try {
      if ((accessory.context as Partial<StopSwitchContext>).stopSwitch === true) {
        this.stopSwitchAccessory = accessory as PlatformAccessory<StopSwitchContext>;
        this.wireStopSwitch(this.stopSwitchAccessory);
        return;
      }

      const sceneId = (accessory.context as Partial<SceneContext>).sceneId;
      if (typeof sceneId === 'number' && Number.isFinite(sceneId)) {
        const sceneAccessory = accessory as PlatformAccessory<SceneContext>;
        this.log.info('Cached scene %s', formatSceneLabel(sceneId, sceneAccessory.displayName));
        this.wireSceneSwitch(sceneAccessory);
        this.sceneAccessories.set(sceneId, sceneAccessory);
        return;
      }

      const shadeAccessory = accessory as PlatformAccessory<ShadeContext>;
      const shadeId = shadeAccessory.context.shadeId;

      if (typeof shadeId !== 'number' || !Number.isFinite(shadeId)) {
        this.log.error(
          'Cached accessory "%s" is missing a valid shadeId; remove it from Homebridge or re-discover shades.',
          accessory.displayName,
        );
        return;
      }

      this.log.info('Cached shade %s', formatShadeLabel(shadeId, shadeAccessory.displayName));

      this.ensureWindowCoveringCategory(shadeAccessory);

      if (!shadeAccessory.context.shadeType) {
        const topService = shadeAccessory.getServiceById(
          this.Service.WindowCovering,
          SUBTYPE.TOP,
        );
        shadeAccessory.context.shadeType = topService ? ShadeKind.TOP_BOTTOM : ShadeKind.ROLLER;
      }

      if (shadeAccessory.context.jogSupported === undefined) {
        shadeAccessory.context.jogSupported = true;
      }

      const restored = sanitizePositionMap(shadeAccessory.context.lastPositions);
      if (Object.keys(restored).length > 0) {
        this.controller(shadeId).record(restored, 'restored');
      }

      this.registerHandler(shadeAccessory);
    } catch (err) {
      logError(
        this.log,
        `Failed to configure cached accessory "${accessory.displayName}":`,
        err,
      );
    }
  }

  private ensureWindowCoveringCategory(accessory: PlatformAccessory<ShadeContext>): void {
    const category = this.api.hap.Categories.WINDOW_COVERING;
    if (accessory.category !== category) {
      accessory.category = category;
      this.api.updatePlatformAccessories([accessory]);
    }
  }

  private registerHandler(accessory: PlatformAccessory<ShadeContext>): void {
    const shadeId = accessory.context.shadeId;
    this.accessories.set(shadeId, accessory);

    try {
      const handler = new PowerViewPlatformAccessory(this, accessory, this.log);
      this.handlers.set(shadeId, handler);
    } catch (err) {
      this.handlers.delete(shadeId);
      logError(this.log, `Failed to register shade handler for ${this.shadeLabel(shadeId)}:`, err);
    }
  }

  private addShadeAccessory(shade: PowerViewShade): PlatformAccessory<ShadeContext> {
    const name = decodeBase64Name(shade.name, `Shade ${shade.id}`);
    this.log.info('Adding shade %s', formatShadeLabel(shade.id, name));

    const uuid = this.api.hap.uuid.generate(shade.id.toString());
    const accessory = new this.api.platformAccessory<ShadeContext>(
      name,
      uuid,
      this.api.hap.Categories.WINDOW_COVERING,
    );
    accessory.context.shadeId = shade.id;
    accessory.context.shadeType = this.shadeType(shade);
    accessory.context.jogSupported = true;

    this.registerHandler(accessory);
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);

    return accessory;
  }

  private updateShadeAccessory(
    shade: PowerViewShade,
    accessory: PlatformAccessory<ShadeContext>,
  ): PlatformAccessory<ShadeContext> {
    // Debug, not info: this runs for every shade on every list refresh, so with
    // pollShadesForUpdate it floods the size-capped Homebridge log.
    this.log.debug('Updating shade %s', this.shadeLabel(shade.id));

    const newType = this.shadeType(shade);
    const handler = this.handlers.get(shade.id);

    if (newType !== accessory.context.shadeType && handler) {
      this.log.info('Shade %s changed type %d -> %d', this.shadeLabel(shade.id), accessory.context.shadeType, newType);
      handler.shadeType = newType;
      handler.configure();
      this.api.updatePlatformAccessories([accessory]);
    }

    return accessory;
  }

  private removeShadeAccessory(accessory: PlatformAccessory<ShadeContext>): void {
    this.log.info('Removing shade %s', formatShadeLabel(accessory.context.shadeId, accessory.displayName));
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.accessories.delete(accessory.context.shadeId);
    this.handlers.delete(accessory.context.shadeId);
    const id = accessory.context.shadeId;
    this.cancelPendingMotion(id);
    this.shadeGroups.delete(id);
    this.hubShadeNames.delete(id);
    this.positionsOmittedLogged.delete(id);
    this.unsupportedCapabilityLogged.delete(id);
    this.posKindErrorLogged.delete(id);
    this.refreshes.cancel(id);
    this.controllers.delete(id);
    this.batteryRefreshDisabled.delete(accessory.context.shadeId);
    this.lastUnansweredWarning.delete(accessory.context.shadeId);
    this.unansweredShades.delete(accessory.context.shadeId);
  }

  async updateShades(startup = false): Promise<void> {
    const current = this.revisions();
    let shadeData: PowerViewShade[];
    try {
      shadeData = await this.hub.getShades();
    } catch (err) {
      if (startup) {
        throw err;
      }
      this.logListPollError(err);
      return;
    }
    if (this.listWarned && this.listFailingSince !== undefined) {
      this.log.info('PowerView hub is answering again after %ds',
        Math.round((Date.now() - this.listFailingSince) / 1000));
    }
    this.listFailingSince = undefined;
    this.listWarned = false;

    const reported = new Set<number>();

    for (const shade of shadeData) {
      if (this.shuttingDown) {
        return;
      }
      if (typeof shade.id !== 'number' || !Number.isFinite(shade.id)) {
        this.log.warn('Skipping shade with invalid id from hub response');
        continue;
      }

      reported.add(shade.id);
      const hubName = decodeBase64Name(shade.name, '');
      if (hubName) {
        this.hubShadeNames.set(shade.id, hubName);
      }

      this.shadeGroups.delete(shade.id);
      if (typeof shade.groupId === 'number' && Number.isFinite(shade.groupId)) {
        this.shadeGroups.set(shade.id, shade.groupId);
      }

      try {
        const existing = this.accessories.get(shade.id);
        const accessory = existing
          ? this.updateShadeAccessory(shade, existing)
          : this.addShadeAccessory(shade);

        if (!this.handlers.has(shade.id)) {
          this.registerHandler(accessory);
        }

        const handler = this.handlers.get(shade.id);
        if (handler && (current.get(shade.id)?.() ?? true)) {
          handler.updateShadeValues(shade);

          // Only when the list entry carried nothing to work with. /api/shades
          // already returns positions on hubs that report them, and every hub
          // call is serialised — so refetching each shade doubled the requests
          // per poll cycle for no new information.
          if (!shade.positions) {
            try {
              await this.updateShade(shade.id);
            } catch (err) {
              this.logPollError(`Failed to fetch shade ${this.shadeLabel(shade.id)} state:`, err);
            }
          }
        }
      } catch (err) {
        logError(this.log, `Failed to process shade ${this.shadeLabel(shade.id)}:`, err);
      }
    }

    this.shadeInventory.reconcile(this.accessories.keys(), reported, id => {
      const accessory = this.accessories.get(id);
      if (accessory) {
        this.removeShadeAccessory(accessory);
      }
    }, this.pollShadesForUpdate ? undefined : () => this.updateShades());
  }

  private logListPollError(err: unknown): void {
    const message = 'Failed to list shades from hub:';
    if (!isHubError(err) || !this.pollShadesForUpdate) {
      this.logPollError(message, err);
      return;
    }

    // Brief outages can be normal maintenance, regardless of the clock or
    // HTTP status. Measure from the first failed list poll, not across restarts.
    const now = Date.now();
    this.listFailingSince ??= now;
    if (now - this.listFailingSince < POLL_FAILURE_GRACE_MS) {
      this.log.debug('%s %s', message, err.message);
    } else {
      this.listWarned = true;
      this.logPollError(message, err);
    }
  }

  /** Typed hub errors are one line; unexpected errors keep their stacks. */
  private logPollError(message: string, err: unknown): void {
    if (isHubError(err)) {
      this.log.warn('%s %s', message, err.message);
      return;
    }
    logError(this.log, message, err);
  }

  private startSync(): void {
    if (this.synced || this.shuttingDown || this.listFailingSince !== undefined) {
      return;
    }
    this.synced = true;
    void this.syncPositionsAtStartup().catch(err => logError(this.log, 'Asking shades at startup failed:', err));
  }

  private schedulePoll(): void {
    if (!this.shuttingDown) {
      this.shadePollTimer = setTimeout(() => {
        void this.updateShades()
          .then(() => this.startSync())
          .catch(err => logError(this.log, 'Failed to poll shades from hub:', err))
          .finally(() => this.schedulePoll());
      }, SHADE_POLL_INTERVAL_MS);
    }
  }

  /**
   * Re-reads positions once at startup for shades the hub has no position for.
   *
   * The hub only holds a position for a while after a set or refresh, and a
   * shade moved by remote is never reported at all — so without this, a
   * restored cache would be served to HomeKit indefinitely with nothing ever
   * correcting it. Startup is the one moment where an RF wake per shade buys
   * accuracy without recurring cost; quiet hours guard the unattended restart.
   */
  private async syncPositionsAtStartup(): Promise<void> {
    if (!this.syncPositionsOnStart) {
      this.log.info('Asking shades at startup: disabled');
      return;
    }

    const { startHour, endHour } = this.quietHours;
    if (isWithinQuietHours(new Date(), startHour, endHour)) {
      this.log.info('Asking shades at startup: skipped, quiet hours');
      return;
    }

    let refreshed = 0;
    for (const id of [...this.accessories.keys()]) {
      if (this.shuttingDown) {
        this.log.debug('Asking shades at startup: abandoned, shutting down');
        return;
      }
      try {
        const { positions } = await this.updateShade(id);
        if (positions && Object.keys(positions).length > 0) {
          continue;
        }
        await this.refreshes.schedule(id, 'startup', async () => {
          if (!this.accessories.has(id) || isWithinQuietHours(new Date(), startHour, endHour)) {
            return false;
          }
          await this.updateShade(id, true);
          refreshed++;
          return false;
        });
      } catch (err) {
        logError(this.log, `Asking shades at startup: failed for shade ${this.shadeLabel(id)}:`, err);
      }
    }

    this.log.info('Asking shades at startup: asked %d shade(s)', refreshed);
  }

  private scheduleBatteryPoll(): void {
    if (this.shuttingDown) {
      return;
    }
    if (this.batteryPollTimer) {
      clearTimeout(this.batteryPollTimer);
      this.batteryPollTimer = undefined;
    }

    if (!this.batteryPoll.enabled) {
      this.log.info('Battery poll: disabled');
      return;
    }

    const { hour, minute } = this.batteryPoll.at;
    // Recomputed from `now` after every run, never by adding 24h, so the poll
    // stays pinned to the same wall-clock time across DST changes.
    const delay = msUntilNextDailyRun(new Date(), hour, minute);

    this.log.info(
      'Battery poll: next run %02d:%02d local, in %dh%02dm',
      hour,
      minute,
      Math.floor(delay / (60 * 60 * 1000)),
      Math.floor((delay % (60 * 60 * 1000)) / (60 * 1000)),
    );

    this.batteryPollTimer = setTimeout(() => {
      void this.pollBatteryLevels().finally(() => {
        this.scheduleBatteryPoll();
      });
    }, delay);
  }

  /**
   * Re-reads every shade over RF, one at a time, every healSweepIntervalMinutes.
   *
   * A shade moved by a physical remote or the PowerView app tells HomeKit
   * nothing, and the hub forgets positions about an hour after a move, so the
   * Home app can show a stale position indefinitely. Off by default because
   * every read wakes a motor. Skipped during quietHours, and spaced out so the
   * hub and the radio are never asked for more than one shade at a time.
   */
  private scheduleHealSweep(): void {
    if (!this.healSweepIntervalMs || this.shuttingDown) {
      return;
    }
    this.healSweepTimer = setTimeout(() => {
      void this.runHealSweep().finally(() => this.scheduleHealSweep());
    }, this.healSweepIntervalMs);
  }

  private async runHealSweep(): Promise<void> {
    const { startHour, endHour } = this.quietHours;
    if (isWithinQuietHours(new Date(), startHour, endHour)) {
      this.log.info('Asking shades on schedule: skipped, quiet hours');
      return;
    }
    // Info, like the battery poll: it moves hardware, so it must be
    // attributable from the default log.
    this.log.info('Asking shades on schedule: asking %d shades', this.accessories.size);
    const started = Date.now();
    let corrected = 0;
    for (const id of [...this.accessories.keys()]) {
      if (this.shuttingDown || isWithinQuietHours(new Date(), startHour, endHour)) {
        return;
      }
      // A higher priority verification may have already covered this shade.
      if ((this.controllers.get(id)?.lastRfRead ?? 0) >= started) {
        continue;
      }
      // One at a time through the shared queue, so a verify that comes due
      // mid-sweep slots in with the same gap instead of beside a sweep read.
      if (await this.queueRfCheck(id, 'Asking shades on schedule', false)) {
        corrected++;
      }
    }
    this.log.info('Asking shades on schedule: done, %d shade(s) corrected', corrected);
  }

  private queueRfCheck(shadeId: number, label: string, announce: boolean): Promise<boolean> {
    return this.refreshes.schedule(shadeId, announce ? 'verify' : 'sweep',
      () => this.checkShadeOverRf(shadeId, label, announce)).catch(err => {
      logError(this.log, 'Shared RF read failed:', err);
      return false;
    });
  }

  /** Reads one shade over RF, updates HomeKit, and logs what changed. */
  private async checkShadeOverRf(shadeId: number, label: string, announce: boolean): Promise<boolean> {
    if (announce) {
      // Info: the read wakes the motor, so it must show in the default log
      // even when the shade turns out to be where HomeKit thought.
      this.log.info('%s: checking shade %s', label, this.shadeLabel(shadeId));
    }
    const state = this.controller(shadeId);
    const revision = state.revision;
    const before = { ...state.positions };
    try {
      const { positions, timedOut } = await this.updateShade(shadeId, true);
      if (state.revision !== revision) {
        return false;
      }
      if (timedOut) {
        this.unansweredShades.add(shadeId);
        const today = new Date().toDateString();
        if (this.lastUnansweredWarning.get(shadeId) !== today) {
          this.lastUnansweredWarning.set(shadeId, today);
          this.log.warn('%s: shade %s did not answer; check its battery or radio range. Last reported battery: %s',
            label, this.shadeLabel(shadeId), this.handlers.get(shadeId)?.batteryDescription() ?? 'unknown');
        } else if (announce) {
          this.log.info('%s: shade %s did not answer', label, this.shadeLabel(shadeId));
        }
        return false;
      }
      const recovered = this.unansweredShades.delete(shadeId);
      if (recovered) {
        this.log.info('%s: shade %s answered again', label, this.shadeLabel(shadeId));
      }
      if (!positionMapsEqual(before, positions ?? {})) {
        this.log.info('%s: shade %s was %j, now %j', label, this.shadeLabel(shadeId), before, positions);
        return true;
      }
      if (announce && !recovered) {
        this.log.info('%s: shade %s answered; position unchanged', label, this.shadeLabel(shadeId));
      }
    } catch (err) {
      logError(this.log, `${label}: failed for shade ${this.shadeLabel(shadeId)}:`, err);
    }
    return false;
  }

  private async pollBatteryLevels(): Promise<void> {
    // Logged at info deliberately: this moves physical hardware, so it must be
    // attributable from the default log without enabling debug.
    this.log.info('Battery poll: refreshing %d shades', this.accessories.size);

    for (const id of [...this.accessories.keys()]) {
      if (this.shuttingDown) {
        return;
      }
      if (this.batteryRefreshDisabled.has(id)) {
        continue;
      }
      try {
        await this.refreshes.schedule(id, 'battery', async () => {
          const state = this.controller(id);
          const revision = state.revision;
          const shade = await this.hub.getShade(id, { updateBatteryLevel: true });
          if (state.revision === revision) {
            this.handlers.get(id)?.updateShadeValues(shade);
          }
          return false;
        });
      } catch (err) {
        if (isHubError(err) && (err.code === HubErrorCode.NotFound || err.code === HubErrorCode.BadRequest)) {
          this.batteryRefreshDisabled.add(id);
          this.log.debug('Battery refresh not supported for shade %s', this.shadeLabel(id));
        } else {
          this.log.warn('Battery refresh failed for shade %s:', this.shadeLabel(id), err instanceof Error ? err.message : String(err));
        }
      }
    }
  }

  async updateHubInfo(): Promise<void> {
    const userData = await this.hub.getUserData();
    this.hubName = decodeBase64Name(userData.hubName, 'PowerView Hub');
    if (userData.firmware?.mainProcessor) {
      this.hubVersion = userData.firmware.mainProcessor.name;
    }

    this.log.info('Hub: %s', this.hubName);

    try {
      this.hubCapabilities = await probeHubCapabilities(this.hub, this.log, this.hubVersion);
      this.log.info(
        'Hub capabilities: fwversion=%s scenes=%s sceneCollections=%s generation=%s',
        this.hubCapabilities.fwVersionSupported,
        this.hubCapabilities.scenesSupported,
        this.hubCapabilities.sceneCollectionsSupported,
        this.hubCapabilities.generationHint,
      );
    } catch (err) {
      logError(this.log, 'Hub capability probe failed (continuing with shades only):', err);
    }

    for (const handler of this.handlers.values()) {
      handler.updateAccessoryInformation();
      handler.applyStopSupport();
    }
  }

  private async updateShade(
    shadeId: number,
    refresh = false,
  ): Promise<{ positions: PositionMap | null; timedOut?: boolean }> {
    const state = this.controller(shadeId);
    const revision = state.revision;
    const shade = refresh ? await this.hub.getShade(shadeId, { refresh }) : await this.hub.getShade(shadeId);
    if (this.shuttingDown || state.revision !== revision) {
      return { positions: null };
    }
    if (refresh) {
      state.lastRfRead = Date.now();
    }
    const handler = this.handlers.get(shadeId);
    const positions = handler?.updateShadeValues(shade, false, refresh && !shade.timedOut ? 'confirmed' : 'hub') ?? null;
    return { positions, timedOut: refresh ? shade.timedOut : undefined };
  }

  async getPosition(
    shadeId: number,
    position: HubPosition,
    callback: CharacteristicCallback,
  ): Promise<void> {
    this.log.debug('getPosition %s/%d source=%s', this.shadeLabel(shadeId), position,
      this.controllers.get(shadeId)?.sources.get(position) ?? 'unknown');

    // Answer from cache without awaiting the hub at all. Even a cached hub read
    // is a serialised round-trip, and HomeKit reads every characteristic of
    // every shade at once — the later ones then exceed its read budget and log
    // "read handler was slow to respond". The cache survives restarts, so it is
    // warm from the first read. strictErrors opts into surfacing hub failures,
    // so it keeps the blocking path.
    //
    // refreshShades answers from cache too and asks the shade over RF behind the
    // answer; the result reaches HomeKit as an update when the shade replies.
    // Awaiting the RF read (~5 s per shade on Gen 1, serialised) left later
    // shades in a burst with "didn't respond at all" — No Response in the Home
    // app (#37).
    const rfInBackground = this.refreshShades && !this.strictErrors;
    if (!this.strictErrors) {
      const cached = this.getCachedPosition(shadeId, position);
      if (cached != null) {
        // Answer first. scheduleBackgroundRefresh runs synchronously up to its
        // first await, so scheduling ahead of the callback puts a fetch on the
        // stack before HomeKit has its value.
        callback(null, cached);
        this.scheduleBackgroundRefresh(shadeId, position, rfInBackground);
        return;
      }
    }

    // Only strictErrors waits on RF here. Everyone else answers a cold cache
    // from the hub's stored position, which is a LAN round-trip, not a wake.
    const blockingRf = this.refreshShades && this.strictErrors;
    try {
      const value = await this.updatePosition(shadeId, position, blockingRf);
      if (!blockingRf && value != null && rfInBackground) {
        callback(null, this.resolvePositionValue(shadeId, position, value));
        this.scheduleBackgroundRefresh(shadeId, position, true);
        return;
      }
      if (!blockingRf && value == null) {
        if (this.strictErrors) {
          // Strict mode opts into surfacing hub failures, so keep the blocking refresh.
          this.log.debug('refresh %s/%d', this.shadeLabel(shadeId), position);
          const refreshed = await this.updatePosition(shadeId, position, true);
          callback(null, this.resolvePositionValue(shadeId, position, refreshed));
          return;
        }
        // Answer HomeKit now from cache. A blocking refresh wakes the motor over RF
        // and routinely exceeds HomeKit's read budget, which logged "read handler
        // didn't respond at all" and stalled the accessory. updateShade() pushes the
        // real value via updateCharacteristic as soon as the hub answers.
        this.scheduleBackgroundRefresh(shadeId, position, true);
        callback(null, this.resolvePositionValue(shadeId, position, null));
      } else {
        callback(null, this.resolvePositionValue(shadeId, position, value));
      }
    } catch (err) {
      if (this.strictErrors) {
        logError(this.log, `getPosition failed for shade ${this.shadeLabel(shadeId)}/${position}:`, err);
        callback(err instanceof Error ? err : new Error(formatError(err)));
        return;
      }
      logError(this.log, `getPosition failed for shade ${this.shadeLabel(shadeId)}/${position}, using cache:`, err);
      callback(null, this.resolvePositionValue(shadeId, position, null));
    }
  }

  /**
   * Refreshes a shade off the HomeKit read path, deduped per shade and rate
   * limited per shade.
   *
   * `refresh` is the expensive kind: it wakes the motor over RF, takes seconds,
   * and is what used to move shades at 05:54. It is only justified when the hub
   * has no position at all. Servicing an ordinary read uses the cheap cached
   * read, which never touches the radio.
   */
  private scheduleBackgroundRefresh(
    shadeId: number,
    position: HubPosition,
    refresh = false,
  ): void {
    const state = this.controller(shadeId);
    const revision = state.revision;
    if (this.shuttingDown || state.pendingRefresh) {
      return;
    }

    const last = state.lastBackgroundRefresh;
    if (!refresh && Date.now() - last < BACKGROUND_REFRESH_INTERVAL_MS) {
      return;
    }
    // An RF read seconds ago already refreshed the cache; waking the motor again
    // costs battery for nothing new.
    const lastRf = state.lastRfRead;
    if (refresh && Date.now() - lastRf < BACKGROUND_REFRESH_INTERVAL_MS) {
      return;
    }

    state.pendingRefresh = true;
    state.lastBackgroundRefresh = Date.now();
    void (async () => {
      try {
        this.log.debug('background refresh %s/%d (rf=%s)', this.shadeLabel(shadeId), position, refresh);
        const before = refresh && this.refreshShades
          ? { ...this.controllers.get(shadeId)?.positions }
          : undefined;
        if (refresh) {
          await this.refreshes.schedule(shadeId, 'background', async () => {
            if (state.revision === revision) {
              await this.updatePosition(shadeId, position, true);
            }
            return false;
          });
        } else {
          await this.updatePosition(shadeId, position, false);
        }
        if (state.revision === revision && before && !positionMapsEqual(before, this.controllers.get(shadeId)?.positions ?? {})) {
          this.scheduleFollowUpRead(shadeId);
        }
      } catch (err) {
        logError(this.log, `Background refresh failed for shade ${this.shadeLabel(shadeId)}:`, err);
      } finally {
        state.pendingRefresh = false;
      }
    })();
  }

  private resolvePositionValue(
    shadeId: number,
    position: HubPosition,
    value: number | null | undefined,
  ): number {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    const cached = this.getCachedPosition(shadeId, position);
    if (cached != null) {
      return cached;
    }
    return 0;
  }

  private async updatePosition(
    shadeId: number,
    position: HubPosition,
    refresh: boolean,
  ): Promise<number | null> {
    const { positions, timedOut } = await this.updateShade(shadeId, refresh);

    if (refresh && timedOut) {
      this.log.warn('Shade %s did not respond to refresh; using cached position for %d', this.shadeLabel(shadeId), position);
      if (this.strictErrors) {
        throw new HubError('Shade refresh timed out', HubErrorCode.HttpError);
      }
      return this.getCachedPosition(shadeId, position) ?? null;
    }

    if (!positions) {
      this.log.warn('Hub did not return positions for %s/%d', this.shadeLabel(shadeId), position);
      return this.getCachedPosition(shadeId, position) ?? null;
    }

    const lookup = lookupPosition(positions, position);
    if (lookup.kind === 'ok') {
      this.log.debug('updatePosition %s/%d: %d', this.shadeLabel(shadeId), position, lookup.value);
      return lookup.value;
    }

    if (lookup.kind === 'invalid') {
      this.log.warn(
        'Invalid position value for %s/%d: %s',
        this.shadeLabel(shadeId), position, String(lookup.value),
      );
    } else {
      // Normal: the hub holds a position only for about an hour after a set,
      // scene or refresh, so most cached reads carry no `positions`. Not an error.
      this.log.debug('Hub omitted position %s/%d; answering from cache', this.shadeLabel(shadeId), position);
      this.notePositionsOmittedOnce(shadeId);
    }

    return this.getCachedPosition(shadeId, position) ?? null;
  }

  /**
   * HomeKit's TargetPosition setter.
   *
   * Dragging a slider streams intermediate values about a second apart, and
   * each one that reaches the hub is a separate RF move, so the shade chases
   * the slider. Debouncing sends only the last value of a burst. HomeKit
   * requests acknowledgement at admission, even during a retarget wait.
   * Internal callers can wait for completion. Strict mode always waits.
   */
  async setPosition(
    shadeId: number,
    position: HubPosition,
    value: number,
    callback: (error: Error | null) => void,
    acknowledge: 'accepted' | 'completed' = 'completed',
  ): Promise<void> {
    const accessory = this.accessories.get(shadeId);
    if (!accessory || this.shuttingDown) {
      callback(new Error(`Unavailable shade: ${shadeId}`));
      return;
    }
    const tilt = position === HubPosition.VANES;
    const min = tilt && accessory.context.shadeType === ShadeKind.VERTICAL ? -90 : 0;
    if (![HubPosition.BOTTOM, HubPosition.TOP, HubPosition.VANES].includes(position)
      || !Number.isFinite(value) || value < min || value > (tilt ? 90 : 100)) {
      callback(new Error(`Invalid position: ${position} = ${value}`));
      return;
    }
    const early = !this.strictErrors && (acknowledge === 'accepted' || this.setPositionDebounceMs > 0);
    const complete = early ? () => undefined : callback;
    const send = () => this.commitPosition(shadeId, position, value, complete);
    const pending = this.setPositionDebounceMs
      ? this.controller(shadeId).debounce(position, this.setPositionDebounceMs, send, () => complete(null))
      : send();
    if (early) {
      callback(null);
    }
    return pending;
  }

  private async commitPosition(
    shadeId: number,
    position: HubPosition,
    value: number,
    callback: (error: Error | null) => void,
  ): Promise<void> {
    this.log.info('setPosition %s/%d = %d', this.shadeLabel(shadeId), position, value);

    let hubValue: number;
    switch (position) {
    case HubPosition.BOTTOM:
    case HubPosition.TOP:
      hubValue = Math.round(65535 * value / 100);
      break;
    case HubPosition.VANES: {
      const accessory = this.accessories.get(shadeId);
      if (!accessory) {
        // A set can still arrive for an accessory Homebridge removed between
        // HomeKit's read and its write. Without this the throw escapes the
        // handler as an unhandled rejection, since it precedes the try below.
        callback(new Error(`Unknown shade: ${shadeId}`));
        return;
      }
      if (accessory.context.shadeType === ShadeKind.VERTICAL) {
        hubValue = Math.abs(Math.round(65535 * (value - 90) / 180));
      } else {
        hubValue = Math.round(32767 * value / 90);
      }
      break;
    }
    default:
      callback(new Error(`Unknown position: ${position}`));
      return;
    }

    const state = this.controller(shadeId);
    await state.move(position, value, hubValue, callback, this.stopBeforeRetarget && this.stopEnabled,
      () => this.stopForRetarget(shadeId),
      (target, raw, from, done) => this.sendPosition(shadeId, position, target, raw, from, done));
  }

  /**
   * Stops a moving shade and waits for it to settle before it is re-targeted.
   *
   * A new target sent mid-travel reverses or redirects the motor while it is
   * running. On build 1056 that left shades at the wrong position (3 of 12
   * trials), and one lost track of where it was until calibrated; stopping
   * first got 11 of 11 right. Only used where stop is on (`stopEnabled`).
   */
  private async stopForRetarget(shadeId: number): Promise<void> {
    try {
      await this.hub.stopShade(shadeId);
      this.log.info('Shade %s is moving; stopped it before the new target', this.shadeLabel(shadeId));
    } catch (err) {
      // Same outcome as without the option: the new target goes out anyway.
      logError(this.log, `Stop failed for shade ${this.shadeLabel(shadeId)}; sending the new target anyway:`, err);
    }
    await new Promise((resolve) => setTimeout(resolve, STOP_SETTLE_MS));
  }

  private async sendPosition(
    shadeId: number,
    position: HubPosition,
    value: number,
    hubValue: number,
    from: number,
    callback: (error: Error | null) => void,
  ): Promise<void> {
    const handler = this.handlers.get(shadeId);
    const state = this.controller(shadeId);
    const finish = state.beginWrite(position);
    try {
      const shade = await this.hub.putShade(shadeId, position, hubValue, value);
      if (!finish()) {
        callback(null);
        return;
      }
      state.track(position, from, value, this.reportTravel ? () => {
        handler?.reportArrival(position, value);
        this.cachePositions(shadeId, { [position]: value }, 'estimated');
      } : undefined);

      if (this.reportTravel) {
        // Truer: the hub's PUT reply only echoes the target, so feeding it into
        // CurrentPosition claims arrival while the motor is still running.
        handler?.reportMovement(position, from, value);
      } else {
        // Report the command when the hub replies. It is ahead of the motor,
        // so an unsuccessful move needs a later refresh to correct it.
        handler?.updateShadeValues(shade, true, 'commanded');
      }
      this.scheduleVerify(shadeId);
    } catch (err) {
      logError(this.log, `setPosition failed for shade ${this.shadeLabel(shadeId)}/${position}:`, err);
      if (finish()) {
        handler?.restoreTarget(position);
      }
      callback(err instanceof Error ? err : new Error(formatError(err)));
      return;
    }
    callback(null);
  }

  /**
   * Publishes one stateless switch per hub scene.
   *
   * A scene is the only way to move a group together: it is a single call the
   * hub expands itself, so every motor gets its RF command at once. Driving the
   * same shades individually costs one serialised write each and they visibly
   * stagger.
   */
  async updateScenes(attempt = 0): Promise<void> {
    clearTimeout(this.sceneRetry);
    if (!this.exposeScenes) {
      return;
    }

    let scenes: PowerViewScene[];
    try {
      scenes = (await this.hub.getScenes()).sceneData;
    } catch (err) {
      logError(this.log, 'Failed to list scenes from hub:', err);
      if (!this.shuttingDown && attempt < 3 && isHubError(err)
        && err.code !== HubErrorCode.NotFound && err.code !== HubErrorCode.BadRequest) {
        this.sceneRetry = setTimeout(() => void this.updateScenes(attempt + 1), SHADE_POLL_INTERVAL_MS * 2 ** attempt);
      }
      return;
    }

    if (this.shuttingDown || !scenes.length) {
      return;
    }
    const seen = new Set<number>();
    const excluded = new Set<number>();
    for (const scene of scenes) {
      if (typeof scene.id !== 'number' || !Number.isFinite(scene.id)) {
        continue;
      }
      seen.add(scene.id);
      if (isSceneExcluded(this.excludedScenes, scene.id, decodeBase64Name(scene.name, ''))) {
        excluded.add(scene.id);
        this.log.debug('Scene %s is in excludeScenes; not exposing it', formatSceneLabel(scene.id, decodeBase64Name(scene.name, '')));
        continue;
      }
      if (!this.sceneAccessories.has(scene.id)) {
        this.addSceneAccessory(scene);
      }
    }

    this.warnUnmatchedExclusions(scenes);
    this.sceneInventory.reconcile(this.sceneAccessories.keys(), seen, id => {
      const accessory = this.sceneAccessories.get(id);
      if (accessory) {
        this.log.info('Removing scene %s', formatSceneLabel(id, accessory.displayName));
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.sceneAccessories.delete(id);
      }
    }, () => this.updateScenes(), excluded);
  }

  /**
   * Brings HomeKit up to date after a scene runs.
   *
   * The hub expands the scene itself and its reply names the shades but not
   * where they are going, so without this the Home app showed stale positions
   * until something else happened to refresh each shade. The scene's membership
   * carries the target positions, so this costs one cheap request and no RF wake.
   */
  private async applyScenePositions(sceneId: number, claims: Map<number, () => boolean>): Promise<void> {
    let members: PowerViewSceneMember[];
    try {
      members = await this.hub.getSceneMembers(sceneId);
    } catch (err) {
      logError(this.log, `Could not read members of scene ${this.sceneLabel(sceneId)}:`, err);
      return;
    }

    for (const member of members) {
      const handler = this.handlers.get(member.shadeId);
      if (!handler || !member.positions || !claims.get(member.shadeId)?.()) {
        continue;
      }
      handler.applyHubPositions(member.shadeId, member.positions, true, 'commanded');
      this.scheduleVerify(member.shadeId);
    }
  }

  private warnUnmatchedExclusions(scenes: PowerViewScene[]): void {
    const named = scenes
      .filter((s) => typeof s.id === 'number' && Number.isFinite(s.id))
      .map((s) => ({ id: s.id, name: decodeBase64Name(s.name, '') }));
    for (const entry of unmatchedSceneExclusions(this.excludedScenes, named)) {
      if (this.unmatchedExclusionsLogged.has(entry)) {
        continue;
      }
      this.unmatchedExclusionsLogged.add(entry);
      this.log.warn('excludeScenes entry %j matches no scene on the hub', entry);
    }
  }

  /**
   * Re-reads a shade over RF once its move should be over, so a motor that
   * stopped short shows its real position instead of the target.
   *
   * Without it the Home app keeps showing the commanded position until a
   * restart, and automations act on that. Rescheduled on every command, so a
   * burst of moves costs one read. Not held back by quietHours: it follows a
   * move someone just made, and the motor it wakes has only just stopped.
   */
  private scheduleVerify(shadeId: number): void {
    if (!this.verifyAfterMove || this.shuttingDown) {
      return;
    }
    this.controller(shadeId).verify(this.verifyDelayMs, () => void this.verifyShade(shadeId));
  }

  /**
   * Reads a shade over RF once more, verifyDelayMs after a refreshShades read
   * found it somewhere new. A shade moved outside HomeKit (remote, PowerView
   * app, hub) can be caught mid-travel, and the hub then keeps that mid-travel
   * value as its stored position, so nothing else corrects it until the next
   * RF read. Shares verifyTimers with scheduleVerify, so a pending after-move
   * check covers it. Stop clears it only while it is still a timer; once queued
   * it reads the stopped shade, which is harmless. Shutdown drops it. Not gated on
   * verifyAfterMove: refreshShades already opts into waking the motor.
   */
  private scheduleFollowUpRead(shadeId: number): void {
    if (!this.shuttingDown) {
      this.controller(shadeId).verify(this.verifyDelayMs, () => {
        void this.queueRfCheck(shadeId, 'Asking shades after a change', true);
      }, false);
    }
  }

  private async verifyShade(shadeId: number): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    await this.queueRfCheck(shadeId, 'Asking shades after a move', true);
  }

  private addSceneAccessory(scene: PowerViewScene): void {
    // Only new switches get the prefix: renaming a cached accessory would undo
    // any name the user has since given it in the Home app.
    const name = this.sceneNamePrefix + decodeBase64Name(scene.name, `Scene ${scene.id}`);
    this.log.info('Adding scene %s', formatSceneLabel(scene.id, name));

    const uuid = this.api.hap.uuid.generate(`scene:${scene.id}`);
    const accessory = new this.api.platformAccessory<SceneContext>(name, uuid);
    accessory.context.sceneId = scene.id;

    this.wireSceneSwitch(accessory);
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.sceneAccessories.set(scene.id, accessory);
  }

  private revisions(): Map<number, () => boolean> {
    const snapshot = new Map<number, () => boolean>();
    for (const id of this.accessories.keys()) {
      const state = this.controller(id);
      const revision = state.revision;
      snapshot.set(id, () => state.revision === revision);
    }
    return snapshot;
  }

  private wireSceneSwitch(accessory: PlatformAccessory<SceneContext>): void {
    const sceneId = accessory.context.sceneId;
    const service = accessory.getService(this.Service.Switch)
      ?? accessory.addService(this.Service.Switch, accessory.displayName);

    service
      .getCharacteristic(this.Characteristic.On)
      .removeAllListeners('set')
      .on('set', (value, callback) => {
        if (value !== true) {
          callback(null);
          return;
        }
        if (this.shuttingDown || !this.sceneAccessories.has(sceneId)) {
          callback(new Error(`Unavailable scene: ${sceneId}`));
          return;
        }
        const claims = new Map<number, () => boolean>();
        for (const id of this.accessories.keys()) {
          claims.set(id, this.controller(id).reserveScene());
        }
        this.pendingScenes++;
        const activation = this.hub.activateScene(sceneId);
        const acknowledge = (err: Error | null) => {
          callback(err);
          service.updateCharacteristic(this.Characteristic.On, false);
        };
        this.sceneActivation = activation
          .then(async (shadeIds) => {
            for (const id of shadeIds ?? []) {
              claims.get(id)?.();
            }
            if (shadeIds) {
              this.log.info(
                'Scene %s activated (%d shade(s)%s)',
                this.sceneLabel(sceneId),
                shadeIds.length,
                shadeIds.length ? `: ${shadeIds.map((id) => this.shadeLabel(id)).join(', ')}` : '',
              );
            } else {
              this.log.info('Scene %s activated', this.sceneLabel(sceneId));
            }
            if (this.strictErrors) {
              acknowledge(null);
            }
            await this.applyScenePositions(sceneId, claims).catch(err => {
              logError(this.log, 'Failed to report scene positions:', err);
            });
          })
          .catch((err) => {
            logError(this.log, `Failed to activate scene ${this.sceneLabel(sceneId)}:`, err);
            if (this.strictErrors) {
              acknowledge(err instanceof Error ? err : new Error(formatError(err)));
            }
          })
          .finally(() => {
            this.pendingScenes--;
          });
        if (!this.strictErrors) {
          acknowledge(null);
        }
      });
  }

  /** Whether to offer stop (Hold Position): the setting, or the hub generation under "auto". */
  get stopEnabled(): boolean {
    return resolveStopCommand(this.stopCommand, this.hubCapabilities?.generationHint);
  }

  /**
   * Halts a shade, then asks shades where it stopped.
   *
   * The hub's reply to a stop echoes the move's target, so it is never applied.
   * Anything still waiting to move or report the shade is dropped first, or it
   * would undo the stop. Then {@link confirmStop} finds out where it halted.
   */
  async stopShade(shadeId: number): Promise<void> {
    this.log.info('stopShade %s', this.shadeLabel(shadeId));
    this.cancelPendingMotion(shadeId);
    this.handlers.get(shadeId)?.reportStopped();

    const state = this.controller(shadeId);
    const revision = state.revision;
    await this.hub.stopShade(shadeId);
    if (state.revision !== revision) {
      return;
    }
    this.scheduleStopCheck(shadeId, STOP_SETTLE_MS, () => this.confirmStop(shadeId, true));
  }

  /** Adds or removes the Stop Shades switch, once the hub's generation is known. */
  private syncStopSwitch(): void {
    const wanted = this.stopSwitch && this.stopEnabled;
    if (wanted && !this.stopSwitchAccessory) {
      const accessory = new this.api.platformAccessory<StopSwitchContext>(
        'Stop Shades',
        this.api.hap.uuid.generate('stop-switch'),
      );
      accessory.context.stopSwitch = true;
      this.wireStopSwitch(accessory);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.stopSwitchAccessory = accessory;
      this.log.info('Adding the Stop Shades switch');
    } else if (!wanted && this.stopSwitchAccessory) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [this.stopSwitchAccessory]);
      this.stopSwitchAccessory = undefined;
      this.log.info('Removing the Stop Shades switch');
    }
  }

  private wireStopSwitch(accessory: PlatformAccessory<StopSwitchContext>): void {
    const service = accessory.getService(this.Service.Switch)
      ?? accessory.addService(this.Service.Switch, accessory.displayName);
    service
      .getCharacteristic(this.Characteristic.On)
      .removeAllListeners('set')
      .on('set', (value, callback) => {
        if (value !== true) {
          callback(null);
          return;
        }
        void this.stopAllShades()
          .then(() => callback(null))
          .catch((err) => {
            logError(this.log, 'Stopping all shades failed:', err);
            callback(err instanceof Error ? err : new Error(formatError(err)));
          })
          .finally(() => {
            // A button, not a state, so it can be pressed again.
            service.updateCharacteristic(this.Characteristic.On, false);
          });
      });
  }

  /**
   * Stops every shade: one command per hub group, so they all halt together,
   * and one per shade the hub reported no group for. Confirm known moves
   * first, before asking the remaining shades for their positions.
   */
  async stopAllShades(): Promise<void> {
    const shadeIds = [...this.accessories.keys()];
    this.log.info('Stopping all %d shades', shadeIds.length);
    clearTimeout(this.stopAllTimer);
    const moving: number[] = [];
    const remaining: number[] = [];
    const idle = new Map<number, number>();
    const groups = new Set<number>();
    const ungrouped: number[] = [];
    for (const shadeId of shadeIds) {
      const state = this.controller(shadeId);
      if (this.pendingScenes || state.recentlyMoving) {
        moving.push(shadeId);
      } else {
        remaining.push(shadeId);
        const baseline = state.positions[HubPosition.BOTTOM];
        const source = state.sources.get(HubPosition.BOTTOM);
        if (baseline !== undefined && (source === 'hub' || source === 'confirmed')
          && this.accessories.get(shadeId)?.context.shadeType === ShadeKind.ROLLER) {
          idle.set(shadeId, baseline);
        }
      }
      this.cancelPendingMotion(shadeId);
      this.handlers.get(shadeId)?.reportStopped();
      const groupId = this.shadeGroups.get(shadeId);
      if (groupId === undefined) {
        ungrouped.push(shadeId);
      } else {
        groups.add(groupId);
      }
    }

    const revisions = this.revisions();
    const results = await Promise.allSettled([
      ...[...groups].map((groupId) => this.hub.stopGroup(groupId)),
      ...ungrouped.map((shadeId) => this.hub.stopShade(shadeId)),
    ]);
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (!this.shuttingDown && shadeIds.some(id => revisions.get(id)?.())) {
      const confirm = async (id: number) => {
        if (revisions.get(id)?.()) {
          await this.confirmStop(id, true, failed ? undefined : idle.get(id));
        }
      };
      // Queue the second reads for moving shades before any idle read.
      this.stopAllTimer = setTimeout(() => {
        void Promise.all(moving.map(confirm))
          .then(() => Promise.all(remaining.map(confirm)))
          .catch(err => logError(this.log, 'Confirming Stop All failed:', err));
      }, STOP_SETTLE_MS);
    }
    if (failed) {
      throw failed.reason;
    }
  }

  private cancelPendingMotion(shadeId: number): void {
    this.controller(shadeId).cancel();
  }

  private scheduleStopCheck(shadeId: number, delay: number, check: () => Promise<void>): void {
    this.controller(shadeId).scheduleStop(delay, check);
  }

  /**
   * Unless an idle roller matches its baseline, read a stopped shade twice. Readings that agree mean it halted, and that
   * position is shown. Readings that differ mean it missed the stop and is
   * still moving: it gets one more stop, and after that the plugin waits for
   * the move to finish. A read that times out carries the hub's stored target,
   * not the shade's position, so it never counts: the shade is read once more,
   * and without two answers it is read again once any move would be over.
   * A new move for the shade ends the check wherever it is.
   */
  private async confirmStop(shadeId: number, mayStopAgain: boolean, baseline?: number): Promise<void> {
    const state = this.controller(shadeId);
    const revision = state.revision;
    const current = () => !this.shuttingDown && state.revision === revision;

    const readings: PowerViewShade[] = [];
    for (let attempt = 0; attempt < 3 && readings.length < 2; attempt++) {
      const shade = await this.readAfterStop(shadeId);
      await this.sceneActivation;
      if (!current()) {
        return;
      }
      if (shade) {
        // Only an unchanged first RF answer for a known single rail can
        // skip the second read. Remote movement or a miss needs both.
        const positions = shade.positions;
        if (attempt === 0 && baseline !== undefined && positions?.posKind1 === HubPosition.BOTTOM
          && Object.keys(positions).length === 2 && Math.round(100 * positions.position1 / 65535) === baseline) {
          this.applyStoppedShade(shade);
          return;
        }
        readings.push(shade);
      }
    }

    const [first, second] = readings;
    if (first && second && positionsSettled(first.positions, second.positions, STOP_SETTLED_TOLERANCE)) {
      this.applyStoppedShade(second);
      return;
    }

    if (second && mayStopAgain) {
      this.log.warn('Shade %s is still moving after a stop; sending stop again', this.shadeLabel(shadeId));
      try {
        await this.hub.stopShade(shadeId);
      } catch (err) {
        logError(this.log, `Stopping shade ${this.shadeLabel(shadeId)} again failed:`, err);
      }
      if (current()) {
        this.scheduleStopCheck(shadeId, STOP_SETTLE_MS, () => this.confirmStop(shadeId, false));
      }
      return;
    }

    this.log.warn(
      second
        ? 'Shade %s did not stop; asking shades again in %ds, once its move is over'
        : 'Shade %s did not answer twice after a stop; asking shades again in %ds',
      this.shadeLabel(shadeId), STOP_FINAL_READ_MS / 1000,
    );
    this.scheduleStopCheck(shadeId, STOP_FINAL_READ_MS, async () => {
      const final = await this.readAfterStop(shadeId);
      if (final && current()) {
        this.applyStoppedShade(final);
      }
    });
  }

  private async readAfterStop(shadeId: number): Promise<PowerViewShade | undefined> {
    try {
      const shade = await this.hub.getShade(shadeId, { refresh: true });
      if (!shade.timedOut) {
        return shade;
      }
      this.log.warn('Shade %s did not answer after a stop', this.shadeLabel(shadeId));
    } catch (err) {
      logError(this.log, `Reading shade ${this.shadeLabel(shadeId)} after a stop failed:`, err);
    }
    return undefined;
  }

  private applyStoppedShade(shade: PowerViewShade): void {
    const positions = this.handlers.get(shade.id)?.updateShadeValues(shade, true, 'confirmed') ?? null;
    this.log.info('Shade %s stopped at %s', this.shadeLabel(shade.id), JSON.stringify(positions));
  }

  async jogShade(shadeId: number): Promise<Partial<Record<HubPosition, number>> | null> {
    const accessory = this.accessories.get(shadeId);
    if (accessory?.context.jogSupported === false) {
      return null;
    }

    try {
      const shade = await this.hub.jogShade(shadeId);
      const handler = this.handlers.get(shadeId);
      return handler?.updateShadeValues(shade) ?? null;
    } catch (err) {
      if (
        isHubError(err)
        && (err.code === HubErrorCode.NotFound || err.code === HubErrorCode.BadRequest)
      ) {
        if (accessory) {
          accessory.context.jogSupported = false;
        }
        this.log.warn('Jog motion not supported for shade %s', this.shadeLabel(shadeId));
        return null;
      }
      throw err;
    }
  }

  async jogShadeOnIdentify(shadeId: number): Promise<void> {
    try {
      await this.jogShade(shadeId);
    } catch (err) {
      logError(this.log, `Identify/jog failed for shade ${this.shadeLabel(shadeId)}:`, err);
    }
  }

  private notePositionsOmittedOnce(shadeId: number): void {
    if (this.positionsOmittedLogged.has(shadeId)) {
      return;
    }
    this.positionsOmittedLogged.add(shadeId);
    this.log.info(
      'Shade %s: hub has no position cached (it forgets them about an hour after a move); '
      + 'using the last known position. Logged once per shade.',
      this.shadeLabel(shadeId),
    );
  }

  warnPositionKindErrorOnce(shadeId: number): void {
    if (this.posKindErrorLogged.has(shadeId)) {
      return;
    }
    this.posKindErrorLogged.add(shadeId);
    this.log.warn('Shade %s reported position kind error (%d) from hub', this.shadeLabel(shadeId), POSITION_KIND_ERROR);
  }
}
