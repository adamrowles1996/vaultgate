import { createHmac, randomBytes } from 'node:crypto';

import type { MintAdapter, MintJournal, MintRecord, MintSink, MintSinkStatus } from './types.ts';

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const FINGERPRINT_KEY_BYTES = 32;

function isObjectId(sink: MintSink, objectId: string): boolean {
  switch (sink.kind) {
    case 'vault': {
      return UUID.test(objectId);
    }
    case 'windmill': {
      return objectId === sink.path;
    }
    case 'azure': {
      return objectId === sink.setting;
    }
  }
}

type Fingerprint = (value: Buffer) => string;

function checkpoint(journal: MintJournal, record: MintRecord, sink: MintSinkStatus): MintRecord {
  const next = {
    ...record,
    status: {
      ...record.status,
      sinks: record.status.sinks.map((previous) => (previous.id === sink.id ? sink : previous)),
    },
  };
  journal.save(next);
  return next;
}

interface Attempt {
  readonly adapter: MintAdapter;
  readonly journal: MintJournal;
  readonly secret: Buffer;
  readonly fingerprint: Fingerprint;
  readonly expected: string;
}

async function verify(attempt: Attempt, sink: MintSink, objectId: string): Promise<MintSinkStatus> {
  const identity = { id: sink.id, kind: sink.kind, objectId };
  try {
    const contents = await attempt.adapter.readBack(sink, objectId);
    try {
      const fingerprint = attempt.fingerprint(contents);
      return {
        ...identity,
        state: fingerprint === attempt.expected ? 'verified' : 'uncertain',
        fingerprint,
      };
    } finally {
      contents.fill(0);
    }
  } catch {
    return { ...identity, state: 'uncertain' };
  }
}

async function create(attempt: Attempt, sink: MintSink): Promise<MintSinkStatus> {
  const identity = { id: sink.id, kind: sink.kind };
  try {
    const outcome = await attempt.adapter.create(sink, attempt.secret);
    if (outcome.state === 'refused') {
      return { ...identity, state: 'refused' };
    }
    if (isObjectId(sink, outcome.objectId)) {
      return { ...identity, state: 'created', objectId: outcome.objectId };
    }
  } catch {
    // No adapter error text or body may enter a journal, reply or audit event.
  }
  return { ...identity, state: 'uncertain' };
}

async function writeOne(attempt: Attempt, record: MintRecord, sink: MintSink): Promise<MintRecord> {
  const reserved = checkpoint(attempt.journal, record, {
    id: sink.id,
    kind: sink.kind,
    state: 'writing',
  });
  const created = await create(attempt, sink);
  const known = checkpoint(attempt.journal, reserved, created);
  return created.objectId === undefined
    ? known
    : checkpoint(attempt.journal, known, await verify(attempt, sink, created.objectId));
}

function terminal(record: MintRecord): MintRecord['status']['state'] {
  if (record.status.sinks.some(({ state }) => state === 'uncertain')) {
    return 'uncertain';
  }
  return record.status.sinks.every(({ state }) => state === 'verified') ? 'complete' : 'failed';
}

/**
A fresh keyed fingerprint prevents offline guesses of externally supplied secrets.
*/
export async function executeMint(
  adapters: { readonly adapter: MintAdapter; readonly journal: MintJournal },
  reserved: MintRecord,
  sinks: readonly MintSink[],
  secret: Buffer,
): Promise<MintRecord> {
  const key = randomBytes(FINGERPRINT_KEY_BYTES);
  const fingerprint: Fingerprint = (value) => createHmac('sha256', key).update(value).digest('hex');
  const attempt = { ...adapters, secret, fingerprint, expected: fingerprint(secret) };
  let record = reserved;
  try {
    for (const sink of sinks) {
      record = await writeOne(attempt, record, sink);
      if (record.status.sinks.some(({ state }) => state === 'uncertain' || state === 'refused')) {
        break;
      }
    }
    const finalized = { ...record, status: { ...record.status, state: terminal(record) } };
    adapters.journal.save(finalized);
    return finalized;
  } finally {
    key.fill(0);
  }
}
