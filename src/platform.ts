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
  HomeAutomationFeed,
  positionForService,
  type WebhookMotionEvent,
} from './homeAutomation.js';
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
  railPercent,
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
  SHADE_REMOVAL_THRESHOLD,
  BACKGROUND_REFRESH_INTERVAL_MS,
  SHADE_FULL_TRAVEL_MS,
  STOP_FINAL_READ_MS,
  STOP_SETTLED_TOLERANCE,
  STOP_SETTLE_MS,
  SHADE_MIN_TRAVEL_MS,
  HEAL_SWEEP_GAP_MS,
  MIN_HEAL_SWEEP_GAP_MS,
  MIN_HEAL_SWEEP_INTERVAL_MINUTES,
  VERIFY_DELAY_MS,
  MIN_VERIFY_DELAY_MS,
  MAX_VERIFY_DELAY_MS,
  MAX_SET_POSITION_DEBOUNCE_MS,
  LIVE_UPDATES_REARM_MS,
  SHADOW_SETTLE_MS,
  SHADOW_MISS_WINDOW_MS,
  SHADOW_TOLERANCE_PCT,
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

interface MotionRecord {
  /** Start and end of the move in percent, for estimating where a stop lands. */
  from: number;
  to: number;
  start: number;
  until: number;
}

interface PendingRetarget {
  value: number;
  hubValue: number;
  callbacks: Array<(error: Error | null) => void>;
  /** Set when a user stop arrives during the wait, so the move is not sent. */
  cancelled?: boolean;
}

/** Where a move is now, assuming constant speed over its estimated travel. */
function estimatePosition(record: MotionRecord, now: number): number {
  const span = record.until - record.start;
  const done = span > 0 ? Math.min(1, Math.max(0, (now - record.start) / span)) : 1;
  return Math.round(record.from + (record.to - record.from) * done);
}

/** How long a move from `from` to `to` (percent) is expected to take. */
function estimateTravelMs(from: number, to: number): number {
  return Math.max(
    SHADE_MIN_TRAVEL_MS,
    Math.round(SHADE_FULL_TRAVEL_MS * Math.abs(to - from) / 100),
  );
}

function shadeIdArray(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((id): id is number => typeof id === 'number') : [];
}


interface RfCheck {
  shadeId: number;
  /** Log prefix, "Asking shades after a move" or "Asking shades on schedule". */
  label: string;
  /** Log the read itself, not only a correction. */
  announce: boolean;
  /** The read has begun: a later request can no longer change how it logs. */
  started?: boolean;
  done: Promise<boolean>;
  resolve: (corrected: boolean) => void;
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
  private readonly healSweepGapMs: number;
  private readonly syncPositionsOnStart: boolean;
  private readonly exposeScenes: boolean;
  private readonly liveUpdates: boolean;
  private readonly liveUpdatesPort: number;
  private feed?: HomeAutomationFeed;
  /** True once the push feed is running, so position reads/verifies don't also wake the motor. */
  private feedActive = false;
  private readonly shadowMode: boolean;
  /** Per shade/position timers that fire if no `stops` event follows a move. */
  private readonly shadowMissTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Running tally of how the feed compares to RF ground truth, in shadow mode. */
  private readonly shadow = { moves: 0, stops: 0, misses: 0, mismatches: 0, maxDiff: 0 };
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
  private readonly lastPositions = new Map<number, PositionMap>();
  /** Consecutive shade lists a known shade has been missing from. */
  private readonly missingFromList = new Map<number, number>();
  private readonly positionsOmittedLogged = new Set<number>();
  private readonly unsupportedCapabilityLogged = new Set<number>();

