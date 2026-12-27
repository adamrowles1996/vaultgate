import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, type Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { DAY_MS } from '../auth/relay-caller-tokens.ts';
import { ok } from '../result.ts';
import { captureLogger } from '../test-support/logging.ts';
import {
  LISTEN,
  PEER_ADDRESS,
  RecordingSink,
  RELAY_HOST,
  RELAY_ID,
  relayVault,
  SCOPED_COLLECTION,
} from '../test-support/relay-fixtures.ts';

import { createRelay } from './index.ts';

import type { RelayConfig } from '../config/relay.ts';
import type { LocalMessage, LocalRequestFunction } from '../net/local-http.ts';
import type { RequestOptions } from 'node:http';

const CONFIG: RelayConfig = {
  registrationMode: 'log-only',
  listen: LISTEN,
  tags: ['tag:sandbox'],
  collections: [SCOPED_COLLECTION],
  items: [],
  allItems: false,
  tailscaleSocket: '/nonexistent/vaultgate-test/tailscaled.sock',
  mcpClient: undefined,
  callerTokenRequiredNodes: { nodes: [], malformed: [] },
};

/**
A LocalAPI that names every caller a tagged sandbox node, recording what it was asked.
*/
function fakeLocalApi(asked: RequestOptions[], stableId?: string): LocalRequestFunction {
  return (options, callback): Writable => {
    asked.push(options);
    const outgoing = new PassThrough();
    outgoing.on('finish', () => {
      const body = Buffer.from(
        JSON.stringify({
          Node: {
            Name: 'sandbox-1.example.ts.net.',
            ...(stableId !== undefined && { StableID: stableId }),
            Tags: ['tag:sandbox'],
            Addresses: [`${PEER_ADDRESS}/32`],
            AllowedIPs: [`${PEER_ADDRESS}/32`],
          },
        }),
      );
      const message: LocalMessage = Object.assign(Readable.from([body]), { statusCode: 200 });
      callback(message);
    });
    return outgoing;
  };
}

function relay(
  request?: LocalRequestFunction,
  config: RelayConfig = CONFIG,
  now = 0,
  wasCallerTokenIssued?: () => boolean,
): ReturnType<typeof createRelay> {
  return createRelay({
    config,
    listen: LISTEN,
    vault: relayVault(),
    requestSync: () => Promise.resolve(ok(undefined)),
    audit: new RecordingSink(),
    logger: captureLogger().logger,
    now: () => now,
    peerAddress: () => PEER_ADDRESS,
    ...(request !== undefined && { request }),
    ...(wasCallerTokenIssued !== undefined && { wasCallerTokenIssued }),
  });
}

