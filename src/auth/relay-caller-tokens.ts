/**
 * RELAY-30 to RELAY-32: per-node caller tokens for the credential relay. The
 * first process on a node to ask is handed one token, bound to the node's
 * StableID; only its SHA-256 is kept. The token is an extra factor on top of
 * the tailnet identity, never an identity of its own and never a
 * registration (RELAY-19). The store is one JSON file, re-read on every
 * check and written under a lock by atomic rename, so there is no migration.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { z } from 'zod';

/**
RELAY-30: the recognisable prefix leak scanners (and the repository's gitleaks rule) look for.
*/
export const CALLER_TOKEN_PREFIX = 'vg_rc_';
const TOKEN_RANDOM_BYTES = 32;
const AUDIT_HASH_CHARACTERS = 12;
const MAX_BYTES = 4 * 1024 * 1024;
export const MAX_CALLER_TOKENS = 10_000;
export const DAY_MS = 86_400_000;
const MAX_NODE_NAME_LENGTH = 253;
const MAX_NODE_ID_LENGTH = 128;
const FAILURE = 'Relay caller token store update failed.';

const entrySchema = z.strictObject({
  nodeId: z.string().min(1).max(MAX_NODE_ID_LENGTH),
  node: z.string().max(MAX_NODE_NAME_LENGTH),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  mintedAt: z.number().int().nonnegative(),
});

const storeSchema = z
  .strictObject({
    version: z.literal(1),
    tokens: z.array(entrySchema).max(MAX_CALLER_TOKENS),
  })
  .refine(({ tokens }) => new Set(tokens.map((entry) => entry.nodeId)).size === tokens.length);

type CallerTokenEntry = z.output<typeof entrySchema>;

/**
RELAY-32: `off` is today's relay; a future `require` mode would also refuse nodes that never minted.
*/
export type CallerTokenMode = 'off' | 'log-only' | 'enforce';

/**
RELAY-31: what a request's header means for its node.
*/
export type CallerTokenVerdict =
  | 'unbound'
  | 'match'
  | 'caller_token_missing'
  | 'caller_token_invalid'
  | 'caller_token_store_unavailable';

export type MintProblem = 'already_minted' | 'store_busy' | 'store_full' | 'store_unavailable';

export type MintResult =
  | {
      readonly token: string;
      /**
      First 12 hex characters of the token's SHA-256; the only form an audit event carries.
      */
      readonly tokenId: string;
    }
  | { readonly problem: MintProblem };

export interface RelayCallerTokens {
  readonly mode: CallerTokenMode;
  // RELAY-33: StableIDs that must always present their token.
  readonly required: ReadonlySet<string>;
  readonly check: (
    nodeId: string | undefined,
    presented: string | undefined,
    now: number,
  ) => CallerTokenVerdict;
  readonly mint: (nodeId: string, node: string, now: number) => MintResult;
}

export interface CallerTokenOptions {
  /**
  How long after its mint a binding counts; older entries are treated as absent and pruned.
  */
  readonly ttlMs: number;
  // RELAY-33: StableIDs whose bindings never lapse; none unless configured.
  readonly required?: ReadonlySet<string>;
  /**
  Source of randomness; injected so tests are deterministic.
  */
  readonly random?: (bytes: number) => Buffer;
  /**
  The largest store file read or written; 4 MiB unless a test lowers it.
  */
  readonly maxBytes?: number;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
RELAY-30: the store as written, validated as it will be read, so no write can make it unreadable.
*/
function serialise(tokens: readonly CallerTokenEntry[]): string {
  return JSON.stringify(storeSchema.parse({ version: 1, tokens }));
}

/**
RELAY-30: refuse symlinks, devices and oversized files without reading them; a missing file is empty.
*/
function readStore(path: string, maxBytes = MAX_BYTES): readonly CallerTokenEntry[] {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      statSync(dirname(path)); // throws: a missing directory is no store, not an empty one
      return [];
    }
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error('Invalid relay caller token store.');
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    return storeSchema.parse(JSON.parse(buffer.subarray(0, count).toString('utf8'))).tokens;
  } finally {
    closeSync(fd);
  }
}

type Settings = Required<CallerTokenOptions>;

function isLive(entry: CallerTokenEntry, now: number, options: Settings): boolean {
  return options.required.has(entry.nodeId) || now - entry.mintedAt < options.ttlMs;
}

