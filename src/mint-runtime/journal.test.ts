import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it, vi } from 'vitest';

import { createMintEngine } from '../mint/engine.ts';
import { mintJournal } from '../storage/migrations/009-mint-journal.ts';

import { createMintJournal } from './journal.ts';

import type { CreateOutcome, MintAdapter, MintRecord, MintTemplate } from '../mint/types.ts';

const CALLER = 'nJournalFixture';
const TEMPLATE_ID = 'journal-fixture';
const REQUEST_ID = 'unique-journal-key';
const TEMPLATE: MintTemplate = {
  id: TEMPLATE_ID,
  callers: [CALLER],
  sinks: [
    {
      id: 'windmill-fixture',
      kind: 'windmill',
      target: 'windmill-fixture',
      workspace: 'fixture',
      path: 'f/fixture/new-secret',
    },
  ],
};

const REQUEST = { template: TEMPLATE_ID, idempotencyKey: REQUEST_ID, mode: 'generate' };

function record(caller = CALLER, key = REQUEST_ID, template = TEMPLATE_ID): MintRecord {
  return {
    caller,
    requestDigest: '6'.repeat(64),
    status: {
      template,
      idempotencyKey: key,
      state: 'running',
      sinks: [{ id: 'windmill-fixture', kind: 'windmill', state: 'writing' }],
    },
  };
}

function emptyJournal() {
  const database = new DatabaseSync(':memory:');
  database.exec(mintJournal.sql);
  return {
    db: database,
    journal: createMintJournal(database),
    [Symbol.dispose](): void {
      database.close();
    },
  };
}

describe('durable mint journal', () => {
  it('claims request key and once-only template together, isolated by caller', () => {
    using test = emptyJournal();
    const { journal } = test;
    expect(journal.get(CALLER, REQUEST_ID)).toBeUndefined();
    expect(journal.claim(record())).toBe('claimed');
    expect(journal.claim(record(CALLER, REQUEST_ID, 'different-template'))).toBe('key_conflict');
    expect(journal.claim(record(CALLER, 'different-request-key'))).toBe('template_conflict');
    expect(journal.claim(record('nOther', REQUEST_ID))).toBe('template_conflict');
    expect(journal.get('nOther', REQUEST_ID)).toBeUndefined();
    expect(journal.claim(record('nOther', REQUEST_ID, 'different-template'))).toBe('claimed');
    expect(journal.get(CALLER, REQUEST_ID)).toStrictEqual(record());
  });

  it('saves a checkpoint only against its key, caller and template', () => {
    using test = emptyJournal();
    const { journal } = test;
    const initial = record();
    expect(journal.claim(initial)).toBe('claimed');
    const saved = { ...initial, status: { ...initial.status, state: 'uncertain' } } as const;
    journal.save(saved);
    expect(journal.get(CALLER, REQUEST_ID)).toStrictEqual(saved);
    expect(() => {
      journal.save(record(CALLER, REQUEST_ID, 'different-template'));
    }).toThrow('Mint checkpoint unavailable.');
    expect(journal.get(CALLER, REQUEST_ID)).toStrictEqual(saved);
  });

  it('reports running on the active engine and writes no secret to SQLite', async () => {
    using test = emptyJournal();
    const deferred = Promise.withResolvers<CreateOutcome>();
    let synthetic = Buffer.alloc(0);
    const adapter: MintAdapter = {
      create: (_sink, value) => {
        synthetic = Buffer.from(value);
        return deferred.promise;
      },
      readBack: () => Promise.resolve(Buffer.from(synthetic)),
    };
    const engine = createMintEngine({
      templates: [TEMPLATE],
      writeOrganizations: [],
      adapter,
      journal: test.journal,
    });
    const submitted = engine.submit(CALLER, REQUEST);
    expect(engine.status(CALLER, TEMPLATE_ID, REQUEST_ID)).toMatchObject({
      status: 200,
      body: { state: 'running', sinks: [{ state: 'writing' }] },
    });
    deferred.resolve({ state: 'created', objectId: 'f/fixture/new-secret' });
    const reply = await submitted;
    expect(reply).toMatchObject({ status: 200, body: { state: 'complete' } });
    const readBack = test.db.prepare('SELECT record FROM mint_journal').get();
    expect(synthetic.length).toBeGreaterThan(0);
    expect(JSON.stringify(readBack)).not.toContain(synthetic.toString('utf8'));
    expect(JSON.stringify(reply)).not.toContain(synthetic.toString('utf8'));
    synthetic.fill(0);
  });

  it('opens a durable interrupted checkpoint as uncertain and never resumes its write', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'vaultgate-mint-journal-test-'));
    try {
      const file = join(directory, 'journal.sqlite');
      {
        using database = new DatabaseSync(file);
        database.exec(mintJournal.sql);
        const journal = createMintJournal(database);
        expect(journal.claim(record())).toBe('claimed');
      }
      using reopened = new DatabaseSync(file);
      const journal = createMintJournal(reopened);
      const adapter = {
        create: vi.fn<MintAdapter['create']>(),
        readBack: vi.fn<MintAdapter['readBack']>(),
      };
      const engine = createMintEngine({
        templates: [TEMPLATE],
        writeOrganizations: [],
        adapter,
        journal,
      });
      expect(engine.status(CALLER, TEMPLATE_ID, REQUEST_ID)).toMatchObject({
        status: 200,
        body: { state: 'uncertain', sinks: [{ state: 'uncertain' }] },
      });
      await expect(engine.submit(CALLER, REQUEST)).resolves.toStrictEqual({
        status: 409,
        body: { code: 'idempotency_conflict' },
      });
      await expect(
        engine.submit(CALLER, { ...REQUEST, idempotencyKey: 'another-journal-key' }),
      ).resolves.toStrictEqual({ status: 409, body: { code: 'template_in_use' } });
      expect(adapter.create).not.toHaveBeenCalled();
      expect(adapter.readBack).not.toHaveBeenCalled();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
