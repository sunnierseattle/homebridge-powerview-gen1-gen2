import type { PlatformConfig } from 'homebridge';

/**
 * Platform name users put in config.json as `"platform": "PowerView"`.
 */
export const PLATFORM_NAME = 'PowerView';

/**
 * Must match package.json `name` — used when registering platform accessories.
 */
export const PLUGIN_NAME = 'homebridge-powerview-gen1-gen2';

export const SHADE_POLL_INTERVAL_MS = 30_000;

/**
 * Consecutive hub shade lists a shade must be absent from before its accessory
 * is unregistered. Removal is irreversible for the user's rooms and automations,
 * so a single short response must never trigger it.
 */
export const SHADE_REMOVAL_THRESHOLD = 3;

/**
 * How long a shade takes to travel its full range. Used to animate HomeKit's
 * position while the motor runs, rather than reporting arrival on command.
 */
export const SHADE_FULL_TRAVEL_MS = 20_000;
/** Floor on an estimated travel, so a tiny nudge still reads as movement. */
export const SHADE_MIN_TRAVEL_MS = 1_000;
/**
 * Reading a shade after a stop. Wait STOP_SETTLE_MS for the motor to come to
 * rest, then read twice: readings within STOP_SETTLED_TOLERANCE (1%) of each
 * other mean it halted. A shade can miss a stop (Left missed 3 of 4 on build
 * 1056), so readings that differ get one more stop, and after that the plugin
 * waits STOP_FINAL_READ_MS for the move to finish before reading it.
 */
export const STOP_SETTLE_MS = 2_000;
export const STOP_SETTLED_TOLERANCE = 655;
export const STOP_FINAL_READ_MS = 45_000;
/** Heal sweep bounds: never more often than this, and a gap between shades. */
export const MIN_HEAL_SWEEP_INTERVAL_MINUTES = 30;
export const HEAL_SWEEP_GAP_MS = 4_000;
export const MIN_HEAL_SWEEP_GAP_MS = 1_000;
/** Default for verifyAfterMove: long enough for a full travel to finish. */
export const VERIFY_DELAY_MS = 30_000;
/** Bounds on a configured verify delay. */
export const MIN_VERIFY_DELAY_MS = 5_000;
export const MAX_VERIFY_DELAY_MS = 300_000;

/** Ceiling on the slider debounce, so a typo cannot make a tap feel ignored. */
export const MAX_SET_POSITION_DEBOUNCE_MS = 5_000;

/**
 * How often to re-check the hub still points its push feed at us. The hub keeps
 * delivering without a keep-alive, but `enabled` resets across a hub reboot, so
 * this re-enables it. A read, then a write only if it drifted.
 */
export const LIVE_UPDATES_REARM_MS = 5 * 60_000;

/** Shadow mode: wait for the motor to settle before the comparison RF read. */
export const SHADOW_SETTLE_MS = 3_000;
/** Shadow mode: a move with no `stops` event within this window counts as a miss. */
export const SHADOW_MISS_WINDOW_MS = 25_000;
/** Shadow mode: feed-vs-RF difference (percent) at or under which they agree. */
export const SHADOW_TOLERANCE_PCT = 2;

/** Minimum gap between cheap background reads of the same shade. */
export const BACKGROUND_REFRESH_INTERVAL_MS = 10_000;

/**
 * Default local time for the optional daily battery poll (API: updateBatteryLevel).
 *
 * The poll is opt-in — see resolveBatteryPollSettings. It is an RF round-trip
 * that wakes the shade motor: audible, and it nudges the shade.
 */
export const BATTERY_POLL_DEFAULT_AT = '14:00';

/**
 * Default quiet window (local time) for anything that actuates hardware.
 * Homebridge can restart unattended, so a startup position sync must not be
 * free to wake five motors at 03:00.
 */
export const QUIET_START_HOUR = 21;
export const QUIET_END_HOUR = 8;

export enum ShadeKind {
  ROLLER = 1,
  TOP_BOTTOM = 2,
  HORIZONTAL = 3,
  VERTICAL = 4,
  /** Capability 6. Primary rail runs reversed relative to bottom-up shades. */
  TOP_DOWN = 5,
  /** Capability 2. Tilt spans 180 degrees, not the 90 that HORIZONTAL assumes. */
  HORIZONTAL_180 = 6,
  /** Capability 5. Tilt only, no lift. */
  TILT_ONLY = 7,
  /** Capabilities 8 and 9. Duolite / overlapped panels. */
  DUAL_OVERLAPPED = 8,
}

/**
 * Shade type -> ShadeCapabilities, from the PowerView Hub REST API v2 appendix
 * (jlaur/hdpowerview-doc v1.0.4). The official specification leaves the
 * ShadeType schema empty, so this table is the only published mapping.
 */
