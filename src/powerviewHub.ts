import { CommandScheduler, RequestPriority } from './commandScheduler.js';
import type { Logging } from 'homebridge';

import { HubError, HubErrorCode, formatError, logError } from './errors.js';
import { parsePositionMap, serializePositionMap } from './shadeUtils.js';

/**
 * How long a shade request waits before going out, so several sets for one
 * shade merge into a single PUT. Every ms here is latency on a HomeKit tap.
 */
const INITIAL_REQUEST_DELAY_MS = 100;
/**
 * Spacing between serialised hub requests.
 *
 * Briefly lowered to 25ms on the strength of a read-only probe, then restored:
 * cached reads never engage the hub's radio, but a PUT does, and a gen1 hub
 * drops TCP connections while transmitting. In use that lost two of five shades
 * in a group move. Overridable via `requestIntervalMs` for anyone who wants to
 * retune it against their own hub, with writes included this time.
 */
const DEFAULT_REQUEST_INTERVAL_MS = 100;
const MAINTENANCE_RETRY_ATTEMPTS = 3;
const MAINTENANCE_RETRY_DELAY_MS = 2000;
/**
 * A gen1 hub drops TCP connections while its radio is busy, which surfaces as a
 * bare `fetch failed`. Losing the request means the shade never moves, so a
 * transient network failure is retried rather than reported.
 */
const NETWORK_RETRY_ATTEMPTS = 3;
const NETWORK_RETRY_DELAY_MS = 500;
/**
 * Hard ceiling on any single hub request. Node's fetch has no default timeout, and
 * the hub serialises every call through one queue — a half-open socket would stall
 * every subsequent request forever.
 */
const REQUEST_TIMEOUT_MS = 15000;
/**
 * Most the plugin will buffer from one hub response. A shade list for a large
 * home is a few tens of kilobytes; anything approaching this is a hub fault or
 * something pretending to be a hub. Without a ceiling the body is read straight
 * into memory and can take the whole Homebridge process with it.
 */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export { RequestPriority };

export enum HubPosition {
  BOTTOM = 1,
  TOP = 2,
  VANES = 3,
}

export interface PowerViewScene {
  id: number;
  /** Base64, like shade names. */
  name: string;
  roomId?: number;
  order?: number;
}

export interface PowerViewSceneMember {
  id: number;
  sceneId: number;
  shadeId: number;
  positions?: ShadePositions;
}

export interface ShadePositions {
  [key: string]: number;
}

export interface ShadeFirmware {
  revision: number;
  subRevision: number;
  build: number;
  index?: number;
}

export interface PowerViewShade {
  id: number;
  name: string;
  type?: number;
  positions?: ShadePositions;
  timedOut?: boolean;
  batteryStatus?: number;
  batteryStrength?: number;
  firmware?: ShadeFirmware;
  roomId?: number;
  groupId?: number;
  secondaryName?: string;
}

interface QueuedRequest {
  shadeId: number;
  data?: {
    positions?: ShadePositions;
    motion?: string;
  };
  qs?: Record<string, string>;
  callbacks: Array<(err: Error | null, shade?: PowerViewShade) => void>;
}

export interface HubFirmware {
  mainProcessor?: {
    name: string;
    build?: number;
    revision?: number;
    subRevision?: number;
  };
  radio?: {
    build?: number;
    revision?: number;
    subRevision?: number;
  };
}

/** One radio link a shade reported in a survey, in dBm. */
export interface ShadeNeighbor {
  neighborId: number;
  rssi: number;
}

/** The hub's status light. Channels run 0-255, brightness 0-100. */
export interface HubColor {
  red: number;
  green: number;
  blue: number;
  brightness: number;
}

export interface HubUserData {
  hubName: string;
  serialNumber: string;
  rfStatus?: number;
  firmware?: HubFirmware;
  color?: HubColor;
}

export interface HubResponse<T> {
  ok: boolean;
  status: number;
  data?: T;
  userData?: HubUserData;
}

/**
 * Settles a shade promise from the queue's callback signature. Every queued
 * shade request resolves the same three ways, and the shape was repeated at
 * each of the six call sites.
 */
function settleShade(
  resolve: (shade: PowerViewShade) => void,
  reject: (err: Error) => void,
): (err: Error | null, shade?: PowerViewShade) => void {
  return (err, shade) => {
    if (err) {
      reject(err);
    } else if (shade) {
      resolve(shade);
    } else {
      reject(new HubError('No shade data returned', HubErrorCode.EmptyBody));
    }
  };
}

