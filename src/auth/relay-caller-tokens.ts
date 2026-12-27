/**
 * RELAY-30 to RELAY-32: per-node caller tokens for the credential relay. The
 * first process on a node to ask is handed one token, bound to the node's
 * StableID; only its SHA-256 is kept. The token is an extra factor on top of
 * the tailnet identity, never an identity of its own and never a
 * registration (RELAY-19). The store is one JSON file, re-read on every
 * check, written only under an exclusive lock by atomic rename, so no
 * database migration is involved and rolling the binary back costs nothing.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import {
  type CallerTokenEntry,
  type CallerTokenFiles,
  MAX_BYTES,
  MAX_CALLER_TOKENS,
  readStore,
  replaceStore,
  serialise,
  settleMarker,
  underLock,
} from './relay-caller-token-file.ts';

/**
RELAY-30: the recognisable prefix leak scanners (and the repository's gitleaks rule) look for.
*/
export const CALLER_TOKEN_PREFIX = 'vg_rc_';
const TOKEN_RANDOM_BYTES = 32;
const AUDIT_HASH_CHARACTERS = 12;
export const DAY_MS = 86_400_000;
const FAILURE = 'Relay caller token store update failed.';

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
  /**
  RELAY-31: whether a token is on record as issued; asked at most once, with neither file there.
  */
  readonly wasIssued?: () => boolean;
  /**
  RELAY-31: hears what start-up could not check, or a marker it could not leave.
  */
  readonly onDoubt?: (error: unknown) => void;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

type Settings = Required<Omit<CallerTokenOptions, 'wasIssued' | 'onDoubt'>>;

function isLive(entry: CallerTokenEntry, now: number, options: Settings): boolean {
  return options.required.has(entry.nodeId) || now - entry.mintedAt < options.ttlMs;
}

function mintUnderLock(
  files: CallerTokenFiles,
  lock: string,
  entry: Omit<CallerTokenEntry, 'tokenHash'>,
  options: Settings,
): MintResult {
  const stored = readStore(files, options.maxBytes);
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
  replaceStore(files, lock, text);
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
RELAY-30, RELAY-31: the file-backed store; `paths` undefined means the store is unavailable.
*/
export function fileCallerTokens(
  mode: CallerTokenMode,
  paths: CallerTokenFiles | undefined,
  options: CallerTokenOptions,
): RelayCallerTokens {
  const files =
    mode === 'off' || paths === undefined
      ? paths
      : settleMarker(
          paths,
          options.wasIssued ?? ((): boolean => false),
          options.onDoubt ?? ((): void => undefined),
        );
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
        if (files === undefined) {
          return 'caller_token_store_unavailable';
        }
        entry = readStore(files, settings.maxBytes).find(
          (each) => each.nodeId === nodeId && isLive(each, now, settings),
        );
      } catch {
        return 'caller_token_store_unavailable';
      }
      return verdictFor(entry, presented);
    },
    mint(nodeId, node, now) {
      return files === undefined
        ? { problem: 'store_unavailable' }
        : underLock(files, (lock) =>
            mintUnderLock(files, lock, { nodeId, node, mintedAt: now }, settings),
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
export function resetCallerToken(files: CallerTokenFiles, nodeId: string): 'removed' | 'absent' {
  const outcome = underLock(files, (lock): 'removed' | 'absent' => {
    const tokens = readStore(files);
    const kept = tokens.filter((entry) => entry.nodeId !== nodeId);
    if (kept.length === tokens.length) {
      return 'absent';
    }
    replaceStore(files, lock, serialise(kept));
    return 'removed';
  });
  if (outcome === 'removed' || outcome === 'absent') {
    return outcome;
  }
  throw new Error(FAILURE);
}
