import { describe, expect, it } from 'vitest';

import { unwrapOk } from '../test-support/result.ts';

import { loadConfig } from './index.ts';

describe('mint registry configuration', () => {
  it('RELAY-24 accepts only an absolute optional mint registry path', () => {
    const required = {
      VAULTGATE_PUBLIC_URL: 'https://vault.example.com',
      VAULTGATE_SECRET_KEY: Buffer.alloc(32, 1).toString('base64'),
    };
    const valid = loadConfig({
      ...required,
      VAULTGATE_MINT_REGISTRY_FILE: '/etc/vaultgate/mint.json',
    });
    expect(unwrapOk(valid).config.mintRegistryFile).toBe('/etc/vaultgate/mint.json');
    const invalid = loadConfig({ ...required, VAULTGATE_MINT_REGISTRY_FILE: 'relative.json' });
    expect(invalid.ok).toBe(false);
  });
});
