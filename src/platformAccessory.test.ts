import { Characteristic, Service } from '@homebridge/hap-nodejs';
import type { PlatformAccessory } from 'homebridge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHarness, type Harness } from './homebridge.harness.js';
import { PowerViewPlatform } from './platform.js';
import { PowerViewPlatformAccessory } from './platformAccessory.js';
import type { PowerViewShade } from './powerviewHub.js';
import { ShadeKind, SUBTYPE, type PowerViewPlatformConfig, type ShadeContext } from './settings.js';

/** A real Response, so body streaming and size limits behave as in production. */
function hubResponse(body: unknown, status = 200, contentType = 'application/json'): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: contentType ? { 'content-type': contentType } : {},
  });
}

/** 75% of the hub's 0-65535 range. */
const HUB_75_PERCENT = 49151;
/** 45 degrees of the hub's 0-32767 vane range. */
const HUB_45_DEGREES = 16383;

function config(): PowerViewPlatformConfig {
  return {
    platform: 'PowerView',
    name: 'PowerView',
    host: '127.0.0.1',
    syncPositionsOnStart: false,
  } as PowerViewPlatformConfig;
}

function shade(positions: Record<string, number>): PowerViewShade {
  return { id: 1, name: 'U2hhZGU=', positions } as PowerViewShade;
}

function bottomService(accessory: PlatformAccessory<ShadeContext>): Service {
  const service = accessory.getServiceById(Service.WindowCovering, SUBTYPE.BOTTOM);
  if (!service) {
    throw new Error('no bottom Window Covering service');
  }
  return service;
}

