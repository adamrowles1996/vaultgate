import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type CallerTokenMode, DAY_MS, fileCallerTokens } from '../auth/relay-caller-tokens.ts';
import {
  PEER,
  RELAY_HOST,
  RELAY_ID,
  relayGet,
  relayHarness,
  type RelayHarness,
  relayStatus,
} from '../test-support/relay-fixtures.ts';

const HEADER = 'x-vaultgate-caller-token';
const OTHER = { ...PEER, node: 'other.example.ts.net', nodeId: 'n-other-node' };
const LISTED = ['n-test-node'];
const ROUTES = [
  '/status',
  '/list/object/items?search=database',
  `/object/item/${RELAY_ID.database}`,
  `/object/username/${RELAY_ID.database}`,
  `/object/password/${RELAY_ID.database}`,
];
const issueMcpToken = (): { clientId: string; tokenId: string; token: object } => ({
  clientId: 'client',
  tokenId: 'prefix',
  token: {},
});

function post(
  target: RelayHarness,
  path: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return Promise.resolve(
    target.app.request(path, { method: 'POST', headers: { host: RELAY_HOST, ...headers } }),
  );
}

async function postStatus(
  target: RelayHarness,
  path: string,
  headers: Record<string, string> = {},
): Promise<number> {
  const response = await post(target, path, headers);
  return response.status;
}

function reasons(target: RelayHarness, action: string): readonly unknown[] {
  return target.audit.events
    .filter((event) => event.action === action)
    .map((event) => (event.details as { reason?: string }).reason);
}