function checkPositions(positions?: ShadePositions): void {
  if (positions === undefined) {
    return;
  }
  if (!positions || typeof positions !== 'object' || Array.isArray(positions)
    || Object.entries(positions).some(([key, value]) =>
      /^position[0-9]+$/.test(key) && (!Number.isInteger(value) || value < 0 || value > 65535))) {
    throw new HubError('Invalid hub positions', HubErrorCode.MalformedBody);
  }
}

function checkedShade(shade?: PowerViewShade): PowerViewShade {
  if (!shade) {
    throw new HubError('No shade data returned', HubErrorCode.EmptyBody);
  }
  if (!Number.isSafeInteger(shade.id)) {
    throw new HubError('Invalid shade ID', HubErrorCode.MalformedBody);
  }
  checkPositions(shade.positions);
  return shade;
}

export class PowerViewHub {
  private readonly scheduler: CommandScheduler;
  private closed = false;
  private active?: AbortController;

  close(): void {
    this.closed = true;
    this.scheduler.close(new HubError('Hub client closed', HubErrorCode.Unreachable));
    this.active?.abort();
    this.mergeable.clear();
  }

  // Only requests whose bodies can still change. Ordering belongs to the scheduler.
  private readonly mergeable = new Set<QueuedRequest>();

  /** Names a shade in log lines; the platform swaps in one that adds the shade's name. */
  shadeLabel: (shadeId: number) => string = String;

  constructor(
    private readonly log: Logging,
    private readonly host: string,
    requestIntervalMs?: number,
  ) {
    this.scheduler = new CommandScheduler(typeof requestIntervalMs === 'number' && requestIntervalMs >= 0
      ? requestIntervalMs
      : DEFAULT_REQUEST_INTERVAL_MS);
  }

  private baseUrl(path: string): string {
    return `http://${this.host}${path}`;
  }

  /**
   * Reads a JSON body with a hard ceiling on how much is buffered.
   *
   * Streamed rather than `res.json()` so an oversized body is abandoned partway
   * instead of being fully materialised first. The request timeout does not help
   * here: it bounds a stalled socket, not a fast enormous one.
   */
  private async readJsonCapped(res: Response, url: string): Promise<unknown> {
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      throw new HubError(
        `Hub response for ${url} declares ${declared} bytes, over the ${MAX_RESPONSE_BYTES} limit`,
        HubErrorCode.ResponseTooLarge,
      );
    }