describe('PowerViewPlatformAccessory', () => {
  let harness: Harness;
  let platform: PowerViewPlatform;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(hubResponse(({}), 200, 'application/json')));
    harness = createHarness();
    platform = new PowerViewPlatform(harness.log, config(), harness.api);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function handlerFor(shadeType: ShadeKind, lastPositions?: Record<number, number>) {
    const accessory = harness.newAccessory('Shade 1', {
      shadeId: 1,
      shadeType,
      jogSupported: true,
      ...(lastPositions ? { lastPositions } : {}),
    });
    return { accessory, handler: new PowerViewPlatformAccessory(platform, accessory, harness.log) };
  }

  it('keeps the accepted target readable until the move finishes and rolls it back on failure', async () => {
    const { accessory, handler } = handlerFor(ShadeKind.ROLLER);
    handler.updateShadeValues(shade({ posKind1: 1, position1: HUB_75_PERCENT }));
    const target = bottomService(accessory).getCharacteristic(Characteristic.TargetPosition);
    target.updateValue(10);
    expect(await target.handleGetRequest()).toBe(10);
    handler.restoreTarget(1);
    expect(target.value).toBe(75);
  });

  it('passes the position source to the cache with a single update', () => {
    const { handler } = handlerFor(ShadeKind.ROLLER);
    const cache = vi.spyOn(platform, 'cachePositions');
    handler.updateShadeValues(shade({ posKind1: 1, position1: HUB_75_PERCENT }), true, 'confirmed');
    expect(cache).toHaveBeenCalledExactlyOnceWith(1, { 1: 75 }, 'confirmed');
  });

  it('keeps the last battery reading through a position-only timeout response', () => {
    const { accessory, handler } = handlerFor(ShadeKind.ROLLER);
    handler.updateShadeValues({ ...shade({ posKind1: 1, position1: 0 }), batteryStatus: 1, batteryStrength: 10 });
    handler.updateShadeValues({ ...shade({ posKind1: 1, position1: 0 }), timedOut: true });
    const battery = accessory.getService(Service.Battery);
    expect(battery).toBeDefined();
    expect(battery?.getCharacteristic(Characteristic.StatusLowBattery).value).toBe(Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW);
  });

  it('does not retain battery fields on a successful position-only reply', () => {
    const { accessory, handler } = handlerFor(ShadeKind.ROLLER);
    handler.updateShadeValues({ ...shade({ posKind1: 1, position1: 0 }), batteryStatus: 1, batteryStrength: 10 });
    handler.updateShadeValues({ ...shade({ posKind1: 1, position1: 0 }), timedOut: false });
    expect(accessory.getService(Service.Battery)).toBeUndefined();
  });

  it.each([false, true])('uses a fresh strength without the old low status (timedOut=%s)', (timedOut) => {
    const { accessory, handler } = handlerFor(ShadeKind.ROLLER);
    handler.updateShadeValues({ ...shade({ posKind1: 1, position1: 0 }), batteryStatus: 1, batteryStrength: 10 });
    handler.updateShadeValues({ ...shade({ posKind1: 1, position1: 0 }), batteryStrength: 60, timedOut });
    expect(accessory.getService(Service.Battery)?.getCharacteristic(Characteristic.StatusLowBattery).value)
      .toBe(Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL);
  });

  it('restores the persisted position instead of reporting fully closed', () => {
    // Persisting positions is pointless if configure() then slams the
    // characteristic to 0, which HomeKit renders as "fully closed".
    const accessory = harness.newAccessory('Shade 1', {
      shadeId: 1,
      shadeType: ShadeKind.ROLLER,
      jogSupported: true,
      lastPositions: { 1: 75 },
    });

    platform.configureAccessory(accessory as PlatformAccessory);

    expect(bottomService(accessory).getCharacteristic(Characteristic.CurrentPosition).value)
      .toBe(75);
  });

  it('does not offer HoldPosition before the hub is known to honour it', () => {
    // motion "stop" is answered 200 and ignored on build 827: a shade told to
    // stop 6s into travel went all the way. Until the hub generation is known,
    // offering Hold could claim a stop that never happens.
    const { accessory } = handlerFor(ShadeKind.ROLLER);

    expect(bottomService(accessory).testCharacteristic(Characteristic.HoldPosition)).toBe(false);
  });

  it('offers HoldPosition when stop is turned on', () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(hubResponse(({}), 200, 'application/json')));
    const forced = new PowerViewPlatform(
      harness.log,
      { ...config(), stopCommand: 'on' } as PowerViewPlatformConfig,
      harness.api,
    );
    const accessory = harness.newAccessory('Shade 1', {
      shadeId: 1,
      shadeType: ShadeKind.ROLLER,
      jogSupported: true,
    });

    new PowerViewPlatformAccessory(forced, accessory, harness.log);

    expect(bottomService(accessory).testCharacteristic(Characteristic.HoldPosition)).toBe(true);
  });

  it('removes a HoldPosition restored from an older cached accessory', () => {
    const accessory = harness.newAccessory('Shade 1', {
      shadeId: 1,
      shadeType: ShadeKind.ROLLER,
      jogSupported: true,
    });
    accessory.addService(Service.WindowCovering, 'Shade 1', SUBTYPE.BOTTOM)
      .getCharacteristic(Characteristic.HoldPosition);

    new PowerViewPlatformAccessory(platform, accessory, harness.log);

    expect(bottomService(accessory).testCharacteristic(Characteristic.HoldPosition)).toBe(false);
  });

  it('keeps the reported position when a tilt value arrives for a horizontal shade', () => {
    const { accessory, handler } = handlerFor(ShadeKind.HORIZONTAL);

    handler.updateShadeValues(shade({
      posKind1: 1,
      position1: HUB_75_PERCENT,
      posKind2: 3,
      position2: HUB_45_DEGREES,
    }), true);

    const service = bottomService(accessory);
    expect(service.getCharacteristic(Characteristic.CurrentPosition).value).toBe(75);
    expect(service.getCharacteristic(Characteristic.CurrentHorizontalTiltAngle).value).toBe(45);
  });

  it('keeps the reported tilt when the hub lists vanes before the bottom rail', () => {
    const { accessory, handler } = handlerFor(ShadeKind.HORIZONTAL);

    // Applying the bottom rail resets the tilt, so handling kinds in the
    // order the hub lists them reported a 45-degree shade as 0.
    handler.updateShadeValues(shade({
      posKind1: 3,
      position1: HUB_45_DEGREES,
      posKind2: 1,
      position2: HUB_75_PERCENT,
    }), true);

    const service = bottomService(accessory);
    expect(service.getCharacteristic(Characteristic.CurrentPosition).value).toBe(75);
    expect(service.getCharacteristic(Characteristic.CurrentHorizontalTiltAngle).value).toBe(45);
  });

  it('keeps the reported position when a tilt value arrives for a vertical shade', () => {
    const { accessory, handler } = handlerFor(ShadeKind.VERTICAL);

    handler.updateShadeValues(shade({
      posKind1: 1,
      position1: HUB_75_PERCENT,
      posKind2: 3,
      position2: 0,
    }), true);

    expect(bottomService(accessory).getCharacteristic(Characteristic.CurrentPosition).value)
      .toBe(75);
  });

  it('never caches NaN from an unusable vertical tilt value', () => {
    const { accessory, handler } = handlerFor(ShadeKind.VERTICAL);

    // posKind present with no matching position: the arithmetic yields NaN.
    // HAP rejects the characteristic write, but the NaN still reaches the
    // position map — where it defeats positionMapsEqual (NaN !== NaN), so
    // every subsequent read rewrites the accessory cache file.
    const positions = handler.updateShadeValues(shade({ posKind1: 3 }), true);

    expect(Object.values(positions ?? {}).some(Number.isNaN)).toBe(false);
    const value = bottomService(accessory)
      .getCharacteristic(Characteristic.CurrentVerticalTiltAngle).value;
    expect(Number.isNaN(value)).toBe(false);
  });

  it('reads every reported position kind, even across a gap', () => {
    const { accessory, handler } = handlerFor(ShadeKind.TOP_BOTTOM);

    // posKind2 absent: the old loop stopped dead and never saw posKind3.
    const positions = handler.updateShadeValues(shade({
      posKind1: 1,
      position1: HUB_75_PERCENT,
      posKind3: 2,
      position3: HUB_75_PERCENT,
    }), true);

    expect(positions?.[2]).toBe(75);
    const top = accessory.getServiceById(Service.WindowCovering, SUBTYPE.TOP);
    expect(top?.getCharacteristic(Characteristic.CurrentPosition).value).toBe(75);
  });
});
