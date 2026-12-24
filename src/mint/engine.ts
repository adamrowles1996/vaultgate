import { createHash, randomBytes } from 'node:crypto';

import { executeMint } from './execute.ts';
import { idempotencyKeySchema, mintRequestSchema, templateIdSchema } from './protocol.ts';
import { createEnvelopeKey } from './seal.ts';

import type { MintPublicKey, MintRequest } from './protocol.ts';
import type {
  MintEngine,
  MintErrorCode,
  MintOptions,
  MintRecord,
  MintReply,
  MintStatus,
  MintTemplate,
} from './types.ts';

const RANDOM_SECRET_BYTES = 32;
const ERRORS = {
  invalid_request: 400,
  invalid_seal: 400,
  forbidden: 403,
  not_found: 404,
  idempotency_conflict: 409,
  template_in_use: 409,
  journal_unavailable: 503,
} as const satisfies Record<MintErrorCode, number>;

function failure(code: MintErrorCode): MintReply<never> {
  return { status: ERRORS[code], body: { code } };
}

function success<T>(body: T): MintReply<T> {
  return { status: 200, body };
}

function start(caller: string, request: MintRequest, template: MintTemplate): MintRecord {
  const destinations = structuredClone(template.sinks);
  return {
    caller,
    requestDigest: createHash('sha256').update(JSON.stringify(request)).digest('hex'),
    destinations,
    status: {
      template: request.template,
      idempotencyKey: request.idempotencyKey,
      state: 'running',
      sinks: destinations.map(({ id, kind }) => ({ id, kind, state: 'pending' })),
    },
  };
}

/**
After process loss the durable pre-write checkpoint also covers a write that may have landed.
*/
function observed(record: MintRecord, active: ReadonlySet<string>): MintStatus {
  const { status, requestDigest } = record;
  if (status.state !== 'running' || active.has(requestDigest)) {
    return status;
  }
  return {
    ...status,
    state: 'uncertain',
    sinks: status.sinks.map((sink) =>
      sink.state === 'writing' || sink.state === 'created' ? { ...sink, state: 'uncertain' } : sink,
    ),
  };
}

class Engine implements MintEngine {
  private readonly options: MintOptions;
  private readonly envelope = createEnvelopeKey();
  private readonly active = new Set<string>();
  private readonly templates: ReadonlyMap<string, MintTemplate>;
  private readonly callers: ReadonlySet<string>;

  constructor(options: MintOptions) {
    this.options = options;
    const organizations = new Set(options.writeOrganizations.map((value) => value.toLowerCase()));
    const templates = options.templates.filter(({ sinks }) =>
      sinks.every(
        (sink) => sink.kind !== 'vault' || organizations.has(sink.organizationId.toLowerCase()),
      ),
    );
    this.templates = new Map(templates.map((template) => [template.id, template]));
    this.callers = new Set(templates.flatMap(({ callers }) => callers));
  }

  private authorized(caller: string, id: string): MintTemplate | undefined {
    const template = this.templates.get(id);
    return template?.callers.includes(caller) === true ? template : undefined;
  }

  private replay(record: MintRecord, saved: MintRecord): MintReply<MintStatus> {
    return saved.requestDigest === record.requestDigest
      ? success(observed(saved, this.active))
      : failure('idempotency_conflict');
  }

  private async submitAuthorized(
    caller: string,
    request: MintRequest,
    template: MintTemplate,
  ): Promise<MintReply<MintStatus>> {
    const record = start(caller, request, template);
    const saved = this.options.journal.get(caller, request.idempotencyKey);
    if (saved !== undefined) {
      return this.replay(record, saved);
    }
    const secret =
      request.mode === 'generate'
        ? Buffer.from(randomBytes(RANDOM_SECRET_BYTES).toString('base64url'), 'ascii')
        : this.envelope.open(caller, request);
    if (secret === undefined) {
      return failure('invalid_seal');
    }
    try {
      return await this.reserve(record, secret);
    } finally {
      secret.fill(0);
    }
  }

  private async reserve(record: MintRecord, secret: Buffer): Promise<MintReply<MintStatus>> {
    const claim = this.options.journal.claim(record);
    if (claim === 'template_conflict') {
      return failure('template_in_use');
    }
    if (claim === 'key_conflict') {
      const won = this.options.journal.get(record.caller, record.status.idempotencyKey);
      return won === undefined ? failure('journal_unavailable') : this.replay(record, won);
    }
    this.active.add(record.requestDigest);
    try {
      const saved = await executeMint(this.options, record, record.destinations, secret);
      return success(saved.status);
    } finally {
      this.active.delete(record.requestDigest);
    }
  }

  key(caller: string): MintReply<MintPublicKey> {
    return this.callers.has(caller)
      ? success(this.envelope.describe(caller))
      : failure('forbidden');
  }

  status(caller: string, template: string, idempotencyKey: string): MintReply<MintStatus> {
    if (
      !templateIdSchema.safeParse(template).success ||
      !idempotencyKeySchema.safeParse(idempotencyKey).success
    ) {
      return failure('invalid_request');
    }
    if (this.authorized(caller, template) === undefined) {
      return failure('forbidden');
    }
    try {
      const saved = this.options.journal.get(caller, idempotencyKey);
      return saved?.status.template === template
        ? success(observed(saved, this.active))
        : failure('not_found');
    } catch {
      return failure('journal_unavailable');
    }
  }

  async submit(caller: string, body: unknown): Promise<MintReply<MintStatus>> {
    const parsed = mintRequestSchema.safeParse(body);
    if (!parsed.success) {
      return failure('invalid_request');
    }
    const template = this.authorized(caller, parsed.data.template);
    if (template === undefined) {
      return failure('forbidden');
    }
    try {
      return await this.submitAuthorized(caller, parsed.data, template);
    } catch {
      // A checkpoint may survive. The only recovery surface is status, never an automatic retry.
      return failure('journal_unavailable');
    }
  }
}

export function createMintEngine(options: MintOptions): MintEngine {
  return new Engine(options);
}
