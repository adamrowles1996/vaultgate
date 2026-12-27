import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type CallerTokenMode,
  DAY_MS,
  fileCallerTokens,
  type RelayCallerTokens,
} from './relay-caller-tokens.ts';

import type { CallerTokenFiles } from './relay-caller-token-file.ts';

const EMPTY = '{"version":1,"tokens":[]}';
const LOST = 'caller_token_store_unavailable';

describe('relay caller token store at start-up', () => {
  let directory: string;
  let files: CallerTokenFiles;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'relay-caller-token-file-'));
    files = { store: join(directory, 'tokens.json'), marker: join(directory, 'tokens.created') };
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  /**
  A process starting now, with what the audit trail says about past tokens.
  */
  function start(wasIssued: boolean, mode: CallerTokenMode = 'enforce'): RelayCallerTokens {
    return fileCallerTokens(mode, files, { ttlMs: 30 * DAY_MS, wasIssued: () => wasIssued });
  }

  it('RELAY-31 serves a first start, when no token is on record, and leaves nothing behind', () => {
    const tokens = start(false);
    expect(tokens.check('n-agent', undefined, 0)).toBe('unbound');
    expect(readdirSync(directory)).toStrictEqual([]);
    expect(tokens.mint('n-agent', 'node', 0)).toHaveProperty('token');
  });

  it('RELAY-31 refuses after a restore of the database alone, until a store is put in place', () => {
    const tokens = start(true);
    expect(tokens.check('n-agent', undefined, 0)).toBe(LOST);
    expect(tokens.mint('n-agent', 'node', 0)).toStrictEqual({ problem: 'store_unavailable' });
    expect(readdirSync(directory)).toStrictEqual(['tokens.created']);
    // The marker holds once the audit trail has outlived its record.
    expect(start(false).check('n-agent', undefined, 0)).toBe(LOST);
    // The operator's way to begin again: an empty store, which is not a missing one.
    writeFileSync(files.store, EMPTY);
    expect(tokens.check('n-agent', undefined, 0)).toBe('unbound');
    expect(tokens.mint('n-agent', 'node', 0)).toHaveProperty('token');
  });

  it('RELAY-31 puts back the marker of a store that has none, so losing it later is noticed', () => {
    writeFileSync(files.store, EMPTY);
    expect(start(false).check('n-agent', undefined, 0)).toBe('unbound');
    expect(existsSync(files.marker)).toBe(true);
    rmSync(files.store);
    expect(start(false).check('n-agent', undefined, 0)).toBe(LOST);
  });

  it('RELAY-31 still refuses when the marker cannot be left, and start-up goes on', () => {
    files = { ...files, marker: join(directory, 'missing', 'tokens.created') };
    const tokens = start(true);
    mkdirSync(join(directory, 'missing'));
    expect(tokens.check('n-agent', undefined, 0)).toBe(LOST);
  });

  it('RELAY-31 leaves no marker for a store path it cannot check, so correcting it is enough', () => {
    const good = files;
    writeFileSync(join(directory, 'file'), '');
    files = { ...good, store: join(directory, 'file', 'tokens.json') };
    expect(start(false).check('n-agent', undefined, 0)).toBe(LOST);
    expect(existsSync(good.marker)).toBe(false);
    files = good;
    expect(start(false).check('n-agent', undefined, 0)).toBe('unbound');
  });

  it('RELAY-31 takes a marker that is a dangling link for a marker', () => {
    symlinkSync(join(directory, 'nowhere'), files.marker);
    expect(start(false).check('n-agent', undefined, 0)).toBe(LOST);
  });

  it('RELAY-31 remembers a mint, or a store it read, when both files go while it runs', () => {
    const minter = start(false);
    const reader = start(false);
    expect(minter.mint('n-agent', 'node', 0)).toHaveProperty('token');
    expect(reader.check('n-other', undefined, 0)).toBe('unbound');
    rmSync(files.store);
    rmSync(files.marker);
    for (const tokens of [minter, reader]) {
      expect(tokens.check('n-agent', undefined, 0)).toBe(LOST);
      expect(tokens.mint('n-other', 'node', 0)).toStrictEqual({ problem: 'store_unavailable' });
    }
  });

  it('RELAY-31 asks the audit trail only with both files gone, and takes a failure for a yes', () => {
    const wasIssued = vi.fn((): boolean => {
      throw new Error('database disk image is malformed');
    });
    const onDoubt = vi.fn();
    const options = { ttlMs: DAY_MS, wasIssued, onDoubt };
    writeFileSync(files.store, EMPTY);
    expect(fileCallerTokens('enforce', files, options).check('n-agent', undefined, 0)).toBe(
      'unbound',
    );
    rmSync(files.store);
    expect(fileCallerTokens('enforce', files, options).check('n-agent', undefined, 0)).toBe(LOST);
    expect(wasIssued).not.toHaveBeenCalled();
    rmSync(files.marker);
    expect(fileCallerTokens('enforce', files, options).check('n-agent', undefined, 0)).toBe(LOST);
    expect(wasIssued).toHaveBeenCalledOnce();
    expect(onDoubt).toHaveBeenCalledOnce();
    // A doubt lasts until the next start; only an answer is written down.
    expect(readdirSync(directory)).toStrictEqual([]);
    expect(start(false).check('n-agent', undefined, 0)).toBe('unbound');
  });

  it('RELAY-32 asks nothing and touches nothing in mode off', () => {
    writeFileSync(files.store, EMPTY);
    const wasIssued = vi.fn(() => true);
    fileCallerTokens('off', files, { ttlMs: DAY_MS, wasIssued });
    expect(wasIssued).not.toHaveBeenCalled();
    expect(readdirSync(directory)).toStrictEqual(['tokens.json']);
  });
});
