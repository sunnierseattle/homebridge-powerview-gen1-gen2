import { createServer, type Server } from 'node:http';
import { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLog } from './homebridge.harness.js';
import { HubPosition, type PowerViewHub } from './powerviewHub.js';
import {
  HomeAutomationFeed,
  lanIpToward,
  parseWebhookBody,
  positionForService,
  type WebhookMotionEvent,
} from './homeAutomation.js';

/** Base64 of a JSON array, the shape the hub POSTs. */
function encode(events: unknown[]): string {
  return Buffer.from(JSON.stringify(events)).toString('base64');
}

describe('parseWebhookBody', () => {
  it('decodes a base64 JSON array of motion events', () => {
    const body = encode([{ type: 'stops', shadeId: 26835, service: 'primary', stoppedPosition: 55 }]);
    const parsed = parseWebhookBody(body);
    expect(parsed).toEqual({
      kind: 'events',
      events: [{ type: 'stops', shadeId: 26835, service: 'primary', stoppedPosition: 55 }],
    });
  });

  it('reads a configNum form body', () => {
    expect(parseWebhookBody('configNum=7')).toEqual({ kind: 'config', configNum: 7 });
  });

  it('treats empty, non-base64 and non-array bodies as unknown', () => {
    expect(parseWebhookBody('')).toEqual({ kind: 'unknown' });
    expect(parseWebhookBody(encode({ not: 'an array' }))).toEqual({ kind: 'unknown' });
  });

  it('drops malformed entries but keeps valid ones', () => {
    const body = encode([
      { type: 'stops', shadeId: 1, service: 'primary' },
      { missing: 'fields' },
      { type: 'x', shadeId: 'nope', service: 'primary' },
    ]);
    const parsed = parseWebhookBody(body);
    expect(parsed.kind).toBe('events');
    expect(parsed.kind === 'events' && parsed.events).toHaveLength(1);
  });
});

describe('positionForService', () => {
  it('maps primary to the bottom rail and secondary to the top', () => {
    expect(positionForService('primary')).toBe(HubPosition.BOTTOM);
    expect(positionForService('secondary')).toBe(HubPosition.TOP);
    expect(positionForService('other')).toBeUndefined();
  });
});

describe('lanIpToward', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  it('returns the local address of the route to a reachable host', async () => {
    server = createServer();
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    expect(await lanIpToward('127.0.0.1', port)).toBe('127.0.0.1');
  });

  it('resolves undefined when the host is unreachable', async () => {
    // Port 1 on localhost refuses quickly.
    expect(await lanIpToward('127.0.0.1', 1)).toBeUndefined();
  });
});

describe('HomeAutomationFeed', () => {
  const feeds: HomeAutomationFeed[] = [];
  afterEach(async () => {
    await Promise.all(feeds.splice(0).map((f) => f.stop()));
  });

  function mockHub(
    initial = { enabled: false, timeoutSec: 60, configNum: 0, postBackUrl: 'localhost:7041', active: false },
    opts: { enableThrows?: boolean } = {},
  ) {
    const state = { ...initial };
    const setHomeAutomation = vi.fn(async (cfg: { enabled: boolean; postBackUrl: string }) => {
      if (opts.enableThrows && cfg.enabled) {
        throw new Error('hub rejected');
      }
      state.enabled = cfg.enabled;
      state.postBackUrl = cfg.postBackUrl;
      return { ...state };
    });
    const getHomeAutomation = vi.fn(async () => ({ ...state }));
    return { setHomeAutomation, getHomeAutomation } as unknown as PowerViewHub & {
      setHomeAutomation: typeof setHomeAutomation; getHomeAutomation: typeof getHomeAutomation;
    };
  }

  async function startFeed(hub: PowerViewHub, onEvents: (e: WebhookMotionEvent[]) => void) {
    const feed = new HomeAutomationFeed({
      hub, hubHost: '127.0.0.1', log: createLog(), port: 0, rearmIntervalMs: 60_000,
      onEvents, resolveIp: async () => '127.0.0.1',
    });
    feeds.push(feed);
    const url = await feed.start();
    return url;
  }

  async function post(url: string, body: string) {
    const [host, port] = url.split(':');
    await fetch(`http://${host}:${port}/`, { method: 'POST', body });
  }

  it('enables the feed on the hub and dispatches a posted motion event', async () => {
    const hub = mockHub();
    const events: WebhookMotionEvent[] = [];
    const url = await startFeed(hub, (e) => events.push(...e));
    expect(url).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(hub.setHomeAutomation).toHaveBeenCalledWith({ enabled: true, postBackUrl: url });

    await post(url!, encode([{ type: 'stops', shadeId: 26835, service: 'primary', stoppedPosition: 55 }]));
    // Give the listener a tick to receive and dispatch.
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual([{ type: 'stops', shadeId: 26835, service: 'primary', stoppedPosition: 55 }]);
  });

  it('does not dispatch a configNum body as events', async () => {
    const hub = mockHub();
    const events: WebhookMotionEvent[] = [];
    const url = await startFeed(hub, (e) => events.push(...e));
    await post(url!, 'configNum=3');
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual([]);
  });

  it('refuses to take over a slot owned by another live consumer', async () => {
    const hub = mockHub({ enabled: true, timeoutSec: 60, configNum: 1, postBackUrl: '192.168.9.9:5000', active: false });
    const url = await startFeed(hub, () => undefined);
    expect(url).toBeUndefined();
    expect(hub.setHomeAutomation).not.toHaveBeenCalled();
  });

  it('disables the feed on stop while it still owns the slot', async () => {
    const hub = mockHub();
    await startFeed(hub, () => undefined);
    await feeds[0].stop();
    expect(hub.setHomeAutomation).toHaveBeenLastCalledWith({ enabled: false, postBackUrl: 'localhost:7041' });
  });

  it('does not report started when the hub rejects enabling', async () => {
    const hub = mockHub(undefined, { enableThrows: true });
    const url = await startFeed(hub, () => undefined);
    expect(url).toBeUndefined();
  });

  it('takes over its own stale subscription from an unclean restart (same host, old port)', async () => {
    // The hub still points at this host on a now-dead ephemeral port.
    const hub = mockHub({ enabled: true, timeoutSec: 60, configNum: 2, postBackUrl: '127.0.0.1:59999', active: false });
    const url = await startFeed(hub, () => undefined);
    expect(url).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(hub.setHomeAutomation).toHaveBeenCalledWith({ enabled: true, postBackUrl: url });
  });

  it('does not disable a slot another consumer has taken over on stop', async () => {
    const hub = mockHub();
    await startFeed(hub, () => undefined);
    // Another consumer takes the slot.
    await hub.setHomeAutomation({ enabled: true, postBackUrl: '192.168.9.9:5000' });
    hub.setHomeAutomation.mockClear();
    await feeds[0].stop();
    expect(hub.setHomeAutomation).not.toHaveBeenCalled();
  });
});
