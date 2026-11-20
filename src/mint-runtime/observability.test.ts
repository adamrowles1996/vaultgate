import { createHash, generateKeyPairSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it, vi } from 'vitest';

import { captureLogger } from '../test-support/logging.ts';

import { createMintJournal } from './journal.ts';
import { announceMint } from './observability.ts';

import type { AuditEvent } from '../audit/event.ts';
import type { MintEngine, MintRecord } from '../mint/types.ts';

const CALLER_ID = 'private-caller-fixture';
const TEMPLATE_ID = 'private-template-fixture';
const REQUEST_ID = 'private-request-fixture';
const SINK_PATH = 'f/fixture/private-destination';
const PUBLIC_KID = 'caller-bound-key-id-fixture';

function fixture() {
  const database = new DatabaseSync(':memory:');
  const journal = createMintJournal(database);
  const events: AuditEvent[] = [];
  const { logger, lines } = captureLogger();
  const audit = {
    record(event: AuditEvent): void {
      events.push(event);
    },
  };
  return {
    database,
    journal,
    audit,
    logger,
    events,
    lines,
    [Symbol.dispose](): void {
      database.close();
    },
  };
}

function saved(state: MintRecord['status']['state']): MintRecord {
  return {
    caller: CALLER_ID,
    requestDigest: 'a'.repeat(64),
    destinations: [
      { id: 'sink', kind: 'windmill', target: 'fixture', workspace: 'fixture', path: SINK_PATH },
    ],
    status: {
      template: `${TEMPLATE_ID}-${state}`,
      idempotencyKey: `${REQUEST_ID}-${state}`,
      state,
      sinks: [{ id: 'sink', kind: 'windmill', state: 'pending' }],
    },
  };
}

describe('mint startup observability', () => {
  it('announces the first authorized SPKI pin and aggregates unfinished journal entries', () => {
    using test = fixture();
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
    const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' });
    const expected = createHash('sha256')
      .update(publicKey.export({ format: 'der', type: 'spki' }))
      .digest('hex');
    const key = vi
      .fn<MintEngine['key']>()
      .mockReturnValueOnce({ status: 403, body: { code: 'forbidden' } })
      .mockReturnValueOnce({ status: 200, body: { publicKeyPem, kid: PUBLIC_KID } });
    const states = ['running', 'uncertain', 'complete', 'failed'] as const;
    const savedRecords = states.map((state) => saved(state));
    for (const record of savedRecords) {
      expect(test.journal.claim(record)).toBe('claimed');
    }
    announceMint({
      ...test,
      engine: { key },
      templates: [
        { callers: ['earlier-caller-fixture'] },
        { callers: ['earlier-caller-fixture', CALLER_ID, 'later-caller-fixture'] },
      ],
    });
    expect(key.mock.calls).toStrictEqual([['earlier-caller-fixture'], [CALLER_ID]]);
    expect(test.lines()).toMatchObject([
      { level: 30, keyFingerprint: expected, msg: 'mint envelope public key ready' },
      {
        level: 50,
        reason: 'mint_requires_attention',
        count: 2,
        msg: 'mint requires operator reconciliation',
      },
    ]);
    expect(test.events).toStrictEqual([
      {
        category: 'relay',
        action: 'relay.mint_recovery_pending',
        outcome: 'failure',
        details: { count: 2 },
      },
    ]);
    const emitted = JSON.stringify({ log: test.lines(), audit: test.events });
    for (const privateDetail of [
      CALLER_ID,
      TEMPLATE_ID,
      REQUEST_ID,
      SINK_PATH,
      PUBLIC_KID,
      'BEGIN PUBLIC KEY',
    ]) {
      expect(emitted.includes(privateDetail)).toBe(false);
    }
    for (const record of savedRecords) {
      expect(test.journal.get(CALLER_ID, record.status.idempotencyKey)).toStrictEqual(record);
    }
  });

  it('stays quiet when no caller is authorized and no records need attention', () => {
    using test = fixture();
    const key = vi.fn<MintEngine['key']>().mockReturnValue({
      status: 403,
      body: { code: 'forbidden' },
    });
    expect(test.journal.claim(saved('complete'))).toBe('claimed');
    announceMint({ ...test, engine: { key }, templates: [{ callers: [CALLER_ID] }] });
    expect(key).toHaveBeenCalledExactlyOnceWith(CALLER_ID);
    expect(test.lines()).toStrictEqual([]);
    expect(test.events).toStrictEqual([]);
  });

  it('reports an unfinished operation after its last active template has been removed', () => {
    using test = fixture();
    const key = vi.fn<MintEngine['key']>();
    expect(test.journal.claim(saved('running'))).toBe('claimed');
    announceMint({ ...test, engine: { key }, templates: [] });
    expect(key).not.toHaveBeenCalled();
    expect(test.lines()).toMatchObject([{ level: 50, count: 1 }]);
    expect(test.events).toMatchObject([{ details: { count: 1 } }]);
  });
});
