import type { MintPublicKey } from './protocol.ts';

interface SinkIdentity {
  readonly id: string;
}

export interface VaultMintSink extends SinkIdentity {
  readonly kind: 'vault';
  readonly organizationId: string;
  readonly collectionId: string;
  readonly name: string;
  readonly field: 'password' | 'notes' | { readonly hidden: string };
}

interface WindmillTargetPin {
  readonly id: string;
  readonly revision: number;
  readonly baseUrl: string;
}

export interface WindmillMintSink extends SinkIdentity {
  readonly kind: 'windmill';
  readonly target: string;
  readonly workspace: string;
  readonly path: string;
  /**
  Server-resolved identity and recovery address, never read from the registry or returned in status.
  */
  readonly targetPin?: WindmillTargetPin | undefined;
}

export interface AzureMintSink extends SinkIdentity {
  readonly kind: 'azure';
  readonly target: string;
  readonly resourcePath: string;
  readonly setting: string;
}

export type MintSink = VaultMintSink | WindmillMintSink | AzureMintSink;

export interface MintTemplate {
  readonly id: string;
  readonly callers: readonly string[];
  readonly sinks: readonly MintSink[];
}

/**
Only “refused” promises no write. Timeouts, transport errors and ambiguous receipts must throw.
*/
export type CreateOutcome =
  { readonly state: 'created'; readonly objectId: string } | { readonly state: 'refused' };

export interface MintAdapter {
  /**
  The adapter checks that the registered object does not exist and uses a create-only operation.
  */
  create(sink: MintSink, secret: Buffer): Promise<CreateOutcome>;
  /**
  Returns a fresh buffer from a read of that object; the engine clears the buffer.
  */
  readBack(sink: MintSink, objectId: string): Promise<Buffer>;
}

export type MintSinkState =
  'pending' | 'writing' | 'created' | 'verified' | 'refused' | 'uncertain';

export interface MintSinkStatus {
  readonly id: string;
  readonly kind: MintSink['kind'];
  readonly state: MintSinkState;
  readonly objectId?: string | undefined;
  readonly fingerprint?: string | undefined;
}

export interface MintStatus {
  readonly template: string;
  readonly idempotencyKey: string;
  readonly state: 'running' | 'complete' | 'failed' | 'uncertain';
  readonly sinks: readonly MintSinkStatus[];
}

export interface MintRecord {
  readonly caller: string;
  /**
  Digest of the validated request, including ciphertext for a sealed request.
  */
  readonly requestDigest: string;
  /**
  Private operator recovery coordinates captured before any write, even if its template is retired.
  */
  readonly destinations: readonly MintSink[];
  readonly status: MintStatus;
}

export interface MintJournal {
  get(caller: string, idempotencyKey: string): MintRecord | undefined;
  /**
  Atomically enforce both unique caller/key and once-only template use.
  */
  claim(record: MintRecord): 'claimed' | 'key_conflict' | 'template_conflict';
  /**
  Return only once the checkpoint is durable.
  */
  save(record: MintRecord): void;
}

export type MintErrorCode =
  | 'invalid_request'
  | 'invalid_seal'
  | 'forbidden'
  | 'not_found'
  | 'idempotency_conflict'
  | 'template_in_use'
  | 'journal_unavailable';

export type MintReply<T> =
  | { readonly status: 200; readonly body: T }
  | {
      readonly status: 400 | 403 | 404 | 409 | 503;
      readonly body: { readonly code: MintErrorCode };
    };

export interface MintEngine {
  key(caller: string): MintReply<MintPublicKey>;
  submit(caller: string, body: unknown): Promise<MintReply<MintStatus>>;
  status(caller: string, template: string, idempotencyKey: string): MintReply<MintStatus>;
}

export interface MintOptions {
  readonly templates: readonly MintTemplate[];
  readonly writeOrganizations: readonly string[];
  readonly adapter: MintAdapter;
  readonly journal: MintJournal;
}
