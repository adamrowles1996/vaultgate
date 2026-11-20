import { describe, expect, it, vi } from 'vitest';

import { createMintEngine } from './engine.ts';

import type { MintAdapter, MintJournal, MintRecord, MintSink, MintTemplate } from './types.ts';

const NODE = 'node-a';
const PEER = 'node-b';
const ORGANIZATION = '11111111-1111-4111-8111-111111111111';
const COLLECTION = '22222222-2222-4222-8222-222222222222';
const VAULT_ITEM = '33333333-3333-4333-8333-333333333333';
const SUBSCRIPTION = '44444444-4444-4444-8444-444444444444';
const SINKS = [
  {
    id: 'vault',
    kind: 'vault',
    organizationId: ORGANIZATION,
    collectionId: COLLECTION,
    name: 'Disposable mint fixture',
    field: { hidden: 'Fixture MFA' },
  },
  {
    id: 'worker',
    kind: 'windmill',
    target: 'windmill-test',
    workspace: 'test',
    path: 'f/disposable/secret',
  },
  {
    id: 'setting',
    kind: 'azure',
    target: 'azure-test',
    setting: 'MINT_FIXTURE',
    resourcePath: `/subscriptions/${SUBSCRIPTION}/resourceGroups/fixture/providers/Microsoft.Web/sites/test`,
  },
] as const satisfies readonly MintSink[];
const TEMPLATE = {
  id: 'disposable',
  callers: [NODE, PEER],
  sinks: SINKS,
} as const satisfies MintTemplate;
const OTHER_TEMPLATE = {
  ...TEMPLATE,
  id: 'second',
  sinks: [{ ...SINKS[0], name: 'Second fixture' }],
} as const satisfies MintTemplate;
const REQUEST = {
  template: TEMPLATE.id,
  idempotencyKey: 'sample-mint-operation-1',
  mode: 'generate',
} as const;

class FixtureJournal implements MintJournal {
  readonly rows = new Map<string, MintRecord>();

  get(caller: string, key: string) {
    return this.rows.get(`${caller}/${key}`);
  }

  claim(record: MintRecord) {
    if (this.get(record.caller, record.status.idempotencyKey) !== undefined) {
      return 'key_conflict';
    }
    for (const row of this.rows.values()) {
      if (row.status.template === record.status.template) {
        return 'template_conflict';
      }
    }
    this.save(record);
    return 'claimed';
  }

  save(record: MintRecord): void {
    this.rows.set(`${record.caller}/${record.status.idempotencyKey}`, record);
  }
}

function fixture() {
  const journal = new FixtureJournal();
  const values = new Map<string, Buffer>();
  const create = vi.fn<MintAdapter['create']>((sink, secret) => {
    if (values.has(sink.id)) {
      return Promise.resolve({ state: 'refused' });
    }
    values.set(sink.id, Buffer.from(secret));
    const objectId =
      sink.kind === 'vault' ? VAULT_ITEM : sink.kind === 'windmill' ? sink.path : sink.setting;
    return Promise.resolve({ state: 'created', objectId });
  });
  const readBack = vi.fn<MintAdapter['readBack']>((sink) =>
    Promise.resolve(Buffer.from(values.get(sink.id) ?? [])),
  );
  const options = {
    journal,
    templates: [TEMPLATE, OTHER_TEMPLATE],
    writeOrganizations: [ORGANIZATION],
    adapter: { create, readBack },
  };
  return { journal, values, create, readBack, options, engine: createMintEngine(options) };
}

