/**
Durable, secret-free checkpoints for one-shot mint templates.
*/
import { z } from 'zod';

import { mintSinkSchema } from '../mint/templates.ts';
import { get, run, transaction } from '../storage/query.ts';

import { requireDurableMintWrites } from './database.ts';

import type { MintJournal, MintRecord } from '../mint/types.ts';
import type { DatabaseSync } from 'node:sqlite';

const rowSchema = z.object({ record: z.string() });
const sinkSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(['vault', 'windmill', 'azure']),
  state: z.enum(['pending', 'writing', 'created', 'verified', 'refused', 'uncertain']),
  objectId: z.string().optional(),
  fingerprint: z.string().optional(),
});
const recordSchema: z.ZodType<MintRecord> = z.strictObject({
  caller: z.string(),
  requestDigest: z.string(),
  destinations: z.array(mintSinkSchema).min(1).max(8),
  status: z.strictObject({
    template: z.string(),
    idempotencyKey: z.string(),
    state: z.enum(['running', 'complete', 'failed', 'uncertain']),
    sinks: z.array(sinkSchema),
  }),
});

const MINT_JOURNAL_SCHEMA = `CREATE TABLE IF NOT EXISTS mint_journal (
  caller TEXT NOT NULL,
  request_key TEXT NOT NULL,
  template TEXT NOT NULL UNIQUE,
  record TEXT NOT NULL,
  PRIMARY KEY (caller, request_key)
) STRICT`;

export function createMintJournal(database: DatabaseSync): MintJournal {
  requireDurableMintWrites(database);
  database.exec(MINT_JOURNAL_SCHEMA);
  return {
    get(caller, key) {
      const row = get(
        database,
        'SELECT record FROM mint_journal WHERE caller = ? AND request_key = ?',
        rowSchema,
        caller,
        key,
      );
      if (row === undefined) return;
      return recordSchema.parse(JSON.parse(row.record));
    },
    claim(record) {
      return transaction(database, () => {
        const key = get(
          database,
          'SELECT record FROM mint_journal WHERE caller = ? AND request_key = ?',
          rowSchema,
          record.caller,
          record.status.idempotencyKey,
        );
        if (key !== undefined) return 'key_conflict';
        const template = get(
          database,
          'SELECT record FROM mint_journal WHERE template = ?',
          rowSchema,
          record.status.template,
        );
        if (template !== undefined) return 'template_conflict';
        run(
          database,
          'INSERT INTO mint_journal (caller, request_key, template, record) VALUES (?, ?, ?, ?)',
          record.caller,
          record.status.idempotencyKey,
          record.status.template,
          JSON.stringify(record),
        );
        return 'claimed';
      });
    },
    save(record) {
      const count = run(
        database,
        `UPDATE mint_journal SET record = json_set(record, '$.status', json(?))
          WHERE caller = ? AND request_key = ? AND template = ?
          AND json_extract(record, '$.requestDigest') = ?`,
        JSON.stringify(record.status),
        record.caller,
        record.status.idempotencyKey,
        record.status.template,
        record.requestDigest,
      );
      if (count !== 1) throw new Error('Mint checkpoint unavailable.');
    },
  };
}