export const SHADE_TYPE_CAPABILITY: Readonly<Record<number, number>> = {
  1: 0, 4: 0, 5: 0, 6: 0, 7: 6, 8: 7, 9: 7, 18: 1, 23: 1, 38: 9,
  42: 0, 43: 1, 44: 1, 47: 7, 49: 0, 51: 2, 54: 3, 55: 3, 56: 3,
  62: 2, 65: 8, 66: 5, 69: 4, 70: 4, 71: 4, 79: 8,
};

/** Kinds whose position and tilt maths this plugin actually implements. */
export const FULLY_SUPPORTED_KINDS: readonly ShadeKind[] = [
  ShadeKind.ROLLER,
  ShadeKind.TOP_BOTTOM,
  ShadeKind.HORIZONTAL,
  ShadeKind.VERTICAL,
];

export const SUBTYPE = {
  BOTTOM: 'bottom',
  TOP: 'top',
} as const;

/** Context stored on the Stop Shades switch, to tell it from a shade on restore. */
export interface StopSwitchContext {
  stopSwitch: true;
}


/** Context stored on a scene accessory, to tell it from a shade on restore. */
export interface SceneContext {
  sceneId: number;
}

export interface PowerViewPlatformConfig extends PlatformConfig {
  host?: string;
  refreshShades?: boolean;
  pollShadesForUpdate?: boolean;
  strictErrors?: boolean;
  /** Spacing between serialised hub requests, ms. Raise it if your hub struggles. */
  requestIntervalMs?: number;
  /**
   * Animate the shade's travel in HomeKit instead of reporting the commanded
   * position straight away. Truer while a shade is moving, but the tile does not
   * change for the length of the travel, which reads as unresponsive.
   */
  reportTravel?: boolean;
  /**
   * Re-read a shade over RF once after it is commanded, to catch a motor that
   * stopped short. Off by default: it wakes the motor once per burst of moves.
   */
  verifyAfterMove?: boolean;
  /** How long after the last command to verify. Defaults to 30000. */
  verifyDelayMs?: number;
  /**
   * Add stop (HomeKit Hold Position) to each shade. "auto", the default, offers it on Gen 2
   * hubs, which halt a moving shade, and not on Gen 1 hubs, which ignore it.
   */
  stopCommand?: 'auto' | 'on' | 'off';
  /**
   * Add a Stop Shades switch that stops every shade. Apple's Home app and Siri
   * do not offer Hold, but they do offer switches. Only where stop is on.
   */
  stopSwitch?: boolean;
  /** Send only the last value of a slider drag, after this many ms of rest. 0 disables. */
  setPositionDebounceMs?: number;
  /** Stop a moving shade before sending it a different target. Only where stop is on. */
  stopBeforeRetarget?: boolean;
  /** Expose hub scenes as HomeKit switches. Nothing appears if none are defined. */
  exposeScenes?: boolean;
  /**
   * Subscribe to the hub's push feed for live shade positions (Gen 2 only).
   * The hub POSTs motion events to this host, so HomeKit tracks moves — including
   * the true position after a stop, and moves made outside HomeKit — without the
   * RF reads a refresh costs. Off by default.
   */
  liveUpdates?: boolean;
  /** Port the plugin listens on for the hub's push feed. 0 or unset picks one. */
  liveUpdatesPort?: number;
  /**
   * Shadow mode: with the feed primary, also RF-read each stop and log how far
   * the feed diverged, plus any move that produced no stop event. It wakes the
   * motor on every stop, so it is a temporary measurement aid for deciding
   * whether the feed can be trusted on its own, not an everyday setting.
   */
  liveUpdatesShadow?: boolean;
  /** Scenes to keep out of HomeKit, by name (case-insensitive) or numeric hub id. */
  excludeScenes?: Array<string | number>;
  /** Text put in front of each new scene switch's name, such as "Scene: ". */
  sceneNamePrefix?: string;
  /**
   * Re-read every shade over RF this often, one at a time, to catch moves
   * HomeKit never heard about. 0 or unset is off: it wakes every motor.
   */
  healSweepIntervalMinutes?: number;
  /** Pause between shades in a heal sweep. Defaults to 4000. */
  healSweepGapMs?: number;
  /** Opt in to the daily battery poll. Off by default: it wakes the shade motor. */
  batteryPolling?: boolean;
  /** Local "HH:MM" time for the daily battery poll. Defaults to 14:00. */
  batteryPollAt?: string;
  /** Re-sync positions over RF once at startup. Defaults to true. */
  syncPositionsOnStart?: boolean;
  /** Hours when shades are not asked at startup or on a schedule. `false` or `enabled: false` turns it off. */
  quietHours?: { enabled?: boolean; start: number; end: number } | false;
  forceRollerShades?: number[];
  forceTopBottomShades?: number[];
  forceHorizontalShades?: number[];
  forceVerticalShades?: number[];
}

export interface ShadeContext {
  shadeId: number;
  shadeType: ShadeKind;
  /** False when the hub rejected motion jog for this shade. */
  jogSupported?: boolean;
  /** Last known positions, persisted so a restart does not report 0. */
  lastPositions?: Partial<Record<number, number>>;
}
