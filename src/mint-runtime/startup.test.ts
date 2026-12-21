import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { createActionsApp } from '../test-support/actions-app.ts';
import { CLIENT_ID, createHttpTarget } from '../test-support/actions-fixtures.ts';
import { captureLogger } from '../test-support/logging.ts';
import { callTool, listToolNames, MODERN_PROTOCOL_VERSION } from '../test-support/mcp-client.ts';
import {
  RecordingSink,
  RELAY_HOST,
  RELAY_ID,
  relayHarness,
} from '../test-support/relay-fixtures.ts';

import { startMint } from './startup.ts';

import type { MintSink } from '../mint/types.ts';

const CANARY = 'private-registry-canary';
const windmill = {
  id: 'variable',
  kind: 'windmill',
  target: 'mint-target',
  workspace: 'fixture',
  path: 'f/fixture/new-secret',
} satisfies MintSink;
const azure: MintSink = {
  id: 'setting',
  kind: 'azure',
  target: 'azure-fixture',
  resourcePath:
    '/subscriptions/45404d46-e2b6-4371-a4a6-ef5c8dbf2d32/resourceGroups/fixture/providers/Microsoft.Web/sites/fixture',
  setting: 'MINT_FIXTURE',
};

const failures = [
  'writes off',
  'unreadable registry',
  'invalid registry',
  'missing Windmill client',
  'missing actions',
  'missing HTTP connector',
  'missing target',
  'missing grant',
  'invalid target pin',
  'Azure sink',
  'journal open',
] as const;
type Failure = (typeof failures)[number];

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'mint-startup-'));
  const file = join(directory, `${CANARY}.json`);
  const app = createActionsApp();
  const captured = captureLogger();
  const audit = new RecordingSink();
  return {
    directory,
    file,
    app,
    captured,
    audit,
    options: {
      file,
      dataDir: directory,
      networkFs: false,
      enabled: true,
      registrationMode: (): unknown => 'enforce',
      writeOrganizations: [],
      vault: app.vault,
      actions: app.harness.engine,
      observability: { logger: captured.logger, audit },
    },
    [Symbol.dispose](): void {
      app.harness.database.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

async function configure(test: ReturnType<typeof fixture>, failure: Failure): Promise<void> {
  await createHttpTarget(test.app.harness, { name: 'unrelated-api' });
  if (failure === 'missing grant' || failure === 'invalid target pin') {
    const row = await createHttpTarget(test.app.harness, {
      name: windmill.target,
      policy: { allowed_methods: ['GET', 'POST'] },
      ...(failure === 'missing grant' && { grantTo: [] }),
    });
    if (failure === 'invalid target pin') {
      const repo = test.app.harness.engine.targets.repo;
      const find = repo.findByName.bind(repo);
      vi.spyOn(repo, 'findByName').mockImplementation((name) =>
        name === windmill.target
          ? { ...row, destination: { base_url: 'http://api.example.com' } }
          : find(name),
      );
    }
  } else if (failure === 'journal open') {
    mkdirSync(join(test.directory, 'mint-journal.sqlite'));
  }
  const sinks = [failure === 'Azure sink' ? azure : windmill];
  writeFileSync(
    test.file,
    JSON.stringify({
      ...(failure !== 'missing Windmill client' && { clientId: CLIENT_ID }),
      templates: [{ id: 'startup-test', callers: ['n-test-node'], sinks }],
    }),
    { mode: 0o600 },
  );
  if (failure === 'invalid registry') writeFileSync(test.file, `{"${CANARY}":`);
}

describe('RELAY-24 mint startup isolation', () => {
  it.each(['off', 'report-only', 'log-only', 'unset', 'unreadable'])(
    'keeps mint unavailable and other services usable when registration is %s',
    async (mode) => {
      using test = fixture();
      writeFileSync(test.file, JSON.stringify({ templates: [] }), { mode: 0o600 });
      await createHttpTarget(test.app.harness, { name: 'unrelated-api' });
      const runtime = startMint({
        ...test.options,
        registrationMode: () => {
          if (mode === 'unreadable') throw new Error(CANARY);
          return mode === 'unset' ? undefined : mode;
        },
      });
      expect(runtime.mint).toBe('unavailable');
      expect(existsSync(join(test.directory, 'mint-journal.sqlite'))).toBe(false);
      expect(test.audit.events).toStrictEqual([
        {
          category: 'relay',
          action: 'relay.mint_unavailable',
          outcome: 'failure',
          details: { reason: 'mint_registration_not_enforced' },
        },
      ]);
      expect(test.captured.lines()).toMatchObject([
        { level: 50, reason: 'mint_registration_not_enforced' },
      ]);
      expect(test.captured.lines()).toHaveLength(1);
      expect(
        JSON.stringify(test.audit.events) + JSON.stringify(test.captured.lines()),
      ).not.toContain(CANARY);
      const rpc = {
        token: test.app.issue(['vault:read', 'actions:http']),
        protocolVersion: MODERN_PROTOCOL_VERSION,
      } as const;
      expect(await listToolNames(test.app.app, rpc)).toContain('search_items');
      const targets = await callTool(test.app.app, 'actions_list_targets', {}, rpc);
      expect(targets.status).toBe(200);
      expect(targets.isError).toBe(false);
      expect(targets.text).toContain('unrelated-api');
      const relay = relayHarness({ mint: runtime.mint });
      const headers = { host: RELAY_HOST };
      const read = await relay.app.request(`/object/item/${RELAY_ID.database}`, { headers });
      expect(read.status).toBe(200);
      for (const path of ['/mint', '/mint/key', '/mint/status/template/request', '/mint/unknown']) {
        const response = await relay.app.request(path, { headers });
        expect(response.status).toBe(503);
        expect(await response.json()).toStrictEqual({ code: 'mint_unavailable' });
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
      expect(test.audit.events).toHaveLength(1);
      runtime.close();
    },
  );

  it.each(failures)('keeps MCP, actions and the relay usable after %s', async (failure) => {
    using test = fixture();
    await configure(test, failure);
    const runtime = startMint({
      ...test.options,
      enabled: failure !== 'writes off',
      file: failure === 'unreadable registry' ? join(test.directory, 'absent') : test.file,
      actions:
        failure === 'missing actions'
          ? undefined
          : failure === 'missing HTTP connector'
            ? { ...test.app.harness.engine, connectors: [] }
            : test.app.harness.engine,
    });
    expect(runtime.mint).toBe('unavailable');
    expect(test.audit.events).toStrictEqual([
      {
        category: 'relay',
        action: 'relay.mint_unavailable',
        outcome: 'failure',
        details: { reason: 'mint_initialization_failed' },
      },
    ]);
    expect(test.captured.lines()).toMatchObject([
      { level: 50, reason: 'mint_initialization_failed' },
    ]);
    expect(test.captured.lines()).toHaveLength(1);
    expect(JSON.stringify(test.audit.events) + JSON.stringify(test.captured.lines())).not.toContain(
      CANARY,
    );

    const token = test.app.issue(['vault:read', 'actions:http']);
    const rpc = { token, protocolVersion: MODERN_PROTOCOL_VERSION } as const;
    const names = await listToolNames(test.app.app, rpc);
    expect(names).toContain('search_items');
    expect(names).toContain('actions_list_targets');
    const targets = await callTool(test.app.app, 'actions_list_targets', {}, rpc);
    expect(targets.status).toBe(200);
    expect(targets.isError).toBe(false);
    expect(targets.text).toContain('unrelated-api');

    const relay = relayHarness({ mint: runtime.mint });
    const read = await relay.app.request(`/object/item/${RELAY_ID.database}`, {
      headers: { host: RELAY_HOST },
    });
    expect(read.status).toBe(200);
    for (const [method, path] of [
      ['GET', '/mint/key'],
      ['GET', '/mint/status/template/request'],
      ['POST', '/mint'],
      ['DELETE', '/mint/unknown'],
    ] as const) {
      const response = await relay.app.request(path, {
        method,
        headers: { host: RELAY_HOST },
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toStrictEqual({ code: 'mint_unavailable' });
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    expect(test.audit.events).toHaveLength(1);
    runtime.close();
  });

  it('leaves mint absent without a registry and enables mint only with enforce', async () => {
    using test = fixture();
    const registrationMode = vi.fn<() => unknown>();
    const absent = startMint({
      ...test.options,
      file: undefined,
      registrationMode,
    });
    expect(registrationMode).not.toHaveBeenCalled();
    expect(absent.mint).toBeUndefined();
    expect(existsSync(join(test.directory, 'mint-journal.sqlite'))).toBe(false);
    const relay = relayHarness({ mint: absent.mint });
    for (const path of ['/mint', '/mint/key']) {
      const response = await relay.app.request(path, { headers: { host: RELAY_HOST } });
      expect(response.status).toBe(404);
    }
    absent.close();
    writeFileSync(test.file, JSON.stringify({ templates: [] }), { mode: 0o600 });
    const enabled = startMint(test.options);
    expect(enabled.mint).not.toBe('unavailable');
    expect(enabled.mint).toBeDefined();
    enabled.close();
    expect(test.audit.events).toStrictEqual([]);
    expect(test.captured.lines()).toStrictEqual([]);
  });
});
