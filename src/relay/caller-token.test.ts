import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type CallerTokenMode,
  DAY_MS,
  fileCallerTokens,
  type RelayCallerTokens,
} from '../auth/relay-caller-tokens.ts';
import { captureLogger } from '../test-support/logging.ts';
import {
  PEER,
  RELAY_HOST,
  RELAY_ID,
  relayGet,
  relayHarness,
  type RelayHarness,
  type RelayHarnessOptions,
  relayStatus,
} from '../test-support/relay-fixtures.ts';

import { RATE_LIMIT_PER_MINUTE } from './admission.ts';
import { createCallerTokenGate } from './caller-token.ts';

import type { Context } from 'hono';

const HEADER = 'x-vaultgate-caller-token';
const PASSWORD_PATH = `/object/password/${RELAY_ID.database}`;
const ANONYMOUS = { whoIs: () => Promise.resolve({ ...PEER, nodeId: undefined }) };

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

async function mintedToken(target: RelayHarness): Promise<string> {
  const response = await post(target, '/caller-token');
  const body = (await response.json()) as { data: { token: string } };
  return body.data.token;
}

function actions(target: RelayHarness, action: string): readonly unknown[] {
  return target.audit.events.filter((event) => event.action === action);
}

describe('relay caller tokens', () => {
  let directory: string;
  let storePath: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'relay-caller-token-'));
    storePath = join(directory, 'caller-tokens.json');
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  function harness(mode: CallerTokenMode, options: RelayHarnessOptions = {}): RelayHarness {
    return relayHarness({
      callerTokens: fileCallerTokens(
        mode,
        { store: storePath, marker: join(directory, 'caller-tokens.created') },
        { ttlMs: 30 * DAY_MS },
      ),
      ...options,
    });
  }

  it('RELAY-32 off ignores the header, never reads the store and keeps /caller-token unknown', async () => {
    const store: RelayCallerTokens = {
      mode: 'off',
      required: new Set(),
      check: vi.fn(),
      mint: vi.fn(),
    };
    const target = relayHarness({ callerTokens: store });
    expect(await relayStatus(target, PASSWORD_PATH, { [HEADER]: 'vg_rc_wrong' })).toBe(200);
    const route = await post(target, '/caller-token');
    expect(route.status).toBe(404);
    expect(await route.json()).toStrictEqual({ success: false, message: 'Unknown route.' });
    expect(store.check).not.toHaveBeenCalled();
    expect(store.mint).not.toHaveBeenCalled();
  });

  it('RELAY-30 hands the first asker the token once, uncached, and audits only its hash prefix', async () => {
    const target = harness('log-only');
    const first = await post(target, '/caller-token');
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const body = (await first.json()) as { data: { token: string } };
    expect(body).toStrictEqual({
      success: true,
      data: { object: 'caller_token', token: body.data.token, nodeId: PEER.nodeId },
    });
    const second = await post(target, '/caller-token');
    expect(second.status).toBe(409);
    expect(await second.json()).toStrictEqual({
      success: false,
      message: 'Caller token already issued.',
    });
    const prefix = createHash('sha256').update(body.data.token).digest('hex').slice(0, 12);
    expect(actions(target, 'relay.caller_token')).toStrictEqual([
      expect.objectContaining({ outcome: 'ok', tokenPrefix: prefix }),
      expect.objectContaining({
        outcome: 'failure',
        details: { node: PEER.node, nodeId: PEER.nodeId, reason: 'already_minted' },
      }),
    ]);
    expect(JSON.stringify(target.audit.events)).not.toContain(body.data.token);
    expect(target.logged()).not.toContain(body.data.token);
  });

  it('RELAY-30 refuses a node without a StableID and a request with an Origin', async () => {
    const anonymous = harness('enforce', ANONYMOUS);
    expect(await postStatus(anonymous, '/caller-token')).toBe(403);
    expect(actions(anonymous, 'relay.caller_token')).toStrictEqual([
      expect.objectContaining({
        outcome: 'failure',
        details: { node: PEER.node, reason: 'no_node_id' },
      }),
    ]);
    const browser = harness('enforce');
    expect(await postStatus(browser, '/caller-token', { origin: 'https://evil.example' })).toBe(
      403,
    );
    expect(existsSync(storePath)).toBe(false);
  });

  it('RELAY-30 answers 503 when the store is busy, and the rate limit still applies to minting', async () => {
    const target = harness('enforce');
    mkdirSync(`${storePath}.lock`);
    const busy = await post(target, '/caller-token');
    expect(busy.status).toBe(503);
    expect(await busy.json()).toStrictEqual({
      success: false,
      message: 'Caller token store is unavailable.',
    });
    for (let request = 1; request < RATE_LIMIT_PER_MINUTE; request += 1) {
      await post(target, '/caller-token');
    }
    expect(await postStatus(target, '/caller-token')).toBe(429);
  });

  it('RELAY-30 leaves registration enforcement in force: an unregistered node cannot mint', async () => {
    const target = harness('enforce', {
      registrations: { mode: 'enforce', find: () => ({ problem: 'unregistered' }) },
    });
    expect(await postStatus(target, '/caller-token')).toBe(403);
    expect(existsSync(storePath)).toBe(false);
  });

  it('RELAY-31 refuses a bound node without its token, or with a wrong one, before the vault', async () => {
    const target = harness('enforce');
    const value = await mintedToken(target);
    const reveal = vi.spyOn(target.vault, 'getSecret');
    expect(await relayStatus(target, PASSWORD_PATH)).toBe(403);
    expect(await relayStatus(target, PASSWORD_PATH, { [HEADER]: `${value}x` })).toBe(403);
    expect(reveal).not.toHaveBeenCalled();
    expect(await relayStatus(target, PASSWORD_PATH, { [HEADER]: value })).toBe(200);
    expect(actions(target, 'relay.denied')).toStrictEqual([
      expect.objectContaining({ details: { reason: 'caller_token_missing', node: PEER.node } }),
      expect.objectContaining({ details: { reason: 'caller_token_invalid', node: PEER.node } }),
    ]);
  });

  it('RELAY-31 checks the token before the registration', async () => {
    await mintedToken(harness('enforce'));
    const target = harness('enforce', {
      registrations: { mode: 'enforce', find: () => ({ problem: 'unregistered' }) },
    });
    expect(await relayStatus(target, '/status')).toBe(403);
    expect(actions(target, 'relay.denied')).toStrictEqual([
      expect.objectContaining({ details: { reason: 'caller_token_missing', node: PEER.node } }),
    ]);
  });

  it('RELAY-31 issues no /mcp token to another local user of a bound node', async () => {
    const issue = vi.fn(() => ({ clientId: 'client', tokenId: 'prefix', token: {} }));
    const target = harness('enforce', { issueMcpToken: issue });
    const value = await mintedToken(target);
    expect(await postStatus(target, '/mcp/token')).toBe(403);
    expect(issue).not.toHaveBeenCalled();
    expect(await postStatus(target, '/mcp/token', { [HEADER]: value })).toBe(200);
    expect(issue).toHaveBeenCalledTimes(1);
  });

  it('RELAY-31 admits a node that never minted, auditing it once as unbound', async () => {
    const target = harness('enforce');
    expect(await relayStatus(target, '/status')).toBe(200);
    expect(await relayStatus(target, '/status')).toBe(200);
    expect(actions(target, 'relay.caller_token_unbound')).toStrictEqual([
      expect.objectContaining({ outcome: 'ok', details: { node: PEER.node } }),
    ]);
    expect(await relayStatus(harness('enforce', ANONYMOUS), '/status')).toBe(200);
  });

  it('RELAY-31 fails closed when the store cannot be read', async () => {
    writeFileSync(storePath, '{corrupt');
    const target = harness('enforce');
    const status = vi.spyOn(target.vault, 'status');
    expect(await relayStatus(target, '/status')).toBe(403);
    expect(status).not.toHaveBeenCalled();
    expect(actions(target, 'relay.denied')).toStrictEqual([
      expect.objectContaining({
        details: { reason: 'caller_token_store_unavailable', node: PEER.node },
      }),
    ]);
  });

  it('RELAY-32 log-only admits a bound node without its token and records what enforce would refuse', async () => {
    const target = harness('log-only');
    await mintedToken(target);
    expect(await relayStatus(target, PASSWORD_PATH)).toBe(200);
    expect(await relayStatus(target, PASSWORD_PATH, { [HEADER]: 'vg_rc_wrong' })).toBe(200);
    expect(actions(target, 'relay.caller_token_would_deny')).toStrictEqual([
      expect.objectContaining({
        outcome: 'denied',
        details: { reason: 'caller_token_missing', node: PEER.node },
      }),
      expect.objectContaining({ details: { reason: 'caller_token_invalid', node: PEER.node } }),
    ]);
    expect(actions(target, 'relay.denied')).toStrictEqual([]);
    expect(target.logged()).toContain('relay caller token alert');
  });

  it('RELAY-32 log-only admits and warns when the store cannot be read', async () => {
    writeFileSync(storePath, '{corrupt');
    const target = harness('log-only');
    const response = await relayGet(target, '/status');
    expect(response.status).toBe(200);
    expect(actions(target, 'relay.caller_token_would_deny')).toStrictEqual([
      expect.objectContaining({
        details: { reason: 'caller_token_store_unavailable', node: PEER.node },
      }),
    ]);
  });

  it('RELAY-31 remembers a bounded number of unbound nodes, starting afresh when full', () => {
    const audit = { record: vi.fn() };
    const gate = createCallerTokenGate({
      callerTokens: {
        mode: 'log-only',
        required: new Set(),
        check: () => 'unbound',
        mint: vi.fn(),
      },
      audit,
      logger: captureLogger().logger,
      now: () => 0,
    });
    const context = {
      req: { method: 'GET', path: '/status', header: (): undefined => undefined },
    } as unknown as Context;
    for (let index = 0; index <= 10_000; index += 1) {
      const peer = { ...PEER, nodeId: `n-${String(index)}` };
      expect(gate.problem(context, peer, '100.64.0.20')).toBeUndefined();
    }
    gate.problem(context, { ...PEER, nodeId: 'n-0' }, '100.64.0.20');
    expect(audit.record).toHaveBeenCalledTimes(10_002);
  });
});
