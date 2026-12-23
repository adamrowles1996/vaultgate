import { describe, expect, it } from 'vitest';

import { validateSnapshot } from './validate.ts';

const entry = { nodeId: 'nStableID', sessionId: 'host:run', expiresAt: 1000, access: 'full' };
const manifest = (registrations: unknown = [entry]) =>
  JSON.stringify({ version: 1, registrations });

describe('root publisher validation', () => {
  it('uses the consumer schema and emits only the full-access snapshot', () => {
    const full = Buffer.from(manifest());
    const empty = Buffer.from(manifest([]));
    expect(validateSnapshot(full)).toBe(manifest());
    expect(validateSnapshot(empty)).toBe(manifest([]));
  });

  it.each([
    { ...entry, nodeId: '' },
    { ...entry, nodeId: 'n'.repeat(129) },
    { ...entry, sessionId: '' },
    { ...entry, sessionId: 's'.repeat(257) },
    { ...entry, expiresAt: 0 },
    { ...entry, expiresAt: 1.5 },
    { ...entry, expiresAt: '1000' },
    { ...entry, expiresAt: Number.MAX_SAFE_INTEGER + 1 },
    { ...entry, access: 'scoped', collections: [], items: [], mcpScopes: [] },
    { ...entry, access: undefined },
    { ...entry, secret: 'must never publish' },
  ])('rejects malformed or non-full record %#', (record) => {
    expect(() => validateSnapshot(Buffer.from(manifest([record])))).toThrow();
  });

  it('rejects duplicates, excess records, unknown keys, versions and malformed bytes', () => {
    for (const text of [
      manifest([entry, entry]),
      manifest(Array.from({ length: 1001 }, (_, index) => ({ ...entry, nodeId: `n${index}` }))),
      JSON.stringify({ version: 1, registrations: [], private: {} }),
      JSON.stringify({ version: 2, registrations: [] }),
      '{}',
      '{',
      ' '.repeat(1024 * 1024 + 1),
    ])
      expect(() => validateSnapshot(Buffer.from(text))).toThrow();
    expect(() => validateSnapshot(Buffer.from([0xff]))).toThrow();
  });
});