describe('createRelay', () => {
  it('RELAY-19 defaults to enforcement when a caller bypasses environment parsing', async () => {
    const { registrationMode: _mode, ...config } = CONFIG;
    const app = relay(fakeLocalApi([]), config);
    const response = await app.request('/status', { headers: { host: RELAY_HOST } });
    expect(response.status).toBe(403);
  });
  it('RELAY-3 asks the configured LocalAPI socket who the caller is', async () => {
    const asked: RequestOptions[] = [];
    const app = relay(fakeLocalApi(asked));
    const response = await app.request(`/object/username/${RELAY_ID.database}`, {
      headers: { host: RELAY_HOST },
    });
    expect(await response.json()).toStrictEqual({
      success: true,
      data: { object: 'string', data: 'report_reader' },
    });
    expect(asked[0]?.socketPath).toBe(CONFIG.tailscaleSocket);
    expect(asked[0]?.path).toBe(`/localapi/v0/whois?addr=${PEER_ADDRESS}`);
  });

  it('RELAY-32 leaves caller tokens off, and /caller-token unknown, unless configured', async () => {
    const off = await relay(fakeLocalApi([])).request('/caller-token', {
      method: 'POST',
      headers: { host: RELAY_HOST },
    });
    expect(off.status).toBe(404);
    const on = relay(fakeLocalApi([]), {
      ...CONFIG,
      callerTokenMode: 'enforce',
      callerTokenFiles: {
        store: '/nonexistent/vaultgate-test/caller-tokens.json',
        marker: '/nonexistent/vaultgate-test/caller-tokens.created',
      },
      callerTokenTtlDays: 1,
    });
    const minted = await on.request('/caller-token', {
      method: 'POST',
      headers: { host: RELAY_HOST },
    });
    // The fake daemon names no StableID, so the route exists but refuses to mint.
    expect(minted.status).toBe(403);
    const unbound = relay(fakeLocalApi([]), { ...CONFIG, callerTokenMode: 'log-only' });
    const status = await unbound.request('/status', { headers: { host: RELAY_HOST } });
    expect(status.status).toBe(200);
  });

  it('RELAY-33 asks the configured nodes, and only those, for their caller token', async () => {
    const config: RelayConfig = {
      ...CONFIG,
      callerTokenMode: 'log-only',
      callerTokenFiles: {
        store: '/nonexistent/vaultgate-test/caller-tokens.json',
        marker: '/nonexistent/vaultgate-test/caller-tokens.created',
      },
      callerTokenRequiredNodes: { nodes: ['nListed'], malformed: [] },
    };
    for (const [stableId, expected] of [
      ['nListed', 403],
      ['nOther', 200],
    ] as const) {
      const app = relay(fakeLocalApi([], stableId), config);
      const response = await app.request('/status', { headers: { host: RELAY_HOST } });
      expect(response.status).toBe(expected);
    }
  });

  it('RELAY-30 lapses a binding after the configured number of days', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-ttl-'));
    const config: RelayConfig = {
      ...CONFIG,
      callerTokenMode: 'enforce',
      callerTokenFiles: {
        store: join(directory, 'tokens.json'),
        marker: join(directory, 'tokens.created'),
      },
      callerTokenTtlDays: 2,
    };
    const headers = { host: RELAY_HOST };
    const minted = await relay(fakeLocalApi([], 'nAgent'), config).request('/caller-token', {
      method: 'POST',
      headers,
    });
    expect(minted.status).toBe(200);
    for (const [days, expected] of [
      [1, 403],
      [2, 200],
    ] as const) {
      const later = relay(fakeLocalApi([], 'nAgent'), config, days * DAY_MS);
      const response = await later.request('/status', { headers });
      expect(response.status).toBe(expected);
    }
    rmSync(directory, { recursive: true });
  });

  it('RELAY-31 refuses a node when a token is on record as issued but the store is gone', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-restored-'));
    const config: RelayConfig = {
      ...CONFIG,
      callerTokenMode: 'enforce',
      callerTokenFiles: {
        store: join(directory, 'tokens.json'),
        marker: join(directory, 'tokens.created'),
      },
    };
    for (const [issued, expected] of [
      [false, 200],
      [true, 403],
    ] as const) {
      const target = relay(fakeLocalApi([], 'nAgent'), config, 0, () => issued);
      const response = await target.request('/status', { headers: { host: RELAY_HOST } });
      expect(response.status).toBe(expected);
    }
    rmSync(directory, { recursive: true });
  });

  it('RELAY-31 logs what it could not check at start-up, and starts', () => {
    const { logger, lines } = captureLogger();
    createRelay({
      config: {
        ...CONFIG,
        callerTokenMode: 'enforce',
        callerTokenFiles: { store: '/nonexistent/tokens.json', marker: '/nonexistent/created' },
      },
      listen: LISTEN,
      vault: relayVault(),
      requestSync: () => Promise.resolve(ok(undefined)),
      audit: new RecordingSink(),
      logger,
      now: () => 0,
      peerAddress: () => PEER_ADDRESS,
      wasCallerTokenIssued: () => {
        throw new Error('database disk image is malformed');
      },
    });
    expect(JSON.stringify(lines())).toContain('relay caller token store could not be checked');
  });

  it('RELAY-3 refuses every caller when the LocalAPI socket cannot be reached', async () => {
    const response = await relay().request('/status', { headers: { host: RELAY_HOST } });
    expect(response.status).toBe(403);
  });
});
