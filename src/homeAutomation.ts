import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';

import type { Logging } from 'homebridge';

import { logError } from './errors.js';
import { HubPosition, type HubHomeAutomation, type PowerViewHub } from './powerviewHub.js';

/**
 * One shade-motion event the hub pushes to the webhook. Positions are 0-100
 * percentages (not the 0-65535 the REST API uses).
 */
export interface WebhookMotionEvent {
  /** "primary" (bottom rail) or "secondary" (top rail). */
  service: string;
  shadeId: number;
  /**
   * targetLevelChanged | beginsMoving | levelChanged | startsOpening |
   * startsClosing | stops | hasOpened | hasClosed.
   */
  type: string;
  targetPosition?: number;
  initialPosition?: number;
  currentPosition?: number;
  stoppedPosition?: number;
  durationMs?: number;
  remainingDurationMs?: number;
}

export type WebhookPayload =
  | { kind: 'events'; events: WebhookMotionEvent[] }
  | { kind: 'config'; configNum: number }
  | { kind: 'unknown' };

/** The window the bottom rail ("primary") / top rail ("secondary") map to. */
export function positionForService(service: string): HubPosition | undefined {
  if (service === 'primary') {
    return HubPosition.BOTTOM;
  }
  if (service === 'secondary') {
    return HubPosition.TOP;
  }
  return undefined;
}

function isMotionEvent(value: unknown): value is WebhookMotionEvent {
  return typeof value === 'object'
    && value !== null
    && typeof (value as WebhookMotionEvent).shadeId === 'number'
    && typeof (value as WebhookMotionEvent).type === 'string'
    && typeof (value as WebhookMotionEvent).service === 'string';
}

/**
 * Parses a webhook POST body.
 *
 * The hub sends two shapes: a `configNum=<n>` form body on a config change, and
 * a base64-encoded JSON array of motion events on a shade move. Anything else
 * (an empty keep-alive, a shape a later firmware adds) is `unknown`.
 */
export function parseWebhookBody(raw: string): WebhookPayload {
  const body = raw.trim();
  if (body.length === 0) {
    return { kind: 'unknown' };
  }

  const configMatch = /^configNum=(\d+)/.exec(body);
  if (configMatch) {
    return { kind: 'config', configNum: Number(configMatch[1]) };
  }

  let decoded: string;
  try {
    decoded = Buffer.from(body, 'base64').toString('utf8');
  } catch {
    return { kind: 'unknown' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return { kind: 'unknown' };
  }

  if (!Array.isArray(parsed)) {
    return { kind: 'unknown' };
  }

  const events = parsed.filter(isMotionEvent);
  return events.length > 0 ? { kind: 'events', events } : { kind: 'unknown' };
}

/**
 * The LAN address this host uses to reach `hubHost`, which is the address the
 * hub must POST back to. A UDP "connect" picks the source IP of the route to the
 * hub without sending a packet — right even on a multi-homed host, where picking
 * the first non-internal interface is not.
 */
export function lanIpToward(hubHost: string, probePort = 80): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ip?: string) => {
      if (!settled) {
        settled = true;
        resolve(ip);
      }
    };
    // net.connect to a TCP port is used only to read the chosen local address;
    // the connection is destroyed before any data flows. Port 80 is what the hub
    // serves, so the route is the real one.
    let socket: Socket;
    try {
      socket = connect({ host: hubHost, port: probePort });
    } catch {
      done(undefined);
      return;
    }
    const timer = setTimeout(() => {
      socket.destroy();
      done(undefined);
    }, 2000);
    socket.on('connect', () => {
      const address = socket.localAddress;
      clearTimeout(timer);
      socket.destroy();
      done(address && !address.startsWith('::') ? address : undefined);
    });
    socket.on('error', () => {
      clearTimeout(timer);
      socket.destroy();
      done(undefined);
    });
  });
}

const MAX_BODY_BYTES = 64 * 1024;

export interface HomeAutomationFeedOptions {
  hub: PowerViewHub;
  hubHost: string;
  log: Logging;
  /** 0 picks an ephemeral port. */
  port: number;
  /** How often to re-check the hub still points at us (ms), to recover after a hub reboot. */
  rearmIntervalMs: number;
  onEvents: (events: WebhookMotionEvent[]) => void;
  /** Overrides LAN-address detection; defaults to {@link lanIpToward}. Tests inject this. */
  resolveIp?: () => Promise<string | undefined>;
}

/**
 * Hosts the HTTP listener the PowerView hub POSTs motion events to, and keeps
 * the hub pointed at it.
 *
 * Gen 2 hubs deliver real-time shade positions this way — including the true
 * position after a stop, and moves made outside HomeKit — without the RF poll a
 * `refresh=true` read costs. The hub delivers only on a real level change and
 * does not need a keep-alive, but `enabled` resets across a hub reboot, so a
 * periodic re-check re-enables it.
 */
export class HomeAutomationFeed {
  private server?: Server;
  private rearmTimer?: ReturnType<typeof setInterval>;
  private postBackUrl?: string;
  private lanIp?: string;
  private stopped = false;
  private warnedTakenOver = false;

  constructor(private readonly options: HomeAutomationFeedOptions) {}