describe('RELAY-21 mint execution', () => {
  it('generates once, verifies the same value across all sinks and returns metadata only', async () => {
    const { engine, create, values, journal } = fixture();
    const result = await engine.submit(NODE, REQUEST);
    expect(result.body).toMatchObject({
      state: 'complete',
      sinks: [
        { id: 'vault', state: 'verified', objectId: VAULT_ITEM },
        { id: 'worker', state: 'verified', objectId: SINKS[1].path },
        { id: 'setting', state: 'verified', objectId: SINKS[2].setting },
      ],
    });
    const record = journal.get(NODE, REQUEST.idempotencyKey)!;
    expect(record.destinations).toStrictEqual(SINKS);
    expect(record.destinations).not.toBe(SINKS);
    expect(result.body).not.toHaveProperty('destinations');
    const fingerprint = record.status.sinks[0]!.fingerprint;
    expect(fingerprint).toMatch(/^[\da-f]{64}$/);
    expect(record.status.sinks.map((sink) => sink.fingerprint)).toStrictEqual([
      fingerprint,
      fingerprint,
      fingerprint,
    ]);
    expect(JSON.stringify(record)).not.toContain(values.get('vault')!.toString('utf8'));
    expect(create.mock.calls.every(([, secret]) => secret.equals(Buffer.alloc(43)))).toBe(true);
    expect(
      await engine.submit(NODE, {
        mode: REQUEST.mode,
        template: REQUEST.template,
        idempotencyKey: REQUEST.idempotencyKey,
      }),
    ).toStrictEqual(result);
    expect(engine.status(NODE, REQUEST.template, REQUEST.idempotencyKey)).toStrictEqual(result);
    expect(engine.status(PEER, REQUEST.template, REQUEST.idempotencyKey).status).toBe(404);
    expect(engine.status(NODE, OTHER_TEMPLATE.id, REQUEST.idempotencyKey).status).toBe(404);
    const differentRequest = await engine.submit(NODE, { ...REQUEST, template: OTHER_TEMPLATE.id });
    const crossCaller = await engine.submit(PEER, REQUEST);
    expect(differentRequest.body).toStrictEqual({ code: 'idempotency_conflict' });
    expect(crossCaller.body).toStrictEqual({ code: 'template_in_use' });
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('journals before writing and halts when a read-back differs', async () => {
    const { engine, create, journal } = fixture();
    const checkpoints = vi.spyOn(journal, 'save');
    create.mockResolvedValueOnce({ state: 'created', objectId: VAULT_ITEM });
    const result = await engine.submit(NODE, REQUEST);
    expect(result.body).toMatchObject({
      state: 'uncertain',
      sinks: [
        { state: 'uncertain', objectId: VAULT_ITEM },
        { state: 'pending' },
        { state: 'pending' },
      ],
    });
    expect(checkpoints.mock.calls[1]?.[0].status.sinks[0]?.state).toBe('writing');
    expect(checkpoints.mock.calls[2]?.[0].status.sinks[0]?.state).toBe('created');
    expect(checkpoints.mock.invocationCallOrder[1]).toBeLessThan(
      create.mock.invocationCallOrder[0]!,
    );
    expect(await engine.submit(NODE, REQUEST)).toStrictEqual(result);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('reports a verified first sink and an uncertain second one without echoing adapter errors', async () => {
    const run = fixture();
    run.create
      .mockImplementationOnce((_, secret) => {
        run.values.set('vault', Buffer.from(secret));
        return Promise.resolve({ state: 'created', objectId: VAULT_ITEM });
      })
      .mockRejectedValueOnce(new Error('synthetic-credential-echo-from-dependency'));
    const result = await run.engine.submit(NODE, REQUEST);
    expect(result.body).toMatchObject({
      state: 'uncertain',
      sinks: [{ state: 'verified' }, { state: 'uncertain' }, { state: 'pending' }],
    });
    expect(JSON.stringify(result)).not.toContain('synthetic-credential-echo-from-dependency');
    expect(run.create).toHaveBeenCalledTimes(2);
  });

  it('halts immediately on an explicit create-only refusal', async () => {
    const { engine, values, readBack } = fixture();
    const existing = Buffer.from('existing synthetic fixture');
    values.set('vault', existing);
    const response = await engine.submit(NODE, REQUEST);
    expect(response.body).toMatchObject({
      state: 'failed',
      sinks: [{ state: 'refused' }, { state: 'pending' }, { state: 'pending' }],
    });
    expect(values.get('vault')).toStrictEqual(existing);
    expect(readBack).not.toHaveBeenCalled();
  });

  it('rejects an object identifier that is outside the configured sink', async () => {
    const { engine, create, readBack } = fixture();
    create.mockResolvedValueOnce({ state: 'created', objectId: 'invalid-vault-id' });
    const result = await engine.submit(NODE, REQUEST);
    expect(result.body).toMatchObject({
      state: 'uncertain',
      sinks: [{ state: 'uncertain' }, { state: 'pending' }, { state: 'pending' }],
    });
    expect(JSON.stringify(result)).not.toContain('invalid-vault-id');
    expect(readBack).not.toHaveBeenCalled();
  });

  it('retains a created object identifier when read-back fails', async () => {
    const { engine, readBack } = fixture();
    readBack.mockRejectedValueOnce(new Error('synthetic read-back error'));
    const result = await engine.submit(NODE, REQUEST);
    expect(result.body).toMatchObject({
      state: 'uncertain',
      sinks: [
        { state: 'uncertain', objectId: VAULT_ITEM },
        { state: 'pending' },
        { state: 'pending' },
      ],
    });
    expect(JSON.stringify(result)).not.toContain('synthetic read-back error');
  });

  it('reports journal errors and keeps the atomic claim that wins after the first lookup', async () => {
    const { engine, journal, create } = fixture();
    const result = await engine.submit(NODE, REQUEST);
    const lookup = vi.spyOn(journal, 'get');
    lookup.mockReturnValueOnce(undefined);
    expect(await engine.submit(NODE, REQUEST)).toStrictEqual(result);
    expect(create).toHaveBeenCalledTimes(3);
    lookup.mockImplementationOnce(() => {
      throw new Error('journal disk failure');
    });
    expect(engine.status(NODE, REQUEST.template, REQUEST.idempotencyKey).body).toStrictEqual({
      code: 'journal_unavailable',
    });
    const other = { ...REQUEST, idempotencyKey: 'sample-missing-winner' };
    vi.spyOn(journal, 'claim').mockReturnValueOnce('key_conflict');
    const receipt = await engine.submit(NODE, other);
    expect(receipt.body).toStrictEqual({ code: 'journal_unavailable' });
  });

  it('reports concurrent reads as running and interrupted checkpoints as uncertain', async () => {
    const { engine, options, journal, create } = fixture();
    const paused = Promise.withResolvers<Awaited<ReturnType<MintAdapter['create']>>>();
    create.mockReturnValueOnce(paused.promise);
    const running = engine.submit(NODE, REQUEST);
    const current = engine.status(NODE, REQUEST.template, REQUEST.idempotencyKey);
    expect(current.body).toMatchObject({
      state: 'running',
      sinks: [{ state: 'writing' }, { state: 'pending' }, { state: 'pending' }],
    });
    const restarted = createMintEngine(options);
    expect(restarted.status(NODE, REQUEST.template, REQUEST.idempotencyKey).body).toMatchObject({
      state: 'uncertain',
      sinks: [{ state: 'uncertain' }, { state: 'pending' }, { state: 'pending' }],
    });
    const afterRestart = await restarted.submit(NODE, REQUEST);
    expect(afterRestart.body).toMatchObject({ state: 'uncertain' });
    expect(create).toHaveBeenCalledTimes(1);
    vi.spyOn(journal, 'save').mockImplementationOnce(() => {
      throw new Error('journal disk full');
    });
    paused.resolve({ state: 'created', objectId: VAULT_ITEM });
    const receipt = await running;
    const replayed = await engine.submit(NODE, REQUEST);
    expect(receipt.body).toStrictEqual({ code: 'journal_unavailable' });
    expect(replayed.body).toMatchObject({ state: 'uncertain' });
    expect(create).toHaveBeenCalledTimes(1);
  });
});
