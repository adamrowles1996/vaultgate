import { describe, expect, it } from 'vitest';

import { isRedactedField } from './secret-fields.ts';

describe('isRedactedField', () => {
  it('MCP-18 withholds a text field for its name or its value, and leaves every other field alone', () => {
    const token = ['ghp', '0a1b2c3d4e'.repeat(4)].join('_');
    expect(isRedactedField({ name: 'API key', kind: 'text', value: 'plain' })).toBe(true);
    expect(isRedactedField({ name: 'API key', kind: 'text', value: null })).toBe(true);
    expect(isRedactedField({ name: 'Custom Field 1', kind: 'text', value: token })).toBe(true);
    expect(isRedactedField({ name: 'Host', kind: 'text', value: 'db.example.com' })).toBe(false);
    expect(isRedactedField({ name: 'Host', kind: 'text', value: null })).toBe(false);
    expect(isRedactedField({ name: 'API key', kind: 'hidden', value: null })).toBe(false);
    expect(isRedactedField({ name: 'Token enabled', kind: 'boolean', value: 'true' })).toBe(false);
  });
});