  /** Returns the host:port the hub was told to post to, or undefined if it could not start. */
  async start(): Promise<string | undefined> {
    const ip = this.options.resolveIp
      ? await this.options.resolveIp()
      : await lanIpToward(this.options.hubHost);
    if (this.stopped) {
      return undefined;
    }
    if (!ip) {
      this.options.log.warn(
        'Could not determine this host’s LAN address toward the hub; '
        + 'the live position feed is disabled. Shades still work.',
      );
      return undefined;
    }
    this.lanIp = ip;

    const port = await this.listen();
    if (port === undefined || this.stopped) {
      await this.closeServer();
      return undefined;
    }
    this.postBackUrl = `${ip}:${port}`;

    let current: HubHomeAutomation | undefined;
    try {
      current = await this.options.hub.getHomeAutomation();
    } catch {
      // Could not read it; assume the slot is free rather than refuse to start.
    }
    if (this.stopped) {
      await this.closeServer();
      return undefined;
    }
    if (current && this.slotTakenByOther(current)) {
      this.options.log.warn(
        'Another PowerView integration already receives the hub’s push notifications (%s); '
        + 'not taking it over. Disable that consumer to use the live position feed here.',
        current.postBackUrl,
      );
      await this.closeServer();
      return undefined;
    }

    if (!(await this.enable())) {
      await this.closeServer();
      return undefined;
    }
    if (this.stopped) {
      // Shutdown landed while we were enabling: undo it so the hub does not keep
      // POSTing to the port we are about to close.
      try {
        await this.options.hub.setHomeAutomation({ enabled: false, postBackUrl: 'localhost:7041' });
      } catch {
        // Best effort; the hub clears a dead consumer on its own timeout anyway.
      }
      await this.closeServer();
      return undefined;
    }

    this.rearmTimer = setInterval(() => {
      void this.rearm();
    }, this.options.rearmIntervalMs);
    return this.postBackUrl;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.rearmTimer) {
      clearInterval(this.rearmTimer);
      this.rearmTimer = undefined;
    }
    try {
      // Only hand the hub back to its default if it is still pointing at us — a
      // consumer that took the slot over in the meantime must not be disabled.
      const current = await this.options.hub.getHomeAutomation();
      if (current.enabled && current.postBackUrl === this.postBackUrl) {
        await this.options.hub.setHomeAutomation({ enabled: false, postBackUrl: 'localhost:7041' });
      }
    } catch (err) {
      logError(this.options.log, 'Failed to disable the hub push feed on shutdown:', err);
    }
    await this.closeServer();
  }

  private listen(): Promise<number | undefined> {
    return new Promise((resolve) => {
      const server = createServer((req, res) => {
        this.handleRequest(req, res);
      });
      server.on('error', (err) => {
        logError(this.options.log, 'Push-feed listener failed:', err);
        resolve(undefined);
      });
      server.listen(this.options.port, () => {
        const address = server.address();
        if (address && typeof address === 'object') {
          this.server = server;
          resolve(address.port);
        } else {
          resolve(undefined);
        }
      });
    });
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        aborted = true;
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      // Always answer promptly; the hub expects a 2xx or it logs a failure.
      res.writeHead(200, { 'Content-Length': '2' });
      res.end('{}');
      if (aborted) {
        return;
      }
      try {
        const payload = parseWebhookBody(Buffer.concat(chunks).toString('utf8'));
        if (payload.kind === 'events') {
          this.options.onEvents(payload.events);
        }
      } catch (err) {
        logError(this.options.log, 'Failed to handle a push-feed event:', err);
      }
    });
    req.on('error', () => {
      // A dropped POST is nothing to act on; the next event supersedes it.
    });
  }

  /**
   * True when a *different* consumer owns the push slot. A disabled slot, the
   * factory `localhost` default, our own postBackUrl, and any URL on this host's
   * LAN address (our own subscription left behind by an unclean restart, likely
   * on a now-stale ephemeral port) are all treated as free for us to take.
   */
  private slotTakenByOther(current: HubHomeAutomation): boolean {
    const url = current.postBackUrl;
    if (!current.enabled || url === '' || url === this.postBackUrl) {
      return false;
    }
    if (url.startsWith('localhost') || url.startsWith('127.0.0.1')) {
      return false;
    }
    if (this.lanIp && url.split(':')[0] === this.lanIp) {
      return false;
    }
    return true;
  }

  /** Enables the feed on the hub. Returns whether the hub accepted it. */
  private async enable(): Promise<boolean> {
    if (!this.postBackUrl) {
      return false;
    }
    try {
      await this.options.hub.setHomeAutomation({ enabled: true, postBackUrl: this.postBackUrl });
      this.options.log.info('Live position feed enabled; hub will push to %s', this.postBackUrl);
      return true;
    } catch (err) {
      logError(this.options.log, 'Failed to enable the hub push feed:', err);
      return false;
    }
  }

  /** Re-enables the feed if a hub reboot cleared it, unless another consumer now owns it. */
  private async rearm(): Promise<void> {
    if (this.stopped || !this.postBackUrl) {
      return;
    }
    try {
      const current = await this.options.hub.getHomeAutomation();
      if (this.slotTakenByOther(current)) {
        if (!this.warnedTakenOver) {
          this.warnedTakenOver = true;
          this.options.log.warn(
            'The hub push feed was taken over by another consumer (%s); leaving it alone.',
            current.postBackUrl,
          );
        }
        return;
      }
      this.warnedTakenOver = false;
      if (!current.enabled || current.postBackUrl !== this.postBackUrl) {
        this.options.log.debug('Re-arming the hub push feed (hub reported enabled=%s)', current.enabled);
        await this.enable();
      }
    } catch (err) {
      logError(this.options.log, 'Push-feed re-arm check failed:', err);
    }
  }

  private closeServer(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
      this.server = undefined;
    });
  }
}
