/**
 * RELAY-30, RELAY-31: the caller token store on disk. It is one JSON file,
 * replaced whole under an exclusive lock. The first write also leaves an
 * empty marker file in the data directory, and start-up puts back one that is
 * missing. No store and no marker is a first start, so the store reads as
 * empty; no store beside a marker means the store was lost, which must never
 * read as "no node has a token".
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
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

export const MAX_BYTES = 4 * 1024 * 1024;
export const MAX_CALLER_TOKENS = 10_000;
const MAX_NODE_NAME_LENGTH = 253;
const MAX_NODE_ID_LENGTH = 128;
const LOST = 'The relay caller token store is missing.';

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

export type CallerTokenEntry = z.output<typeof entrySchema>;

/**
RELAY-31: where the store lives, and the marker that says one has been written.
*/
export interface CallerTokenFiles {
  readonly store: string;
  readonly marker: string;
  /**
  A store is known to have been written, whatever became of the marker.
  */
  readonly wasWritten?: boolean;
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code;
}

/**
RELAY-31: throws unless the missing store means that no token was ever minted.
*/
function requireFirstStart({ store, marker, wasWritten }: CallerTokenFiles): void {
  if (wasWritten === true) {
    throw new Error(LOST);
  }
  // A missing directory throws here: it is no store, not an empty one.
  statSync(dirname(store));
  statSync(dirname(marker));
  try {
    lstatSync(marker);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return;
    }
    throw error;
  }
  throw new Error(LOST);
}

function leaveMarker(marker: string): void {
  try {
    closeSync(openSync(marker, 'wx', 0o600));
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) {
      throw error;
    }
  }
}

/**
 * RELAY-31: at start-up, a store that is there or a token the audit trail
 * says was issued means a store has been written, so a missing marker is put
 * back. A marker that cannot be left does not stop start-up: what was learnt
 * holds for as long as the process runs.
 */
export function settleMarker(files: CallerTokenFiles, wasIssued: boolean): CallerTokenFiles {
  const isWritten = wasIssued || existsSync(files.store);
  if (isWritten) {
    try {
      leaveMarker(files.marker);
    } catch {
      // `wasWritten` below refuses in its place.
    }
  }
  return { ...files, wasWritten: isWritten };
}

/**
RELAY-30: the store as written, validated as it will be read, so no write can make it unreadable.
*/
export function serialise(tokens: readonly CallerTokenEntry[]): string {
  return JSON.stringify(storeSchema.parse({ version: 1, tokens }));
}

/**
RELAY-30: refuse symlinks, devices and oversized files without reading them; a store never written is empty.
*/
export function readStore(
  files: CallerTokenFiles,
  maxBytes = MAX_BYTES,
): readonly CallerTokenEntry[] {
  let fd: number;
  try {
    fd = openSync(files.store, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      requireFirstStart(files);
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

/**
RELAY-30: a complete, flushed, private file replaces the store; nothing is written in place.
*/
export function replaceStore(files: CallerTokenFiles, lock: string, text: string): void {
  const temporary = join(lock, 'tokens.json');
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(fd, text, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // Before the rename, so no moment has a store that could vanish unnoticed.
  leaveMarker(files.marker);
  renameSync(temporary, files.store);
}

/**
Runs `update` holding `<store>.lock`; a held lock is `store_busy`, never taken over.
*/
export function underLock<T>(
  { store }: CallerTokenFiles,
  update: (lock: string) => T,
): T | { readonly problem: 'store_busy' | 'store_unavailable' } {
  const lock = `${store}.lock`;
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    const isBusy = hasCode(error, 'EEXIST');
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
