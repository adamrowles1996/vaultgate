/** Durable, secret-free checkpoints for one-shot mint templates. */
import { z } from 'zod';

import { get, run, transaction } from '../storage/query.ts';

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
  status: z.strictObject({
    template: z.string(),
    idempotencyKey: z.string(),
    state: z.enum(['running', 'complete', 'failed', 'uncertain']),
    sinks: z.array(sinkSchema),
  }),
});

export function createMintJournal(database: DatabaseSync): MintJournal {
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
        'UPDATE mint_journal SET record = ? WHERE caller = ? AND request_key = ? AND template = ?',
        JSON.stringify(record),
        record.caller,
        record.status.idempotencyKey,
        record.status.template,
      );
      if (count !== 1) throw new Error('Mint checkpoint unavailable.');
    },
  };
}
