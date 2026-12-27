import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type CallerTokenFiles, MAX_CALLER_TOKENS } from './relay-caller-token-file.ts';
import {
  DAY_MS,
  fileCallerTokens,
  type MintResult,
  resetCallerToken,
} from './relay-caller-tokens.ts';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const TTL = { ttlMs: 30 * DAY_MS };
const TOKEN_SHAPE = /^vg_rc_[\w-]{43}$/;
const FAILURE = 'Relay caller token store update failed.';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function token(result: MintResult): string {
  if (!('token' in result)) {
    throw new Error(`no token: ${result.problem}`);
  }
  return result.token;
}

/**
The file's permission bits and contents read through one descriptor, so both describe the same file.
*/
function snapshot(path: string): { readonly mode: number; readonly text: string } {
  const fd = openSync(path, 'r');
  try {
    return { mode: fstatSync(fd).mode & 0o777, text: readFileSync(fd, 'utf8') };
  } finally {
    closeSync(fd);
  }
}

function entry(nodeId: string, mintedAt = NOW): Record<string, unknown> {
  return { nodeId, node: `${nodeId}.example.ts.net`, tokenHash: sha256(nodeId), mintedAt };
}

describe('relay caller token store', () => {
  let directory: string;
  let path: string;
  let files: CallerTokenFiles;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'relay-caller-tokens-'));
    path = join(directory, 'caller-tokens.json');
    files = { store: path, marker: join(directory, 'caller-tokens.created') };
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  function seed(entries: readonly Record<string, unknown>[]): void {
    writeFileSync(path, JSON.stringify({ version: 1, tokens: entries }));
  }

  it('RELAY-30 mints once per StableID, keeping only the hash in a private file', () => {
    const store = fileCallerTokens('enforce', files, TTL);
    const minted = store.mint('n-agent', 'sandbox-1.example.ts.net', NOW);
    const value = token(minted);
    expect(value).toMatch(TOKEN_SHAPE);
    expect(minted).toStrictEqual({ token: value, tokenId: sha256(value).slice(0, 12) });
    const { mode, text } = snapshot(path);
    expect(mode).toBe(0o600);
    expect(text).not.toContain(value);
    expect(JSON.parse(text)).toStrictEqual({
      version: 1,
      tokens: [
        {
          nodeId: 'n-agent',
          node: 'sandbox-1.example.ts.net',
          tokenHash: sha256(value),
          mintedAt: NOW,
        },
      ],
    });
    expect(new Set(readdirSync(directory))).toStrictEqual(
      new Set(['caller-tokens.created', 'caller-tokens.json']),
    );
    expect(snapshot(files.marker)).toStrictEqual({ mode: 0o600, text: '' });
    expect(store.mint('n-agent', 'sandbox-1.example.ts.net', NOW + 1)).toStrictEqual({
      problem: 'already_minted',
    });
    expect(snapshot(path).text).toBe(text);
  });

  it('RELAY-30 lets the first of two concurrent minters win and refuses a held lock', () => {
    const first = fileCallerTokens('enforce', files, TTL);
    const second = fileCallerTokens('enforce', files, TTL);
    const winner = token(first.mint('n-agent', 'node', NOW));
    expect(second.mint('n-agent', 'node', NOW)).toStrictEqual({ problem: 'already_minted' });
    expect(second.check('n-agent', winner, NOW)).toBe('match');
    mkdirSync(`${path}.lock`);
    expect(second.mint('n-other', 'node', NOW)).toStrictEqual({ problem: 'store_busy' });
    expect(existsSync(`${path}.lock`)).toBe(true);
    expect(second.check('n-other', undefined, NOW)).toBe('unbound');
  });

  it('RELAY-31 tells a matching, missing and wrong token apart, and an unbound node', () => {
    const store = fileCallerTokens('log-only', files, TTL);
    expect(store.check('n-agent', undefined, NOW)).toBe('unbound');
    const value = token(store.mint('n-agent', 'node', NOW));
    expect(store.check('n-agent', value, NOW)).toBe('match');
    expect(store.check('n-agent', undefined, NOW)).toBe('caller_token_missing');
    expect(store.check('n-agent', `${value.slice(0, -1)}!`, NOW)).toBe('caller_token_invalid');
    expect(store.check('n-agent', 'short', NOW)).toBe('caller_token_invalid');
    expect(store.check('n-other', value, NOW)).toBe('unbound');
    expect(store.check(undefined, value, NOW)).toBe('unbound');
  });

  it('RELAY-30 uses the injected randomness for the token body', () => {
    const store = fileCallerTokens('enforce', files, {
      ...TTL,
      random: (n) => Buffer.alloc(n, 0xff),
    });
    expect(token(store.mint('n-agent', 'node', NOW))).toBe(`vg_rc_${'_'.repeat(42)}8`);
  });

  it('RELAY-30 lets a binding lapse after its lifetime and prunes lapsed entries on the next mint', () => {
    seed([entry('n-old', NOW - 31 * DAY_MS), entry('n-live', NOW - DAY_MS)]);
    const store = fileCallerTokens('enforce', files, TTL);
    expect(store.check('n-old', undefined, NOW)).toBe('unbound');
    expect(store.check('n-live', undefined, NOW)).toBe('caller_token_missing');
    token(store.mint('n-new', 'node', NOW));
    const stored = JSON.parse(readFileSync(path, 'utf8')) as { tokens: { nodeId: string }[] };
    expect(stored.tokens.map((each) => each.nodeId)).toStrictEqual(['n-live', 'n-new']);
  });

  it('RELAY-30 refuses to grow past its entry limit', () => {
    seed(Array.from({ length: MAX_CALLER_TOKENS }, (_, index) => entry(`n-${String(index)}`)));
    const store = fileCallerTokens('enforce', files, TTL);
    expect(store.mint('n-agent', 'node', NOW)).toStrictEqual({ problem: 'store_full' });
    expect(store.check('n-agent', undefined, NOW)).toBe('unbound');
  });

  it('RELAY-30 never writes a store it could not read back: too large or a malformed entry', () => {
    seed([entry('n-live')]);
    const before = readFileSync(path, 'utf8');
    const small = fileCallerTokens('enforce', files, { ...TTL, maxBytes: before.length + 20 });
    expect(small.mint('n-agent', 'node', NOW)).toStrictEqual({ problem: 'store_full' });
    const store = fileCallerTokens('enforce', files, TTL);
    expect(store.mint('n-agent', 'x'.repeat(254), NOW)).toStrictEqual({
      problem: 'store_unavailable',
    });
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(store.check('n-live', undefined, NOW)).toBe('caller_token_missing');
  });

  it('RELAY-31 serves a first start, before any token exists, and refuses nobody', () => {
    const store = fileCallerTokens('enforce', files, TTL);
    expect(store.check('n-agent', undefined, NOW)).toBe('unbound');
    expect(readdirSync(directory)).toStrictEqual([]);
    const value = token(store.mint('n-agent', 'node', NOW));
    expect(store.check('n-agent', value, NOW)).toBe('match');
    expect(store.check('n-other', undefined, NOW)).toBe('unbound');
  });

  it('RELAY-31 refuses every node once a written store is gone, until it is restored', () => {
    const store = fileCallerTokens('enforce', files, TTL);
    const value = token(store.mint('n-agent', 'node', NOW));
    const saved = readFileSync(path, 'utf8');
    rmSync(path);
    for (const presented of [undefined, value]) {
      expect(store.check('n-agent', presented, NOW)).toBe('caller_token_store_unavailable');
    }
    expect(store.check('n-other', undefined, NOW)).toBe('caller_token_store_unavailable');
    expect(store.mint('n-agent', 'node', NOW)).toStrictEqual({ problem: 'store_unavailable' });
    expect(() => resetCallerToken(files, 'n-agent')).toThrow(FAILURE);
    expect(readdirSync(directory)).toStrictEqual(['caller-tokens.created']);
    writeFileSync(path, saved);
    expect(store.check('n-agent', value, NOW)).toBe('match');
    // The operator's way to begin again: with the marker gone too, it is a first start.
    rmSync(path);
    rmSync(files.marker);
    expect(store.check('n-agent', undefined, NOW)).toBe('unbound');
    token(store.mint('n-agent', 'node', NOW));
  });

  it('RELAY-31 reports a missing directory as unavailable, for the store or its marker', () => {
    const folder = join(directory, 'data');
    for (const [store, marker] of [
      [join(folder, 'tokens.json'), files.marker],
      [path, join(folder, 'tokens.created')],
    ] as const) {
      const tokens = fileCallerTokens('enforce', { store, marker }, TTL);
      expect(tokens.check('n-agent', undefined, NOW)).toBe('caller_token_store_unavailable');
      expect(tokens.mint('n-agent', 'node', NOW)).toStrictEqual({ problem: 'store_unavailable' });
      mkdirSync(folder);
      expect(tokens.check('n-agent', undefined, NOW)).toBe('unbound');
      rmSync(folder, { recursive: true });
    }
  });

  it('RELAY-31 reports a marker it cannot look for or leave as unavailable', () => {
    writeFileSync(join(directory, 'file'), '');
    const lost = { store: path, marker: join(directory, 'file', 'tokens.created') };
    const tokens = fileCallerTokens('enforce', lost, TTL);
    expect(tokens.check('n-agent', undefined, NOW)).toBe('caller_token_store_unavailable');
    seed([entry('n-live')]);
    const before = readFileSync(path, 'utf8');
    expect(tokens.mint('n-agent', 'node', NOW)).toStrictEqual({ problem: 'store_unavailable' });
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it('RELAY-31 reports a corrupt, duplicated, oversized, linked or missing store as unavailable', () => {
    const target = join(directory, 'real.json');
    writeFileSync(target, JSON.stringify({ version: 1, tokens: [entry('n-agent')] }));
    const cases: readonly (() => void)[] = [
      () => {
        writeFileSync(path, '{not json');
      },
      () => {
        seed([entry('n-agent'), entry('n-agent')]);
      },
      () => {
        writeFileSync(path, ' '.repeat(4 * 1024 * 1024 + 1));
      },
      () => {
        symlinkSync(target, path);
      },
      () => {
        mkdirSync(path);
      },
    ];
    for (const arrange of cases) {
      rmSync(path, { recursive: true, force: true });
      arrange();
      const store = fileCallerTokens('enforce', files, TTL);
      expect(store.check('n-agent', 'anything', NOW)).toBe('caller_token_store_unavailable');
      expect(store.mint('n-agent', 'node', NOW)).toStrictEqual({ problem: 'store_unavailable' });
      expect(existsSync(`${path}.lock`)).toBe(false);
    }
    expect(readFileSync(target, 'utf8')).toContain('n-agent');
    const unset = fileCallerTokens('enforce', undefined, TTL);
    expect(unset.check('n-agent', 'anything', NOW)).toBe('caller_token_store_unavailable');
    expect(unset.mint('n-agent', 'node', NOW)).toStrictEqual({ problem: 'store_unavailable' });
    const orphan = fileCallerTokens(
      'enforce',
      { ...files, store: join(directory, 'missing', 'tokens.json') },
      TTL,
    );
    expect(orphan.mint('n-agent', 'node', NOW)).toStrictEqual({ problem: 'store_unavailable' });
  });

  it('RELAY-32 resets one StableID, keeping every other binding', () => {
    const store = fileCallerTokens('enforce', files, TTL);
    const kept = token(store.mint('n-kept', 'node', NOW));
    token(store.mint('n-reset', 'node', NOW));
    expect(resetCallerToken(files, 'n-reset')).toBe('removed');
    expect(resetCallerToken(files, 'n-reset')).toBe('absent');
    expect(store.check('n-reset', undefined, NOW)).toBe('unbound');
    expect(store.check('n-kept', kept, NOW)).toBe('match');
    expect(snapshot(path).mode).toBe(0o600);
    token(store.mint('n-reset', 'node', NOW));
  });

  it('RELAY-32 creates nothing when resetting an absent store and fails without detail', () => {
    expect(resetCallerToken(files, 'n-agent')).toBe('absent');
    expect(readdirSync(directory)).toStrictEqual([]);
    writeFileSync(path, '{"private":"contents"}');
    expect(() => resetCallerToken(files, 'n-agent')).toThrow(FAILURE);
    mkdirSync(`${path}.lock`);
    expect(() => resetCallerToken(files, 'n-agent')).toThrow(FAILURE);
  });
});