/**
RELAY-30: a complete, flushed, private file replaces the store; nothing is written in place.
*/
function replaceStore(path: string, lock: string, text: string): void {
  const temporary = join(lock, 'tokens.json');
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(fd, text, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}

/**
Runs `update` holding `<path>.lock`; a held lock is `store_busy`, never taken over.
*/
function underLock<T>(
  path: string,
  update: (lock: string) => T,
): T | { readonly problem: 'store_busy' | 'store_unavailable' } {
  const lock = `${path}.lock`;
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    const isBusy = (error as NodeJS.ErrnoException).code === 'EEXIST';
    return { problem: isBusy ? 'store_busy' : 'store_unavailable' };
  }
  try {
    return update(lock);
  } catch {
    return { problem: 'store_unavailable' };
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function mintUnderLock(
  path: string,
  lock: string,
  entry: Omit<CallerTokenEntry, 'tokenHash'>,
  options: Settings,
): MintResult {
  const stored = readStore(path, options.maxBytes);
  const live = stored.filter((each) => isLive(each, entry.mintedAt, options));
  if (live.some((each) => each.nodeId === entry.nodeId)) {
    return { problem: 'already_minted' };
  }
  if (live.length >= MAX_CALLER_TOKENS) {
    return { problem: 'store_full' };
  }
  const token = `${CALLER_TOKEN_PREFIX}${options.random(TOKEN_RANDOM_BYTES).toString('base64url')}`;
  const tokenHash = hashToken(token);
  const text = serialise([...live, { ...entry, tokenHash }]);
  if (Buffer.byteLength(text) > options.maxBytes) {
    return { problem: 'store_full' };
  }
  replaceStore(path, lock, text);
  return { token, tokenId: tokenHash.slice(0, AUDIT_HASH_CHARACTERS) };
}

/**
RELAY-31: the verdict for one request, comparing hashes in constant time.
*/
function verdictFor(
  entry: CallerTokenEntry | undefined,
  presented: string | undefined,
): CallerTokenVerdict {
  if (entry === undefined) {
    return 'unbound';
  }
  if (presented === undefined) {
    return 'caller_token_missing';
  }
  const expected = Buffer.from(entry.tokenHash, 'hex');
  const actual = Buffer.from(hashToken(presented), 'hex');
  return timingSafeEqual(expected, actual) ? 'match' : 'caller_token_invalid';
}

/**
RELAY-30, RELAY-31: the file-backed store; `path` undefined means the store is unavailable.
*/
export function fileCallerTokens(
  mode: CallerTokenMode,
  path: string | undefined,
  options: CallerTokenOptions,
): RelayCallerTokens {
  const settings: Settings = {
    ttlMs: options.ttlMs,
    required: options.required ?? new Set(),
    random: options.random ?? randomBytes,
    maxBytes: options.maxBytes ?? MAX_BYTES,
  };
  return {
    mode,
    required: settings.required,
    check(nodeId, presented, now) {
      if (nodeId === undefined) {
        return 'unbound';
      }
      let entry: CallerTokenEntry | undefined;
      try {
        if (path === undefined) {
          return 'caller_token_store_unavailable';
        }
        entry = readStore(path, settings.maxBytes).find(
          (each) => each.nodeId === nodeId && isLive(each, now, settings),
        );
      } catch {
        return 'caller_token_store_unavailable';
      }
      return verdictFor(entry, presented);
    },
    mint(nodeId, node, now) {
      return path === undefined
        ? { problem: 'store_unavailable' }
        : underLock(path, (lock) =>
            mintUnderLock(path, lock, { nodeId, node, mintedAt: now }, settings),
          );
    },
  };
}

/**
 * RELAY-32: the operator's reset of one node's binding (`vaultgate relay
 * reset-caller-token <StableID>`), for fleet hosts whose StableID outlives a
 * token. Answers whether an entry was removed; throws a message free of
 * paths and contents when the store cannot be read or locked.
 */
export function resetCallerToken(path: string, nodeId: string): 'removed' | 'absent' {
  const outcome = underLock(path, (lock): 'removed' | 'absent' => {
    const tokens = readStore(path);
    const kept = tokens.filter((entry) => entry.nodeId !== nodeId);
    if (kept.length === tokens.length) {
      return 'absent';
    }
    replaceStore(path, lock, serialise(kept));
    return 'removed';
  });
  if (outcome === 'removed' || outcome === 'absent') {
    return outcome;
  }
  throw new Error(FAILURE);
}
