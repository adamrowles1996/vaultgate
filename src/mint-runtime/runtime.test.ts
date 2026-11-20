import {
  chmodSync,
  fstatSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { ok } from '../result.ts';
import {
  CLIENT_ID,
  createActionsHarness,
  createHttpTarget,
} from '../test-support/actions-fixtures.ts';
import { InMemoryVaultClient } from '../test-support/in-memory-vault-client.ts';

import { createAzureMintAdapter } from './azure.ts';
import { createRegisteredMint } from './index.ts';
import { createMintJournal } from './journal.ts';

import type { RegisteredMintOptions } from './index.ts';
import type { ActionsEngine, CallOutcome } from '../actions/engine.ts';
import type { MintSink } from '../mint/types.ts';
import type { ItemSummary } from '../vault/client.ts';
import type * as NodeFs from 'node:fs';

vi.mock('node:fs', async (load) => {
  const actual = await load<typeof NodeFs>();
  return { ...actual, fstatSync: vi.fn(actual.fstatSync) };
});

const CALLER = 'nFixtureStableId';
const TEMPLATE_ID = 'disposable-fixture';
const REQUEST_ID = 'unique-fixture-request-01';
const ORG = '13ffbad0-37f5-40c3-b56f-91e609322321';
const COLLECTION = '0038452d-e47f-49d4-b322-61ea0b194ebe';
const ITEM_ID = 'af8077d5-938f-44f9-a9e9-2af98b2d7c94';
const MINT_CLIENT = CLIENT_ID;
const vaultSink: MintSink = {
  id: 'vault-fixture',
  kind: 'vault',
  organizationId: ORG,
  collectionId: COLLECTION,
  name: 'Disposable fixture',
  field: 'password',
};
const windmillSink: MintSink = {
  id: 'windmill-fixture',
  kind: 'windmill',
  target: 'windmill-fixture',
  workspace: 'fixture',
  path: 'f/fixture/new-secret',
};
const azureSink: MintSink = {
  id: 'azure-fixture',
  kind: 'azure',
  target: 'azure-fixture',
  resourcePath:
    '/subscriptions/45404d46-e2b6-4371-a4a6-ef5c8dbf2d32/resourceGroups/fixture/providers/Microsoft.Web/sites/fixture',
  setting: 'MINT_DISPOSABLE_FIXTURE',
};

const REQUEST = { template: TEMPLATE_ID, idempotencyKey: REQUEST_ID, mode: 'generate' };

function registry(sinks: readonly MintSink[] = [vaultSink], clientId?: string): string {
  return JSON.stringify({ clientId, templates: [{ id: TEMPLATE_ID, callers: [CALLER], sinks }] });
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'vaultgate-mint-test-'));
  const path = join(directory, 'registry.json');
  writeFileSync(path, registry(), { mode: 0o600 });
  const database = new DatabaseSync(':memory:');
  const vault = new InMemoryVaultClient();
  const options: RegisteredMintOptions = {
    file: path,
    enabled: true,
    writeOrganizations: [ORG],
    vault,
    actions: undefined,
    database,
  };
  return {
    directory,
    path,
    options,
    vault,
    [Symbol.dispose](): void {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function actionsFixture(shouldLoadRuntime: boolean) {
  const harness = createActionsHarness({ loadRuntime: shouldLoadRuntime });
  return { ...harness, [Symbol.dispose]: harness.database.close.bind(harness.database) };
}

function response(status: number, body: string): CallOutcome {
  return {
    kind: 'ok',
    result: {
      status,
      body,
      headers: { 'content-type': 'application/json' },
      bytes: Buffer.byteLength(body),
      truncated: false,
      duration_ms: 1,
    },
  };
}

describe('registered mint runtime', () => {
  it('does not build a runtime without a registry and refuses a configured registry with writes off', () => {
    using test = fixture();
    expect(createRegisteredMint({ ...test.options, file: undefined })).toBeUndefined();
    expect(() => createRegisteredMint({ ...test.options, enabled: false })).toThrow(
      'Mint requires enabled writes.',
    );
  });

  it('accepts a protected regular registry and grants only the registered stable caller', () => {
    using test = fixture();
    const engine = createRegisteredMint(test.options);
    expect(engine?.key(CALLER).status).toBe(200);
    expect(engine?.key('nOtherStableId')).toStrictEqual({
      status: 403,
      body: { code: 'forbidden' },
    });
    expect(
      createRegisteredMint({ ...test.options, writeOrganizations: [] })?.key(CALLER).status,
    ).toBe(403);
  });

  it('refuses an absent or invalid registry without printing its contents', () => {
    using test = fixture();
    expect(() =>
      createRegisteredMint({ ...test.options, file: join(test.directory, 'absent.json') }),
    ).toThrow('Mint registry unavailable or invalid.');
    expect(() => createRegisteredMint({ ...test.options, file: test.directory })).toThrow(
      'Mint registry unavailable or invalid.',
    );
    writeFileSync(test.path, '{"unexpected":"fixture-canary"}');
    expect(() => createRegisteredMint(test.options)).toThrow(
      'Mint registry unavailable or invalid.',
    );
  });

  it('checks the file mode and rejects symlinks and oversized registries', () => {
    using test = fixture();
    const link = join(test.directory, 'linked.json');
    symlinkSync(test.path, link);
    expect(() => createRegisteredMint({ ...test.options, file: link })).toThrow(
      'Mint registry unavailable or invalid.',
    );
    chmodSync(test.path, 0o620);
    expect(() => createRegisteredMint(test.options)).toThrow(
      'Mint registry unavailable or invalid.',
    );
    chmodSync(test.path, 0o600);
    writeFileSync(test.path, registry() + ' '.repeat(65_536));
    expect(() => createRegisteredMint(test.options)).toThrow(
      'Mint registry unavailable or invalid.',
    );
  });

  it('accepts root or the service UID and rejects a registry owned by another user', () => {
    using test = fixture();
    vi.spyOn(process, 'getuid').mockReturnValue(10_997);
    const fileInfo = statSync(test.path);
    vi.mocked(fstatSync)
      .mockReturnValueOnce(Object.assign(statSync(test.path), { uid: 0 }))
      .mockReturnValueOnce(Object.assign(statSync(test.path), { uid: 10_997 }))
      .mockReturnValueOnce(Object.assign(fileInfo, { uid: 10_998 }));
    expect(createRegisteredMint(test.options)?.key(CALLER).status).toBe(200);
    expect(createRegisteredMint(test.options)?.key(CALLER).status).toBe(200);
    expect(() => createRegisteredMint(test.options)).toThrow(
      'Mint registry unavailable or invalid.',
    );
  });

  it('enforces the size bound if the file is larger than its stat snapshot', () => {
    using test = fixture();
    writeFileSync(test.path, registry() + ' '.repeat(65_536));
    vi.mocked(fstatSync).mockReturnValueOnce(Object.assign(statSync(test.path), { size: 1 }));
    expect(() => createRegisteredMint(test.options)).toThrow(
      'Mint registry unavailable or invalid.',
    );
  });

  it('RELAY-23 rejects an unavailable Azure create-only sink before any prior sink can write', async () => {
    using test = fixture();
    writeFileSync(test.path, registry([vaultSink, azureSink]));
    const vaultCreate = vi.spyOn(test.vault, 'createItem');
    expect(() => createRegisteredMint(test.options)).toThrow(
      'Mint registry rejects Azure sinks until create-only settings are supported.',
    );
    expect(vaultCreate).not.toHaveBeenCalled();
    const adapter = createAzureMintAdapter();
    await expect(adapter.create(azureSink, Buffer.from('synthetic'))).resolves.toStrictEqual({
      state: 'refused',
    });
    await expect(adapter.readBack(azureSink, azureSink.setting)).rejects.toThrow(
      'Azure new-setting adapter unavailable.',
    );
  });

  it('rejects Windmill registration before any prior sink can write if its client or HTTP runtime is missing', () => {
    using test = fixture();
    using actions = actionsFixture(false);
    const { engine } = actions;
    const vaultCreate = vi.spyOn(test.vault, 'createItem');
    const expected = 'Mint registry requires a configured Windmill client and HTTP actions.';
    writeFileSync(test.path, registry([vaultSink, windmillSink]));
    expect(() => createRegisteredMint({ ...test.options, actions: engine })).toThrow(expected);
    writeFileSync(test.path, registry([vaultSink, windmillSink], MINT_CLIENT));
    expect(() => createRegisteredMint(test.options)).toThrow(expected);
    expect(() => createRegisteredMint({ ...test.options, actions: engine })).toThrow(expected);
    expect(vaultCreate).not.toHaveBeenCalled();
  });

  it('binds each supported sink to its writer and read-back adapter', async () => {
    using test = fixture();
    using actions = actionsFixture(true);
    const { engine } = actions;
    const installed = await createHttpTarget(actions, {
      name: windmillSink.target,
      policy: { allowed_methods: ['GET', 'POST'] },
    });
    const item: ItemSummary = {
      id: ITEM_ID,
      name: vaultSink.name,
      type: 'login',
      folderId: null,
      organizationId: ORG,
      collectionIds: [COLLECTION],
      favorite: false,
      revisionDate: '2026-11-01T00:00:00Z',
      deletedDate: null,
      login: { username: null, uris: [], hasPassword: true, hasTotp: false },
      hasNotes: false,
      customFields: [],
    };
    let created = '';
    vi.spyOn(test.vault, 'listCollections').mockResolvedValue(
      ok([{ id: COLLECTION, name: 'Fixture', organizationId: ORG }]),
    );
    vi.spyOn(test.vault, 'createItem').mockImplementation((input) => {
      created = input.login?.password ?? '';
      return Promise.resolve(ok(item));
    });
    vi.spyOn(test.vault, 'getItem').mockResolvedValue(ok(item));
    vi.spyOn(test.vault, 'getSecret').mockImplementation(() =>
      Promise.resolve(ok({ kind: 'text', value: created })),
    );
    const body = z.strictObject({
      path: z.literal(windmillSink.path),
      value: z.string(),
      is_secret: z.literal(true),
      description: z.string(),
    });
    const call = vi
      .fn<ActionsEngine['call']>()
      .mockResolvedValueOnce(response(200, 'CE v1.855.1'))
      .mockResolvedValueOnce(response(200, 'false'))
      .mockResolvedValueOnce(response(200, 'false'))
      .mockResolvedValueOnce(response(200, Buffer.alloc(32, 7).toString('base64')))
      .mockImplementationOnce((caller, invocation) => {
        expect(caller.clientId).toBe(MINT_CLIENT);
        const sent = body.parse(invocation.arguments['body']);
        expect(sent.value).toBe(Buffer.alloc(32, 7).toString('base64'));
        return Promise.resolve(response(201, ''));
      })
      .mockImplementationOnce(() => Promise.resolve(response(200, JSON.stringify(created))));
    writeFileSync(test.path, registry([vaultSink, windmillSink], MINT_CLIENT));
    const mint = createRegisteredMint({ ...test.options, actions: { ...engine, call } });
    const reply = await mint?.submit(CALLER, REQUEST);
    expect(reply).toMatchObject({
      status: 200,
      body: { state: 'complete', sinks: [{ id: vaultSink.id }, { id: windmillSink.id }] },
    });
    expect(call).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(reply)).not.toContain(created);
    const saved = createMintJournal(test.options.database).get(CALLER, REQUEST_ID);
    expect(saved?.destinations[1]).toMatchObject({
      targetPin: { id: installed.id, revision: installed.revision },
    });
    expect(JSON.stringify(reply)).not.toContain(installed.id);
  });
});