    const stream = res.body;
    if (!stream) {
      return undefined;
    }

    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel();
          throw new HubError(
            `Hub response for ${url} exceeded ${MAX_RESPONSE_BYTES} bytes`,
            HubErrorCode.ResponseTooLarge,
          );
        }
        chunks.push(value);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Already released by cancel().
      }
    }

    const text = Buffer.concat(chunks).toString('utf8');
    if (text.trim().length === 0) {
      return undefined;
    }
    try {
      return JSON.parse(text);
    } catch (err) {
      // Distinct from Unreachable: the hub answered, it just answered badly.
      throw new HubError(
        `Hub returned malformed JSON for ${url}`,
        HubErrorCode.MalformedBody,
        undefined,
        undefined,
        { cause: err },
      );
    }
  }

  private extractUserData(body: unknown): HubUserData | undefined {
    if (body && typeof body === 'object' && 'userData' in body) {
      const userData = (body as { userData?: HubUserData }).userData;
      if (userData && typeof userData.hubName === 'string') {
        return userData;
      }
    }
    return undefined;
  }

  private hubErrorForStatus(
    status: number,
    url: string,
    userData?: HubUserData,
  ): HubError {
    switch (status) {
    case 400:
      return new HubError(`Bad request for ${url}`, HubErrorCode.BadRequest, status, userData);
    case 404:
      return new HubError(`Not found: ${url}`, HubErrorCode.NotFound, status, userData);
    case 423:
      return new HubError(
        `Hub is busy or in maintenance (${url})`,
        HubErrorCode.Maintenance,
        status,
        userData,
      );
    default:
      return new HubError(`HTTP ${status} for ${url}`, HubErrorCode.HttpError, status, userData);
    }
  }

  async requestJson<T>(
    url: string,
    init?: RequestInit,
    options?: { retriesOnMaintenance?: boolean; priority?: RequestPriority },
  ): Promise<HubResponse<T>> {
    return this.scheduler.schedule(() => this.executeJson<T>(url, init, options), options?.priority);
  }

  private async executeJson<T>(
    url: string, init?: RequestInit, options?: { retriesOnMaintenance?: boolean },
  ): Promise<HubResponse<T>> {
    const retries = options?.retriesOnMaintenance !== false
      ? Math.max(MAINTENANCE_RETRY_ATTEMPTS, NETWORK_RETRY_ATTEMPTS)
      : 1;

    let lastError: HubError | undefined;

    for (let attempt = 0; attempt < retries; ++attempt) {
      if (this.closed) {
        throw new HubError('Hub client closed', HubErrorCode.Unreachable);
      }
      const controller = new AbortController();
      this.active = controller;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Start the timeout when the request actually begins, not while queued.
        timer = setTimeout(() => {
          controller.abort();
        }, REQUEST_TIMEOUT_MS);
        // Never reuse a connection. The hub keeps the previous request's id
        // on a kept-alive socket, so /api/scenes after /api/shades/26835 is
        // answered as /api/scenes/26835 — a 404. Reused sockets also stalled
        // about 4s per request; fresh ones answer in under 100ms.
        const headers = new Headers(init?.headers);
        headers.set('connection', 'close');
        this.log.debug('Hub %s %s (attempt %d, %d waiting)', init?.method ?? 'GET',
          new URL(url).pathname, attempt + 1, this.scheduler.waiting);
        const response = await fetch(url, { ...init, headers, signal: controller.signal });

        // The body is read inside the serialised section on purpose. fetch()
        // settles as soon as headers arrive, so returning here would stream
        // the body concurrently with the next request's fetch — which is the
        // overlap that makes the hub time out and truncate its JSON.
        const contentType = response.headers.get('content-type') ?? '';
        let body: unknown;
        if (contentType.includes('application/json')) {
          try {
            body = await this.readJsonCapped(response, url);
          } catch (err) {
            // A failed request's status says more than its body. The hub's
            // error bodies are not always valid JSON, and reporting "malformed
            // JSON" there hid a 404.
            if (response.ok || !(err instanceof HubError) || err.code !== HubErrorCode.MalformedBody) {
              throw err;
            }
          }
        }

        const userData = this.extractUserData(body);

        if (response.status === 423) {
          const err = this.hubErrorForStatus(423, url, userData);
          if (userData?.rfStatus === 1) {
            this.log.warn('Hub RF network is busy (discovering or joining)');
          }
          lastError = err;
          if (attempt < retries - 1) {
            this.log.debug(
              'Hub busy (HTTP 423), retrying in %dms (attempt %d/%d)',
              MAINTENANCE_RETRY_DELAY_MS,
              attempt + 1,
              retries,
            );
            await this.scheduler.delay(MAINTENANCE_RETRY_DELAY_MS);
            continue;
          }
          throw err;
        }

        if (!response.ok) {
          throw this.hubErrorForStatus(response.status, url, userData);
        }

        return {
          ok: true,
          status: response.status,
          data: body as T,
          userData,
        };
      } catch (err) {
        if (err instanceof HubError) {
          if (err.code === HubErrorCode.Maintenance && attempt < retries - 1) {
            lastError = err;
            await this.scheduler.delay(MAINTENANCE_RETRY_DELAY_MS);
            continue;
          }
          throw err;
        }
        if (this.closed) {
          throw new HubError('Hub client closed', HubErrorCode.Unreachable);
        }
        if (controller.signal.aborted) {
          throw new HubError(
            `Timed out after ${REQUEST_TIMEOUT_MS}ms waiting for PowerView hub at ${this.host} (${url})`,
            HubErrorCode.Timeout,
            undefined,
            undefined,
            { cause: err },
          );
        }
        const detail = err instanceof Error ? err.message : String(err);
        const unreachable = new HubError(
          `Failed to reach PowerView hub at ${this.host} (${url}): ${detail}`,
          HubErrorCode.Unreachable,
          undefined,
          undefined,
          { cause: err },
        );
        if (attempt < Math.min(retries, NETWORK_RETRY_ATTEMPTS) - 1) {
          lastError = unreachable;
          this.log.debug(
            'Hub connection dropped (%s), retrying in %dms (attempt %d/%d)',
            detail, NETWORK_RETRY_DELAY_MS, attempt + 1, NETWORK_RETRY_ATTEMPTS,
          );
          await this.scheduler.delay(NETWORK_RETRY_DELAY_MS);
          continue;
        }
        throw unreachable;
      } finally {
        this.active = undefined;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    }

    throw lastError ?? new HubError(`Request failed for ${url}`, HubErrorCode.HttpError);
  }

  private async fetchJson<T>(
    url: string,
    init?: RequestInit,
    priority?: RequestPriority,
  ): Promise<T> {
    const response = await this.requestJson<T>(url, init, { priority });
    if (!response.data) {
      throw new HubError(`Empty response body for ${url}`, HubErrorCode.EmptyBody);
    }
    return response.data;
  }

  /** Returns true if the endpoint exists (HTTP 200), false if 404. */
  async probeEndpoint(path: string): Promise<boolean> {
    try {
      await this.requestJson(this.baseUrl(path), undefined, { retriesOnMaintenance: false });
      return true;
    } catch (err) {
      if (err instanceof HubError && err.code === HubErrorCode.NotFound) {
        return false;
      }
      throw err;
    }
  }

  private queueRequest(queued: QueuedRequest): void {
    const ready = Date.now() + INITIAL_REQUEST_DELAY_MS;
    this.mergeable.add(queued);
    void this.scheduler.schedule(async () => {
      const wait = ready - Date.now();
      if (wait > 0) {
        await this.scheduler.delay(wait);
      }
      this.mergeable.delete(queued);
      await this.processQueue(queued);
    }, queued.data ? RequestPriority.Write : RequestPriority.Read).catch(error => {
      this.mergeable.delete(queued);
      for (const callback of queued.callbacks) {
        callback(error);
      }
    });
  }

  private async processQueue(queued: QueuedRequest): Promise<void> {
    try {
      const url = new URL(this.baseUrl(`/api/shades/${queued.shadeId}`));
      if (queued.qs) {
        for (const [key, value] of Object.entries(queued.qs)) {
          url.searchParams.set(key, value);
        }
      }

      let init: RequestInit | undefined;
      if (queued.data) {
        init = {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ shade: queued.data }),
        };
        this.log.debug('Put for %s %s', this.shadeLabel(queued.shadeId), JSON.stringify(queued.data));
      }

      const { data } = await this.executeJson<{ shade: PowerViewShade }>(url.toString(), init);
      const shade = checkedShade(data?.shade);
      for (const callback of queued.callbacks) {
        callback(null, shade);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(formatError(err));
      logError(this.log, `Error on shade request for shade ${this.shadeLabel(queued.shadeId)}:`, error);
      for (const callback of queued.callbacks) {
        callback(error);
      }
    }
  }

  async getUserData(): Promise<HubUserData> {
    const json = await this.fetchJson<{ userData?: HubUserData }>(this.baseUrl('/api/userdata'));
    if (!json.userData) {
      throw new HubError('Hub returned no userData from /api/userdata', HubErrorCode.EmptyBody);
    }
    return json.userData;
  }

  /**
   * Sets the hub's status light and returns what the hub stored.
   *
   * The vendor docs only list GET for /api/userdata. A Gen 2 hub on build 1056
   * merges a PUT into its settings, so sending only `color` leaves the name,
   * time zone and network settings alone, and keeps it across a power cut.
   */
  async setHubColor(color: HubColor): Promise<HubColor | undefined> {
    const json = await this.fetchJson<{ userData?: HubUserData }>(
      this.baseUrl('/api/userdata'),
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userData: { color } }),
      },
      RequestPriority.Write,
    );
    return json.userData?.color;
  }

  async getFirmwareVersion(): Promise<HubFirmware> {
    const json = await this.fetchJson<{ firmware?: HubFirmware }>(this.baseUrl('/api/fwversion'));
    if (!json.firmware) {
      throw new HubError('Hub returned no firmware from /api/fwversion', HubErrorCode.EmptyBody);
    }
    return json.firmware;
  }

  /** Scenes stored on the hub. `sceneData` is empty when none are defined. */
  async getScenes(): Promise<{ sceneIds: number[]; sceneData: PowerViewScene[] }> {
    const json = await this.fetchJson<{
      sceneIds?: number[];
      sceneData?: PowerViewScene[];
    }>(this.baseUrl('/api/scenes'));
    if (json.sceneData !== undefined && (!Array.isArray(json.sceneData)
      || json.sceneData.some(scene => !Number.isSafeInteger(scene?.id) || (scene.name !== undefined && typeof scene.name !== 'string')))) {
      throw new HubError('Invalid scene list', HubErrorCode.MalformedBody);
    }
    return {
      sceneIds: json.sceneIds ?? [],
      sceneData: json.sceneData ?? [],
    };
  }

  async getSceneCollections(): Promise<{
    sceneCollectionIds: number[];
    sceneCollectionData: unknown[];
  }> {
    const json = await this.fetchJson<{
      sceneCollectionIds?: number[];
      sceneCollectionData?: unknown[];
    }>(this.baseUrl('/api/scenecollections'));
    return {
      sceneCollectionIds: json.sceneCollectionIds ?? [],
      sceneCollectionData: json.sceneCollectionData ?? [],
    };
  }

  async getShades(): Promise<PowerViewShade[]> {
    const json = await this.fetchJson<{ shadeData?: PowerViewShade[] }>(this.baseUrl('/api/shades'));
    if (!Array.isArray(json.shadeData)) {
      throw new HubError('Hub returned no shadeData from /api/shades', HubErrorCode.EmptyBody);
    }
    if (json.shadeData.some(item => !item)) {
      throw new HubError('Invalid shade entry', HubErrorCode.MalformedBody);
    }
    return json.shadeData.map(checkedShade);
  }

  async getShade(
    shadeId: number,
    options?: { refresh?: boolean; updateBatteryLevel?: boolean },
  ): Promise<PowerViewShade> {
    const refresh = options?.refresh === true;
    const updateBatteryLevel = options?.updateBatteryLevel === true;

    if (refresh && updateBatteryLevel) {
      throw new HubError(
        'Cannot combine refresh and updateBatteryLevel in one hub request',
        HubErrorCode.BadRequest,
      );
    }

    if (refresh) {
      return this.getShadeQueued(shadeId, { refresh: 'true' });
    }

    if (updateBatteryLevel) {
      return this.getShadeQueued(shadeId, { updateBatteryLevel: 'true' });
    }

    const json = await this.fetchJson<{ shade?: PowerViewShade }>(
      this.baseUrl(`/api/shades/${shadeId}`),
    );
    if (!json.shade) {
      throw new HubError(`Hub returned no shade data for shade ${shadeId}`, HubErrorCode.EmptyBody);
    }
    return checkedShade(json.shade);
  }

  /**
   * Asks a shade over radio how well it hears its neighbours.
   *
   * In neither vendor doc. A Gen 2 hub on build 1056 answers in about 6s with
   * `{"shade_id":1342,"survey":[{"neighbor_id":0,"rssi":-64}]}`, and with `{}`
   * when the shade does not answer. A Gen 1 hub on build 827 ignores the
   * parameter and returns the cached shade, which has no `survey`, so it reads
   * as no answer. The shade does not move.
   */
  async surveyShade(shadeId: number): Promise<ShadeNeighbor[]> {
    const json = await this.fetchJson<{ survey?: unknown }>(
      this.baseUrl(`/api/shades/${shadeId}?survey=true`),
    );
    if (!Array.isArray(json.survey)) {
      return [];
    }
    return json.survey
      .filter((n): n is { neighbor_id?: unknown; rssi: number } =>
        typeof n === 'object' && n !== null && typeof (n as { rssi?: unknown }).rssi === 'number')
      .map((n) => ({ neighborId: Number(n.neighbor_id), rssi: n.rssi }));
  }

  private getShadeQueued(
    shadeId: number,
    qs: Record<string, string>,
  ): Promise<PowerViewShade> {
    return new Promise((resolve, reject) => {
      for (const queued of this.mergeable) {
        if (queued.shadeId === shadeId && queued.qs) {
          const sameQs = Object.keys(qs).every((k) => queued.qs?.[k] === qs[k]);
          if (sameQs) {
            queued.callbacks.push(settleShade(resolve, reject));
            return;
          }
        }
      }

      this.queueRequest({
        shadeId,
        qs,
        callbacks: [settleShade(resolve, reject)],
      });
    });
  }

  async putShade(
    shadeId: number,
    position: HubPosition,
    value: number,
    userValue: number,
  ): Promise<PowerViewShade> {
    return new Promise((resolve, reject) => {
      for (const queued of [...this.mergeable].reverse()) {
        if (queued.shadeId === shadeId && queued.data?.motion) {
          break;
        }
        if (queued.shadeId === shadeId && queued.data?.positions) {
          const positions = parsePositionMap(queued.data.positions);

          positions[position] = value;

          if (position === HubPosition.VANES && userValue) {
            delete positions[HubPosition.BOTTOM];
          } else if (position === HubPosition.VANES && positions[HubPosition.BOTTOM] != null) {
            delete positions[HubPosition.VANES];
          } else if (position === HubPosition.BOTTOM && userValue) {
            delete positions[HubPosition.VANES];
          } else if (position === HubPosition.BOTTOM && positions[HubPosition.VANES] != null) {
            delete positions[HubPosition.BOTTOM];
          }

          queued.data.positions = serializePositionMap(positions as Record<number, number>);

          queued.callbacks.push(settleShade(resolve, reject));
          return;
        }
      }

      this.queueRequest({
        shadeId,
        data: {
          positions: serializePositionMap({ [position]: value }),
        },
        callbacks: [settleShade(resolve, reject)],
      });
    });
  }

  /**
   * Activates a scene and returns the shades it moved.
   *
   * This is one call the hub expands itself, which is how a group moves
   * together — issuing a write per shade cannot match it, because each is a
   * separate RF command.
   */
  async activateScene(sceneId: number): Promise<number[] | undefined> {
    const url = new URL(this.baseUrl('/api/scenes'));
    url.searchParams.set('sceneId', String(sceneId));
    this.mergeable.clear();
    const json = await this.fetchJson<{ scene?: { shadeIds?: number[] } }>(
      url.toString(),
      undefined,
      RequestPriority.Write,
    );
    // The hub nests the moved shades under `scene`. Undefined, not empty, when
    // they are missing: defaulting to [] logged "activated (0 shade(s))" while
    // five shades were moving.
    const shadeIds = json.scene?.shadeIds;
    return Array.isArray(shadeIds) ? shadeIds : undefined;
  }

  /**
   * The shades a scene moves, and where it moves them to.
   *
   * Activation is expanded by the hub, so nothing in the response says which
   * shades moved. The membership does, and it carries each target position — so
   * HomeKit can be brought up to date without an RF read per shade.
   */
  async getSceneMembers(sceneId: number): Promise<PowerViewSceneMember[]> {
    const url = new URL(this.baseUrl('/api/scenemembers'));
    url.searchParams.set('sceneId', String(sceneId));
    const json = await this.fetchJson<{ sceneMemberData?: PowerViewSceneMember[] }>(
      url.toString(),
    );
    const members = json.sceneMemberData ?? [];
    if (!Array.isArray(members) || members.some(member => !Number.isSafeInteger(member?.shadeId)
      || (member.sceneId !== undefined && member.sceneId !== sceneId))) {
      throw new HubError('Invalid scene members', HubErrorCode.MalformedBody);
    }
    for (const member of members) {
      checkPositions(member.positions);
    }
    return members;
  }

  /**
   * Halts a shade mid-travel.
   *
   * Only Gen 2 hubs act on it: build 1056 halted shades on both shade firmware
   * versions tested, while build 827 answers 200 and lets the move finish. The
   * reply echoes the move's target either way, so it says nothing about where
   * the shade stopped.
   */
  async stopShade(shadeId: number): Promise<PowerViewShade> {
    return this.motionRequest(shadeId, 'stop');
  }

  /**
   * Stops every shade in a hub group with one command, as the vendor API's
   * group PUT allows for any motion. Returns the shades the hub addressed.
   */
  async stopGroup(groupId: number): Promise<number[] | undefined> {
    const url = new URL(this.baseUrl('/api/shades'));
    url.searchParams.set('groupId', String(groupId));
    this.mergeable.clear();
    const json = await this.fetchJson<{ shadeIds?: number[] }>(
      url.toString(),
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shade: { motion: 'stop' } }),
      },
      RequestPriority.Write,
    );
    return Array.isArray(json.shadeIds) ? json.shadeIds : undefined;
  }

  async jogShade(shadeId: number): Promise<PowerViewShade> {
    return this.motionRequest(shadeId, 'jog');
  }

  /** Runs the shade through its full travel to relearn its limits, as the PowerView app does. */
  async calibrateShade(shadeId: number): Promise<PowerViewShade> {
    return this.motionRequest(shadeId, 'calibrate');
  }

  private async motionRequest(shadeId: number, motion: string): Promise<PowerViewShade> {
    return new Promise((resolve, reject) => {
      for (const queued of [...this.mergeable].reverse()) {
        if (queued.shadeId !== shadeId || !queued.data) {
          continue;
        }
        if (queued.data.motion !== motion) {
          break;
        }
        queued.callbacks.push(settleShade(resolve, reject));
        return;
      }

      this.queueRequest({
        shadeId,
        data: { motion },
        callbacks: [settleShade(resolve, reject)],
      });
    });
  }
}