  /** Shades with a background refresh already in flight, so reads don't pile up. */
  private readonly pendingRefresh = new Set<number>();
  /** When each shade last had a background read, so bursts don't stack up. */
  private readonly lastBackgroundRefresh = new Map<number, number>();
  /**
   * When each shade last answered an RF read of any kind (background, sweep,
   * verify, startup), so refreshShades doesn't wake the motor again for a
   * position that was read seconds ago.
   */
  private readonly lastRfRead = new Map<number, number>();
  /** Pending post-move verifies, one per shade, so a burst of moves costs one read. */
  private readonly verifyTimers = new Map<number, ReturnType<typeof setTimeout>>();
  /** Slider values waiting out the debounce, per shade/position. */
  private readonly debounced = new Map<string, ReturnType<typeof setTimeout>>();
  /** Each shade's hub group, from the shade list, so one command can stop a group. */
  private readonly shadeGroups = new Map<number, number>();
  /** Shade names from the last hub list, for log lines about a shade with no accessory yet. */
  private readonly hubShadeNames = new Map<number, string>();
  /** Pending reads of where a stopped shade halted, one per shade. */
  private readonly stopTimers = new Map<number, ReturnType<typeof setTimeout>>();
  /**
   * Bumped per shade when a new move makes its stop check moot, so a check
   * already reading neither re-stops the shade nor shows a stale position.
   */
  private readonly stopChecks = new Map<number, number>();
  /** Travel timers per shade/position, so a re-target cancels the old arrival. */
  private readonly travelTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * The last move sent per shade/position and when its estimated travel ends.
   * Kept whatever `reportTravel` says: it is how stopBeforeRetarget knows a
   * shade is still moving.
   */
  private readonly motion = new Map<string, MotionRecord>();
  /** Re-targets waiting out a stop, so a burst of commands sends only the last. */
  private readonly retargets = new Map<string, PendingRetarget>();
  public readonly sceneAccessories = new Map<number, PlatformAccessory<SceneContext>>();
  private readonly batteryRefreshDisabled = new Set<number>();
  private readonly posKindErrorLogged = new Set<number>();
  private batteryPollTimer?: ReturnType<typeof setTimeout>;
  private healSweepTimer?: ReturnType<typeof setTimeout>;
  /**
   * Shades waiting for an RF check from verifyAfterMove or the heal sweep, in
   * order, each at most once. One queue for both, so their reads never go out
   * back to back: each waits healSweepGapMs after the previous one finished.
   */
  private readonly rfChecks: RfCheck[] = [];
  private rfChecksRunning = false;
  private lastRfCheckEnd = 0;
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
    this.healSweepGapMs = typeof config.healSweepGapMs === 'number' && Number.isFinite(config.healSweepGapMs)
      ? Math.max(config.healSweepGapMs, MIN_HEAL_SWEEP_GAP_MS)
      : HEAL_SWEEP_GAP_MS;
    this.syncPositionsOnStart = config.syncPositionsOnStart !== false;
    this.exposeScenes = config.exposeScenes !== false;
    this.liveUpdates = config.liveUpdates === true;
    this.shadowMode = config.liveUpdatesShadow === true;
    this.liveUpdatesPort = typeof config.liveUpdatesPort === 'number'
      && Number.isInteger(config.liveUpdatesPort)
      && config.liveUpdatesPort > 0 && config.liveUpdatesPort <= 65535
      ? config.liveUpdatesPort
      : 0;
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
      for (const timer of this.travelTimers.values()) {
        clearTimeout(timer);
      }
      this.travelTimers.clear();
      for (const timer of this.verifyTimers.values()) {
        clearTimeout(timer);
      }
      this.verifyTimers.clear();
      for (const timer of this.debounced.values()) {
        clearTimeout(timer);
      }
      this.debounced.clear();
      for (const timer of this.stopTimers.values()) {
        clearTimeout(timer);
      }
      this.stopTimers.clear();
      this.feedActive = false;
      for (const timer of this.shadowMissTimers.values()) {
        clearTimeout(timer);
      }
      this.shadowMissTimers.clear();
      if (this.feed) {
        // Best-effort: tell the hub to stop POSTing to a port that is going away.
        void this.feed.stop();
        this.feed = undefined;
      }
    });
  }

  private async onLaunch(): Promise<void> {
    try {
      await this.updateHubInfo();
      if (this.pollShadesForUpdate) {
        this.pollShades();
      } else {
        await this.updateShades();
      }
      await this.updateScenes();
      this.syncStopSwitch();
      await this.startLiveUpdates();
      this.scheduleBatteryPoll();
      this.scheduleHealSweep();

      // Deliberately not awaited. The sync does an RF read per shade the hub has
      // no position for — seconds each, five motors on a cold cache — and
      // Homebridge should not sit unlaunched through it.
      void this.syncPositionsAtStartup().catch((err) => {
        logError(this.log, 'Asking shades at startup failed:', err);
      });
    } catch (err) {
      logError(this.log, 'Failed to start PowerView platform:', err);
      await this.explainStartupFailure(err);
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

  cachePositions(shadeId: number, positions: PositionMap | null): void {
    if (!positions) {
      return;
    }
    const existing = this.lastPositions.get(shadeId) ?? {};
    const merged = { ...existing, ...positions };
    this.lastPositions.set(shadeId, merged);

    // Persisted so a restart answers HomeKit with the last known position rather
    // than resolvePositionValue()'s 0, which reads as "fully closed" until the
    // background refresh lands — and sticks if that refresh times out.
    //
    // Mutating context alone does not write cachedAccessories to disk;
    // updatePlatformAccessories() is what schedules the save. Only call it when
    // the map actually changed, so ordinary reads don't rewrite the cache file.
    const accessory = this.accessories.get(shadeId);
    if (accessory && !positionMapsEqual(accessory.context.lastPositions, merged)) {
      accessory.context.lastPositions = merged;
      this.api.updatePlatformAccessories([accessory]);
    }
  }

  getCachedPosition(shadeId: number, position: HubPosition): number | undefined {
    const cached = this.lastPositions.get(shadeId)?.[position];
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
        this.lastPositions.set(shadeId, restored);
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
    this.lastPositions.delete(accessory.context.shadeId);
    this.batteryRefreshDisabled.delete(accessory.context.shadeId);
    this.lastUnansweredWarning.delete(accessory.context.shadeId);
    this.unansweredShades.delete(accessory.context.shadeId);
  }

  async updateShades(): Promise<void> {
    let shadeData: PowerViewShade[];
    try {
      shadeData = await this.hub.getShades();
    } catch (err) {
      this.logListPollError(err);
      return;
    }
    if (this.listWarned && this.listFailingSince !== undefined) {
      this.log.info('PowerView hub is answering again after %ds',
        Math.round((Date.now() - this.listFailingSince) / 1000));
    }
    this.listFailingSince = undefined;
    this.listWarned = false;

    const newShades: Record<number, PlatformAccessory<ShadeContext>> = {};

    for (const shade of shadeData) {
      if (typeof shade.id !== 'number' || !Number.isFinite(shade.id)) {
        this.log.warn('Skipping shade with invalid id from hub response');
        continue;
      }

      const hubName = decodeBase64Name(shade.name, '');
      if (hubName) {
        this.hubShadeNames.set(shade.id, hubName);
      }

      if (typeof shade.groupId === 'number' && Number.isFinite(shade.groupId)) {
        this.shadeGroups.set(shade.id, shade.groupId);
      }

      try {
        const existing = this.accessories.get(shade.id);
        newShades[shade.id] = existing
          ? this.updateShadeAccessory(shade, existing)
          : this.addShadeAccessory(shade);

        if (!this.handlers.has(shade.id)) {
          this.registerHandler(newShades[shade.id]);
        }

        const handler = this.handlers.get(shade.id);
        if (handler) {
          handler.updateShadeValues(shade);

          // Only when the list entry carried nothing to work with. /api/shades
          // already returns positions on hubs that report them, and every hub
          // call is serialised — so refetching each shade doubled the requests
          // per poll cycle for no new information.
          if (!shade.positions) {
            try {
              const shadeState = await this.hub.getShade(shade.id);
              handler.updateShadeValues(shadeState);
            } catch (err) {
              this.logPollError(`Failed to fetch shade ${this.shadeLabel(shade.id)} state:`, err);
            }
          }
        }
      } catch (err) {
        logError(this.log, `Failed to process shade ${this.shadeLabel(shade.id)}:`, err);
      }
    }

    // Unregistering an accessory is destructive — HomeKit loses its room,
    // its name and any automations referencing it, and none of that comes back
    // when the shade reappears. A hub under load can answer with a short list,
    // which once cost three of five shades. So a shade has to be missing from
    // several consecutive lists before it is treated as genuinely gone, and an
    // empty list is never evidence of anything.
    if (shadeData.length === 0) {
      this.log.debug('Hub returned no shades; keeping all %d accessories', this.accessories.size);
      return;
    }

    for (const [id, accessory] of [...this.accessories]) {
      if (newShades[id]) {
        this.missingFromList.delete(id);
        continue;
      }

      const misses = (this.missingFromList.get(id) ?? 0) + 1;
      this.missingFromList.set(id, misses);

      if (misses < SHADE_REMOVAL_THRESHOLD) {
        this.log.warn(
          'Shade %s missing from the hub list (%d/%d). Keeping it: a partial '
          + 'response would otherwise destroy the accessory.',
          formatShadeLabel(id, accessory.displayName), misses, SHADE_REMOVAL_THRESHOLD,
        );
        continue;
      }

      this.missingFromList.delete(id);
      this.removeShadeAccessory(accessory);
    }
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

  private pollShades(): void {
    if (this.shuttingDown) {
      return;
    }
    void this.updateShades()
      .catch((err) => {
        logError(this.log, 'Failed to poll shades from hub:', err);
      })
      .finally(() => {
        if (this.shuttingDown) {
          return;
        }
        this.shadePollTimer = setTimeout(() => this.pollShades(), SHADE_POLL_INTERVAL_MS);
      });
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
        await this.updateShade(id, true);
        refreshed++;
      } catch (err) {
        logError(this.log, `Asking shades at startup: failed for shade ${this.shadeLabel(id)}:`, err);
      }
    }

    this.log.info('Asking shades at startup: asked %d shade(s)', refreshed);
  }

  private scheduleBatteryPoll(): void {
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
    let corrected = 0;
    for (const id of [...this.accessories.keys()]) {
      if (this.shuttingDown) {
        return;
      }
      // One at a time through the shared queue, so a verify that comes due
      // mid-sweep slots in with the same gap instead of beside a sweep read.
      if (await this.queueRfCheck(id, 'Asking shades on schedule', false)) {
        corrected++;
      }
    }
    this.log.info('Asking shades on schedule: done, %d shade(s) corrected', corrected);
  }

  /**
   * Queues an RF read of one shade and resolves true if it corrected the
   * position HomeKit had. A shade already waiting is not queued twice: an
   * announced request takes over the waiting one, so its "checking" line and
   * result are not lost to a quieter scheduled read. A read already under way
   * has logged (or not) its start, so an announced request queues behind an
   * unannounced one; it shares an announced one, since each read wakes the motor.
   */
  private queueRfCheck(shadeId: number, label: string, announce: boolean): Promise<boolean> {
    const waiting = this.rfChecks.find((c) => c.shadeId === shadeId && !c.started);
    if (waiting) {
      if (announce && !waiting.announce) {
        waiting.announce = true;
        waiting.label = label;
      }
      return waiting.done;
    }
    const running = this.rfChecks.find((c) => c.shadeId === shadeId && c.started);
    if (running && (!announce || running.announce)) {
      return running.done;
    }
    let resolve!: (corrected: boolean) => void;
    const done = new Promise<boolean>((r) => {
      resolve = r;
    });
    this.rfChecks.push({ shadeId, label, announce, done, resolve });
    void this.runRfChecks();
    return done;
  }

  private async runRfChecks(): Promise<void> {
    if (this.rfChecksRunning) {
      return;
    }
    this.rfChecksRunning = true;
    try {
      while (this.rfChecks.length && !this.shuttingDown) {
        const wait = this.lastRfCheckEnd + this.healSweepGapMs - Date.now();
        if (this.lastRfCheckEnd && wait > 0) {
          await new Promise((resolve) => setTimeout(resolve, wait));
          continue;
        }
        const check = this.rfChecks[0];
        check.started = true;
        try {
          check.resolve(await this.checkShadeOverRf(check.shadeId, check.label, check.announce));
        } finally {
          this.rfChecks.shift();
          this.lastRfCheckEnd = Date.now();
        }
      }
    } finally {
      this.rfChecksRunning = false;
      if (this.shuttingDown) {
        for (const check of this.rfChecks.splice(0)) {
          check.resolve(false);
        }
      }
    }
  }

  /** Reads one shade over RF, updates HomeKit, and logs what changed. */
  private async checkShadeOverRf(shadeId: number, label: string, announce: boolean): Promise<boolean> {
    if (announce) {
      // Info: the read wakes the motor, so it must show in the default log
      // even when the shade turns out to be where HomeKit thought.
      this.log.info('%s: checking shade %s', label, this.shadeLabel(shadeId));
    }
    const before = { ...this.lastPositions.get(shadeId) };
    try {
      const { positions, timedOut } = await this.updateShade(shadeId, true);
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
      if (this.batteryRefreshDisabled.has(id)) {
        continue;
      }
      try {
        const shade = await this.hub.getShade(id, { updateBatteryLevel: true });
        const handler = this.handlers.get(id);
        handler?.updateShadeValues(shade);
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
    const shade = await this.hub.getShade(shadeId, { refresh });
    if (refresh) {
      this.lastRfRead.set(shadeId, Date.now());
    }
    const handler = this.handlers.get(shadeId);
    const positions = handler?.updateShadeValues(shade) ?? null;
    this.cachePositions(shadeId, positions);
    return { positions, timedOut: refresh ? shade.timedOut : undefined };
  }

  async getPosition(
    shadeId: number,
    position: HubPosition,
    callback: CharacteristicCallback,
  ): Promise<void> {
    this.log.debug('getPosition %s/%d', this.shadeLabel(shadeId), position);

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
    if (this.pendingRefresh.has(shadeId)) {
      return;
    }

    const last = this.lastBackgroundRefresh.get(shadeId) ?? 0;
    if (!refresh && Date.now() - last < BACKGROUND_REFRESH_INTERVAL_MS) {
      return;
    }
    // An RF read seconds ago already refreshed the cache; waking the motor again
    // costs battery for nothing new.
    const lastRf = this.lastRfRead.get(shadeId) ?? 0;
    if (refresh && Date.now() - lastRf < BACKGROUND_REFRESH_INTERVAL_MS) {
      return;
    }

    this.pendingRefresh.add(shadeId);
    this.lastBackgroundRefresh.set(shadeId, Date.now());
    void (async () => {
      try {
        this.log.debug('background refresh %s/%d (rf=%s)', this.shadeLabel(shadeId), position, refresh);
        const before = refresh && this.refreshShades
          ? { ...this.lastPositions.get(shadeId) }
          : undefined;
        await this.updatePosition(shadeId, position, refresh);
        if (before && !positionMapsEqual(before, this.lastPositions.get(shadeId) ?? {})) {
          this.scheduleFollowUpRead(shadeId);
        }
      } catch (err) {
        logError(this.log, `Background refresh failed for shade ${this.shadeLabel(shadeId)}:`, err);
      } finally {
        this.pendingRefresh.delete(shadeId);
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
   * the slider. With `setPositionDebounceMs` set, HomeKit is answered at once
   * and only the last value of a burst is sent, once the slider has rested.
   */
  async setPosition(
    shadeId: number,
    position: HubPosition,
    value: number,
    callback: (error: Error | null) => void,
  ): Promise<void> {
    if (
      !this.setPositionDebounceMs
      || typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)
    ) {
      // Invalid values go straight through, so HomeKit still gets the error.
      return this.commitPosition(shadeId, position, value, callback);
    }

    const key = `${shadeId}:${position}`;
    this.abandonStopCheck(shadeId);
    clearTimeout(this.debounced.get(key));
    this.debounced.set(key, setTimeout(() => {
      this.debounced.delete(key);
      // HomeKit was answered already, and commitPosition logs its own failure.
      void this.commitPosition(shadeId, position, value, () => undefined);
    }, this.setPositionDebounceMs));
    callback(null);
  }

  private async commitPosition(
    shadeId: number,
    position: HubPosition,
    value: number,
    callback: (error: Error | null) => void,
  ): Promise<void> {
    this.log.info('setPosition %s/%d = %d', this.shadeLabel(shadeId), position, value);

    if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) {
      callback(new Error(`Invalid value: ${value}`));
      return;
    }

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

    // A new move overrides a stop: its check would take the move for a missed
    // stop and halt the shade again.
    this.abandonStopCheck(shadeId);

    const key = `${shadeId}:${position}`;
    const waiting = this.retargets.get(key);
    if (waiting) {
      // A stop for this shade is settling. Take over its target, so the move
      // that follows goes straight to the latest one.
      waiting.value = value;
      waiting.hubValue = hubValue;
      waiting.callbacks.push(callback);
      return;
    }

    const moving = this.motion.get(key);
    let from = this.getCachedPosition(shadeId, position) ?? 0;
    if (
      this.stopBeforeRetarget
      // Only where the hub honours stop; elsewhere it would only add the wait.
      && this.stopEnabled
      && moving && Date.now() < moving.until
      // The same target again is not a re-target: the shade is already going there.
      && value !== moving.to
      // Stop halts the whole shade, so it would also cut short a move another
      // rail or the vanes are making. Re-target without it in that case.
      && !this.otherPositionMoving(shadeId, position)
    ) {
      const pending: PendingRetarget = { value, hubValue, callbacks: [callback] };
      this.retargets.set(key, pending);
      // The old move will not arrive, so its timer must not report that it did
      // while the stop settles.
      const arrival = this.travelTimers.get(key);
      if (arrival) {
        clearTimeout(arrival);
        this.travelTimers.delete(key);
      }
      await this.stopForRetarget(shadeId);
      if (this.retargets.get(key) === pending) {
        this.retargets.delete(key);
      }
      if (pending.cancelled) {
        // A stop from the user arrived during the wait. It wins: the shade stays
        // where it halted, and HomeKit is not left waiting.
        for (const cb of pending.callbacks) {
          cb(null);
        }
        return;
      }

      ({ value, hubValue } = pending);
      from = estimatePosition(moving, Date.now());
      callback = (error) => {
        for (const cb of pending.callbacks) {
          cb(error);
        }
      };
    }

    await this.sendPosition(shadeId, position, key, value, hubValue, from, callback);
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

  private otherPositionMoving(shadeId: number, position: HubPosition): boolean {
    const now = Date.now();
    for (const [key, record] of this.motion) {
      if (key.startsWith(`${shadeId}:`) && key !== `${shadeId}:${position}` && now < record.until) {
        return true;
      }
    }
    return false;
  }

  private async sendPosition(
    shadeId: number,
    position: HubPosition,
    key: string,
    value: number,
    hubValue: number,
    from: number,
    callback: (error: Error | null) => void,
  ): Promise<void> {
    try {
      const handler = this.handlers.get(shadeId);

      const shade = await this.hub.putShade(shadeId, position, hubValue, value);
      const start = Date.now();
      this.motion.set(key, { from, to: value, start, until: start + estimateTravelMs(from, value) });

      if (this.feedActive) {
        // The push feed is the source of truth: the hub's own level/stop events
        // land the tile at the real position. Animate toward the target for
        // instant feedback, but do not write the commanded value or schedule an
        // estimated arrival that would race — and overwrite — those events.
        handler?.reportMovement(position, from, value);
        if (this.shadowMode) {
          this.recordShadowMove(shadeId, position);
        }
      } else if (this.reportTravel) {
        // Truer: the hub's PUT reply only echoes the target, so feeding it into
        // CurrentPosition claims arrival while the motor is still running.
        handler?.reportMovement(position, from, value);
        this.scheduleArrival(shadeId, position, from, value);
      } else {
        // Default: report the commanded position at once, so the tile responds
        // when tapped. It is ahead of the shade for the length of the travel,
        // and a move that never physically happens goes unnoticed until
        // something refreshes that shade.
        const positions = handler?.updateShadeValues(shade, true) ?? null;
        this.cachePositions(shadeId, positions);
      }
      this.scheduleVerify(shadeId);
      callback(null);
    } catch (err) {
      logError(this.log, `setPosition failed for shade ${this.shadeLabel(shadeId)}/${position}:`, err);
      callback(err instanceof Error ? err : new Error(formatError(err)));
    }
  }

  /**
   * Publishes one stateless switch per hub scene.
   *
   * A scene is the only way to move a group together: it is a single call the
   * hub expands itself, so every motor gets its RF command at once. Driving the
   * same shades individually costs one serialised write each and they visibly
   * stagger.
   */
  async updateScenes(): Promise<void> {
    if (!this.exposeScenes) {
      return;
    }

    let scenes: PowerViewScene[];
    try {
      scenes = (await this.hub.getScenes()).sceneData;
    } catch (err) {
      logError(this.log, 'Failed to list scenes from hub:', err);
      return;
    }

    const seen = new Set<number>();
    for (const scene of scenes) {
      if (typeof scene.id !== 'number' || !Number.isFinite(scene.id)) {
        continue;
      }
      // Left out of `seen`, so a scene excluded after it was published is
      // removed by the sweep below rather than lingering in HomeKit.
      if (isSceneExcluded(this.excludedScenes, scene.id, decodeBase64Name(scene.name, ''))) {
        this.log.debug('Scene %s is in excludeScenes; not exposing it', formatSceneLabel(scene.id, decodeBase64Name(scene.name, '')));
        continue;
      }
      seen.add(scene.id);
      if (!this.sceneAccessories.has(scene.id)) {
        this.addSceneAccessory(scene);
      }
    }

    // Same reasoning as shades: an empty or short list is not evidence a scene
    // was deleted, and unregistering is irreversible for the user.
    if (scenes.length === 0) {
      return;
    }
    this.warnUnmatchedExclusions(scenes);
    for (const [id, accessory] of [...this.sceneAccessories]) {
      if (!seen.has(id)) {
        this.log.info('Removing scene %s', formatSceneLabel(id, accessory.displayName));
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.sceneAccessories.delete(id);
      }
    }
  }

  /**
   * Brings HomeKit up to date after a scene runs.
   *
   * The hub expands the scene itself and its reply names the shades but not
   * where they are going, so without this the Home app showed stale positions
   * until something else happened to refresh each shade. The scene's membership
   * carries the target positions, so this costs one cheap request and no RF wake.
   */
  private async applyScenePositions(sceneId: number): Promise<void> {
    let members: PowerViewSceneMember[];
    try {
      members = await this.hub.getSceneMembers(sceneId);
    } catch (err) {
      logError(this.log, `Could not read members of scene ${this.sceneLabel(sceneId)}:`, err);
      return;
    }

    for (const member of members) {
      const handler = this.handlers.get(member.shadeId);
      if (!handler || !member.positions) {
        continue;
      }
      const positions = handler.applyHubPositions(member.shadeId, member.positions, true);
      this.cachePositions(member.shadeId, positions);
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
    // With the push feed running, the hub reports the real position itself, so
    // there is no need to wake the motor with a verify read.
    if (!this.verifyAfterMove || this.shuttingDown || this.feedActive) {
      return;
    }
    clearTimeout(this.verifyTimers.get(shadeId));
    this.verifyTimers.set(shadeId, setTimeout(() => {
      this.verifyTimers.delete(shadeId);
      void this.verifyShade(shadeId);
    }, this.verifyDelayMs));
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
    if (this.shuttingDown || this.verifyTimers.has(shadeId)) {
      return;
    }
    this.verifyTimers.set(shadeId, setTimeout(() => {
      this.verifyTimers.delete(shadeId);
      if (!this.shuttingDown) {
        void this.queueRfCheck(shadeId, 'Asking shades after a change', true);
      }
    }, this.verifyDelayMs));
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
        void this.hub.activateScene(sceneId)
          .then(async (shadeIds) => {
            for (const shadeId of shadeIds ?? [...this.stopTimers.keys(), ...this.stopChecks.keys()]) {
              this.abandonStopCheck(shadeId);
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
            callback(null);
            await this.applyScenePositions(sceneId);
          })
          .catch((err) => {
            logError(this.log, `Failed to activate scene ${this.sceneLabel(sceneId)}:`, err);
            callback(err instanceof Error ? err : new Error(formatError(err)));
          })
          .finally(() => {
            // A scene is a button, not a state. Reset so it can be fired again.
            service.updateCharacteristic(this.Characteristic.On, false);
          });
      });
  }

  /**
   * Marks the shade arrived once its estimated travel has elapsed.
   *
   * Estimated rather than polled. A cached read cannot confirm arrival: right
   * after a set the hub already reports the commanded target, not where the
   * shade is. Only an RF refresh measures it, and that wakes the motor again the
   * moment it stopped. The startup sync and any later refresh correct the value
   * if the shade did not make it.
   */
  private scheduleArrival(
    shadeId: number,
    position: HubPosition,
    from: number,
    to: number,
  ): void {
    const key = `${shadeId}:${position}`;
    const existing = this.travelTimers.get(key);
    if (existing) {
      // A re-target mid-travel: the old timer would otherwise land later and
      // park the shade at a position it was already steered away from.
      clearTimeout(existing);
    }

    const travel = estimateTravelMs(from, to);

    this.travelTimers.set(key, setTimeout(() => {
      this.travelTimers.delete(key);
      if (this.shuttingDown) {
        return;
      }
      this.handlers.get(shadeId)?.reportArrival(position, to);
      this.cachePositions(shadeId, { [position]: to });
    }, travel));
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

    await this.hub.stopShade(shadeId);
    // The push feed delivers a `stops` event with the real stopped position and
    // cancels this check, so with the feed on it is only a long-delay fallback
    // for a dropped event, not the routine RF read.
    this.scheduleStopCheck(
      shadeId,
      this.feedActive ? STOP_FINAL_READ_MS : STOP_SETTLE_MS,
      () => this.confirmStop(shadeId, true),
    );
  }

  /**
   * Starts the Gen 2 push feed, if enabled. The feed delivers live positions
   * without the RF reads a refresh costs; if it cannot start (Gen 1, no reachable
   * address, slot taken) the plugin runs exactly as before.
   */
  private async startLiveUpdates(): Promise<void> {
    if (!this.liveUpdates) {
      return;
    }
    if (this.hubCapabilities?.generationHint === 'gen1') {
      this.log.info('Live updates need a Gen 2 hub; not starting it on this one');
      return;
    }

    const feed = new HomeAutomationFeed({
      hub: this.hub,
      hubHost: this.hubHost,
      log: this.log,
      port: this.liveUpdatesPort,
      rearmIntervalMs: LIVE_UPDATES_REARM_MS,
      onEvents: (events) => this.applyWebhookEvents(events),
    });
    // Assigned before the await so a shutdown during startup can stop it; start()
    // checks its own stopped flag at every await and bails.
    this.feed = feed;
    try {
      const url = await feed.start();
      if (url && !this.shuttingDown) {
        this.feedActive = true;
        if (this.shadowMode) {
          this.log.info(
            'Live-updates SHADOW mode is on: the feed is primary, but each stop is also RF-read to '
            + 'measure divergence. This wakes the motor on every stop — use it only to evaluate the feed.',
          );
        }
      } else {
        this.feed = undefined;
        if (url) {
          void feed.stop();
        }
      }
    } catch (err) {
      logError(this.log, 'Failed to start live updates:', err);
      this.feed = undefined;
    }
  }

  /**
   * Applies a batch of pushed motion events to HomeKit.
   *
   * `targetLevelChanged` animates the tile toward the target; `stops` lands it at
   * the shade's real position and cancels any estimated arrival, since the hub
   * just told us the truth. Everything else (begins/levelChanged/opens/closes) is
   * a hint already covered by these two. Positions are already 0-100.
   */
  applyWebhookEvents(events: WebhookMotionEvent[]): void {
    for (const event of events) {
      const position = positionForService(event.service);
      if (position === undefined) {
        continue;
      }
      const handler = this.handlers.get(event.shadeId);
      if (!handler) {
        continue;
      }
      try {
        if (
          event.type === 'targetLevelChanged'
          && typeof event.initialPosition === 'number'
          && typeof event.targetPosition === 'number'
        ) {
          // A fresh move supersedes any earlier estimated arrival still pending
          // for this rail, so it cannot later report a stale target as reached.
          this.cancelEstimatedArrival(event.shadeId, position);
          handler.reportMovement(position, event.initialPosition, event.targetPosition);
        } else if (event.type === 'stops' && typeof event.stoppedPosition === 'number') {
          this.cancelEstimatedArrival(event.shadeId, position);
          // The hub just reported the real stop, so cancel the fallback RF read.
          this.abandonStopCheck(event.shadeId);
          handler.reportArrival(position, event.stoppedPosition);
          this.cachePositions(event.shadeId, { [position]: event.stoppedPosition });
          this.log.debug(
            'Live update: shade %s/%d stopped at %d',
            this.shadeLabel(event.shadeId), position, event.stoppedPosition,
          );
          if (this.shadowMode) {
            this.noteShadowStop(event.shadeId, position, event.stoppedPosition);
          }
        }
      } catch (err) {
        logError(this.log, `Failed to apply live update for shade ${this.shadeLabel(event.shadeId)}:`, err);
      }
    }
  }

  /** Drops the estimated-arrival timer for a shade/position: the hub reported the real one. */
  private cancelEstimatedArrival(shadeId: number, position: HubPosition): void {
    const key = `${shadeId}:${position}`;
    const timer = this.travelTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.travelTimers.delete(key);
    }
  }

  /** Shadow mode: start the clock on a move, to catch a missing stop event. */
  private recordShadowMove(shadeId: number, position: HubPosition): void {
    this.shadow.moves++;
    const key = `${shadeId}:${position}`;
    clearTimeout(this.shadowMissTimers.get(key));
    this.shadowMissTimers.set(key, setTimeout(() => {
      this.shadowMissTimers.delete(key);
      this.shadow.misses++;
      this.log.warn(
        'Shadow: shade %s/%d move produced no stop event within %ds (misses %d / %d moves)',
        this.shadeLabel(shadeId), position, Math.round(SHADOW_MISS_WINDOW_MS / 1000),
        this.shadow.misses, this.shadow.moves,
      );
    }, SHADOW_MISS_WINDOW_MS));
  }

  /** Shadow mode: a stop arrived (clears the miss clock) — now RF-read to check it. */
  private noteShadowStop(shadeId: number, position: HubPosition, feedPct: number): void {
    const key = `${shadeId}:${position}`;
    const timer = this.shadowMissTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.shadowMissTimers.delete(key);
    }
    this.shadow.stops++;
    setTimeout(() => {
      if (!this.shuttingDown) {
        void this.shadowCompare(shadeId, position, feedPct);
      }
    }, SHADOW_SETTLE_MS);
  }

  /** Shadow mode: compare the feed's stopped position to an RF-measured one and log the divergence. */
  private async shadowCompare(shadeId: number, position: HubPosition, feedPct: number): Promise<void> {
    let measured: number | undefined;
    try {
      const shade = await this.hub.getShade(shadeId, { refresh: true });
      if (shade.timedOut) {
        this.log.debug('Shadow: RF read timed out for %s; comparison skipped', this.shadeLabel(shadeId));
        return;
      }
      measured = railPercent(shade.positions, position);
    } catch (err) {
      logError(this.log, `Shadow: RF comparison read failed for ${this.shadeLabel(shadeId)}:`, err);
      return;
    }
    if (measured === undefined) {
      this.log.debug('Shadow: no comparable RF position for %s/%d', this.shadeLabel(shadeId), position);
      return;
    }

    const diff = Math.abs(feedPct - measured);
    this.shadow.maxDiff = Math.max(this.shadow.maxDiff, diff);
    const line = `Shadow: shade ${this.shadeLabel(shadeId)}/${position} feed=${feedPct}% RF=${measured}% diff=${diff}%`;
    if (diff > SHADOW_TOLERANCE_PCT) {
      this.shadow.mismatches++;
      this.log.warn(
        '%s — MISMATCH (mismatches %d / %d stops, max diff %d%%)',
        line, this.shadow.mismatches, this.shadow.stops, this.shadow.maxDiff,
      );
    } else {
      this.log.info(
        '%s — ok (%d / %d stops within %d%%, max diff %d%%)',
        line, this.shadow.stops - this.shadow.mismatches, this.shadow.stops,
        SHADOW_TOLERANCE_PCT, this.shadow.maxDiff,
      );
    }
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
   * and one per shade the hub reported no group for. Then each shade is read
   * the same way as after a single stop.
   */
  async stopAllShades(): Promise<void> {
    const shadeIds = [...this.accessories.keys()];
    this.log.info('Stopping all %d shades', shadeIds.length);
    const groups = new Set<number>();
    const ungrouped: number[] = [];
    for (const shadeId of shadeIds) {
      this.cancelPendingMotion(shadeId);
      this.handlers.get(shadeId)?.reportStopped();
      const groupId = this.shadeGroups.get(shadeId);
      if (groupId === undefined) {
        ungrouped.push(shadeId);
      } else {
        groups.add(groupId);
      }
    }

    const results = await Promise.allSettled([
      ...[...groups].map((groupId) => this.hub.stopGroup(groupId)),
      ...ungrouped.map((shadeId) => this.hub.stopShade(shadeId)),
    ]);
    const stopDelay = this.feedActive ? STOP_FINAL_READ_MS : STOP_SETTLE_MS;
    for (const shadeId of shadeIds) {
      this.scheduleStopCheck(shadeId, stopDelay, () => this.confirmStop(shadeId, true));
    }
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) {
      throw failed.reason;
    }
  }

  private cancelPendingMotion(shadeId: number): void {
    const prefix = `${shadeId}:`;
    for (const timers of [this.debounced, this.travelTimers]) {
      for (const [key, timer] of timers) {
        if (key.startsWith(prefix)) {
          clearTimeout(timer);
          timers.delete(key);
        }
      }
    }
    clearTimeout(this.verifyTimers.get(shadeId));
    this.verifyTimers.delete(shadeId);
    this.abandonStopCheck(shadeId);
    // The shade is no longer moving, so a move after the stop needs no stop of
    // its own, and a re-target still waiting must not undo this one.
    for (const key of [...this.motion.keys()]) {
      if (key.startsWith(prefix)) {
        this.motion.delete(key);
      }
    }
    for (const [key, pending] of this.retargets) {
      if (key.startsWith(prefix)) {
        pending.cancelled = true;
        this.retargets.delete(key);
      }
    }
  }

  /** Drops a stop check, whether it is waiting or already reading the shade. */
  private abandonStopCheck(shadeId: number): void {
    clearTimeout(this.stopTimers.get(shadeId));
    this.stopTimers.delete(shadeId);
    this.stopChecks.set(shadeId, (this.stopChecks.get(shadeId) ?? 0) + 1);
  }

  private scheduleStopCheck(shadeId: number, delay: number, check: () => Promise<void>): void {
    this.stopTimers.set(shadeId, setTimeout(() => {
      this.stopTimers.delete(shadeId);
      if (!this.shuttingDown) {
        void check();
      }
    }, delay));
  }

  /**
   * Reads a stopped shade twice. Readings that agree mean it halted, and that
   * position is shown. Readings that differ mean it missed the stop and is
   * still moving: it gets one more stop, and after that the plugin waits for
   * the move to finish. A read that times out carries the hub's stored target,
   * not the shade's position, so it never counts: the shade is read once more,
   * and without two answers it is read again once any move would be over.
   * A new move for the shade ends the check wherever it is.
   */
  private async confirmStop(shadeId: number, mayStopAgain: boolean): Promise<void> {
    const check = this.stopChecks.get(shadeId) ?? 0;
    const current = () => !this.shuttingDown && (this.stopChecks.get(shadeId) ?? 0) === check;

    const readings: PowerViewShade[] = [];
    for (let attempt = 0; attempt < 3 && readings.length < 2; attempt++) {
      const shade = await this.readAfterStop(shadeId);
      if (!current()) {
        return;
      }
      if (shade) {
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
      if (final) {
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
    const positions = this.handlers.get(shade.id)?.updateShadeValues(shade, true) ?? null;
    this.cachePositions(shade.id, positions);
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
      const positions = handler?.updateShadeValues(shade) ?? null;
      this.cachePositions(shadeId, positions);
      return positions;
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