describe('relay nodes that must present a caller token', () => {
  let directory: string;
  let storePath: string;
  let markerPath: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'relay-caller-required-'));
    storePath = join(directory, 'caller-tokens.json');
    markerPath = join(directory, 'caller-tokens.created');
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  function harness(
    mode: CallerTokenMode,
    required: readonly string[] | undefined,
    peer: typeof PEER = PEER,
  ): RelayHarness {
    return relayHarness({
      callerTokens: fileCallerTokens(
        mode,
        { store: storePath, marker: markerPath },
        {
          ttlMs: 30 * DAY_MS,
          ...(required !== undefined && { required: new Set(required) }),
        },
      ),
      whoIs: () => Promise.resolve(peer),
      issueMcpToken,
    });
  }

  /**
  Mints for `peer` before it is listed, as an operator does.
  */
  async function mint(peer: typeof PEER = PEER): Promise<string> {
    const response = await post(harness('log-only', undefined, peer), '/caller-token');
    const body = (await response.json()) as { data: { token: string } };
    return body.data.token;
  }

  it.each(['off', 'log-only', 'enforce'] as const)(
    'RELAY-33 an empty list changes no answer and no audit event in mode %s',
    async (mode) => {
      const seen = [];
      for (const required of [undefined, []]) {
        rmSync(storePath, { force: true });
        rmSync(markerPath, { force: true });
        const target = harness(mode, required);
        const statuses = [await relayStatus(target, '/status')];
        const minted = await postStatus(target, '/caller-token');
        statuses.push(minted, await postStatus(target, '/caller-token'));
        for (const headers of [{}, { [HEADER]: 'vg_rc_wrong' }]) {
          statuses.push(await relayStatus(target, '/status', headers));
        }
        const events = target.audit.events.map(({ action, outcome, details }) => ({
          action,
          outcome,
          details,
        }));
        seen.push({ statuses, events });
      }
      expect(seen[1]).toStrictEqual(seen[0]);
    },
  );

  describe.each(['log-only', 'enforce'] as const)('in mode %s', (mode) => {
    it('RELAY-33 serves a listed node that presents its token on every route', async () => {
      const token = await mint();
      const target = harness(mode, LISTED);
      for (const path of ROUTES) {
        expect(await relayStatus(target, path, { [HEADER]: token })).toBe(200);
      }
      expect(await postStatus(target, '/mcp/token', { [HEADER]: token })).toBe(200);
      expect(reasons(target, 'relay.denied')).toStrictEqual([]);
      expect(JSON.stringify(target.audit.events) + target.logged()).not.toContain(token);
    });

    it('RELAY-33 refuses a listed node without its token before the vault is touched', async () => {
      const token = await mint();
      const target = harness(mode, LISTED);
      const reads = [vi.spyOn(target.vault, 'status'), vi.spyOn(target.vault, 'getSecret')];
      for (const path of ROUTES) {
        expect(await relayStatus(target, path)).toBe(403);
        expect(await relayStatus(target, path, { [HEADER]: `${token}x` })).toBe(403);
      }
      expect(await postStatus(target, '/mcp/token')).toBe(403);
      for (const read of reads) {
        expect(read).not.toHaveBeenCalled();
      }
      expect(new Set(reasons(target, 'relay.denied'))).toStrictEqual(
        new Set(['caller_token_missing', 'caller_token_invalid']),
      );
      expect(reasons(target, 'relay.caller_token_would_deny')).toStrictEqual([]);
      expect(JSON.stringify(target.audit.events) + target.logged()).not.toContain(token);
    });

    it('RELAY-33 refuses a listed node with no token on record, or an unreadable store', async () => {
      const target = harness(mode, LISTED);
      expect(await relayStatus(target, '/status')).toBe(403);
      expect(await relayStatus(target, '/status', { [HEADER]: 'vg_rc_any' })).toBe(403);
      writeFileSync(storePath, '{corrupt');
      expect(await relayStatus(target, '/status')).toBe(403);
      expect(reasons(target, 'relay.denied')).toStrictEqual([
        'caller_token_required',
        'caller_token_required',
        'caller_token_store_unavailable',
      ]);
      expect(reasons(target, 'relay.caller_token_unbound')).toStrictEqual([]);
    });

    it('RELAY-33 refuses a listed node when the store is lost, or lost with its marker', async () => {
      const token = await mint();
      const running = harness(mode, LISTED);
      rmSync(storePath);
      const restarted = harness(mode, LISTED);
      rmSync(markerPath);
      const emptied = harness(mode, LISTED);
      for (const [target, reason] of [
        [running, 'caller_token_store_unavailable'],
        [restarted, 'caller_token_store_unavailable'],
        [emptied, 'caller_token_required'],
      ] as const) {
        expect(await relayStatus(target, '/status')).toBe(403);
        expect(await relayStatus(target, '/status', { [HEADER]: token })).toBe(403);
        expect(reasons(target, 'relay.denied')).toStrictEqual([reason, reason]);
      }
    });

    it('RELAY-33 mints nothing for a listed node, with or without a token on record', async () => {
      const unbound = harness(mode, LISTED);
      expect(await postStatus(unbound, '/caller-token')).toBe(403);
      const token = await mint();
      const before = readFileSync(storePath, 'utf8');
      const bound = harness(mode, LISTED);
      expect(await postStatus(bound, '/caller-token')).toBe(403);
      expect(await postStatus(bound, '/caller-token', { [HEADER]: token })).toBe(403);
      expect(readFileSync(storePath, 'utf8')).toBe(before);
      expect([
        ...reasons(unbound, 'relay.denied'),
        ...reasons(bound, 'relay.denied'),
      ]).toStrictEqual([
        'caller_token_mint_closed',
        'caller_token_mint_closed',
        'caller_token_mint_closed',
      ]);
    });

    it('RELAY-33 never lapses or prunes a listed node’s token, while others still lapse', async () => {
      const token = await mint();
      const target = harness(mode, LISTED);
      target.advance(3650 * DAY_MS);
      const neighbour = harness(mode, LISTED, OTHER);
      neighbour.advance(3650 * DAY_MS);
      expect(await postStatus(neighbour, '/caller-token')).toBe(200);
      expect(await relayStatus(target, '/status', { [HEADER]: token })).toBe(200);
      neighbour.advance(31 * DAY_MS);
      expect(await postStatus(neighbour, '/caller-token')).toBe(200);
      expect(await relayStatus(target, '/status', { [HEADER]: token })).toBe(200);
    });
  });

  it('RELAY-33 log-only still serves a node that is not listed, with no token or a wrong one', async () => {
    await mint(OTHER);
    const target = harness('log-only', LISTED, OTHER);
    expect(await relayStatus(target, '/status')).toBe(200);
    expect(await relayStatus(target, '/status', { [HEADER]: 'vg_rc_wrong' })).toBe(200);
    expect(reasons(target, 'relay.caller_token_would_deny')).toStrictEqual([
      'caller_token_missing',
      'caller_token_invalid',
    ]);
  });

  it.each(['log-only', 'enforce'] as const)(
    'RELAY-33 refuses a node without a StableID in mode %s only while the list names a node',
    async (mode) => {
      const anonymous = { ...PEER, nodeId: undefined };
      const target = harness(mode, LISTED, anonymous);
      const status = vi.spyOn(target.vault, 'status');
      expect(await relayStatus(target, '/status')).toBe(403);
      expect(await relayStatus(target, '/status', { [HEADER]: 'vg_rc_any' })).toBe(403);
      expect(await postStatus(target, '/caller-token')).toBe(403);
      expect(status).not.toHaveBeenCalled();
      expect(reasons(target, 'relay.denied')).toStrictEqual(
        Array.from({ length: 3 }, () => 'caller_token_node_unknown'),
      );
      expect(await relayStatus(harness(mode, [], anonymous), '/status')).toBe(200);
    },
  );

  it('RELAY-33 mode off ignores the list, so it is the full way back', async () => {
    const target = harness('off', LISTED);
    const response = await relayGet(target, '/status');
    expect(response.status).toBe(200);
    expect(await postStatus(target, '/caller-token')).toBe(404);
  });
});
