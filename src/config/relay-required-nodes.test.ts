import { describe, expect, it } from 'vitest';

import { unwrapOk } from '../test-support/result.ts';

import { loadConfig } from './index.ts';

const REQUIRED = {
  VAULTGATE_PUBLIC_URL: 'https://vault.example.com',
  VAULTGATE_SECRET_KEY: Buffer.alloc(32, 1).toString('base64'),
};
const ENABLED = {
  ...REQUIRED,
  VAULTGATE_RELAY_LISTEN: '100.64.0.10:8087',
  VAULTGATE_RELAY_TAGS: 'tag:sandbox',
  VAULTGATE_RELAY_COLLECTIONS: '5d0c7a1e-0000-4000-8000-00000000c001',
  VAULTGATE_RELAY_REGISTRATION_MODE: 'log-only',
};
const REQUIRED_NODES = 'VAULTGATE_RELAY_CALLER_TOKEN_REQUIRED_NODES';

describe('relay nodes listed as needing a caller token', () => {
  it('RELAY-33 lists no node by default, and an empty value is the same as none', () => {
    const none = { nodes: [], malformed: [] };
    for (const environment of [ENABLED, { ...ENABLED, [REQUIRED_NODES]: ' , ' }]) {
      const loaded = unwrapOk(loadConfig(environment));
      expect(loaded.config.relay.callerTokenRequiredNodes).toStrictEqual(none);
      expect(loaded.warnings).toStrictEqual([]);
    }
  });

  it('RELAY-33 keeps the valid entries and names a malformed one only by its position', () => {
    const loaded = unwrapOk(
      loadConfig({
        ...ENABLED,
        VAULTGATE_RELAY_CALLER_TOKEN_MODE: 'log-only',
        [REQUIRED_NODES]: 'nAbC123CNTRL, vg_rc_pasted secret,,nDeF456CNTRL,nAbC123CNTRL',
      }),
    );
    expect(loaded.config.relay.callerTokenRequiredNodes).toStrictEqual({
      nodes: ['nAbC123CNTRL', 'nDeF456CNTRL'],
      malformed: [2],
    });
    expect(loaded.warnings).toStrictEqual([
      `${REQUIRED_NODES}: entry 2 is not a Tailscale StableID and is ignored`,
    ]);
  });

  it.each([
    ['a caller token', `vg_rc_${'A1b2'.repeat(10)}xyz`],
    ['a token without its prefix', 'A1b2'.repeat(10)],
    ['a short host name', 'sandbox-1'],
    ['a lower-case word', 'gateway'],
    ['a full host name', 'sandbox.example.ts.net'],
    ['an address', '100.64.0.99'],
  ])('RELAY-33 does not take %s for a StableID, and never repeats it', (_name, text) => {
    const loaded = unwrapOk(
      loadConfig({
        ...ENABLED,
        VAULTGATE_RELAY_CALLER_TOKEN_MODE: 'enforce',
        VAULTGATE_RELAY_ALL_ITEMS: 'true',
        [REQUIRED_NODES]: `nAbC123CNTRL,${text}`,
      }),
    );
    expect(loaded.config.relay.callerTokenRequiredNodes).toStrictEqual({
      nodes: ['nAbC123CNTRL'],
      malformed: [2],
    });
    expect(loaded.warnings).toContain(
      `${REQUIRED_NODES}: entry 2 is not a Tailscale StableID and is ignored`,
    );
    expect(JSON.stringify([loaded.config.relay, loaded.warnings])).not.toContain(text);
  });

  it('RELAY-33 warns that the list has no effect in mode off, and stays quiet with no relay', () => {
    const listed = { [REQUIRED_NODES]: 'nAbC123CNTRL' };
    expect(unwrapOk(loadConfig({ ...ENABLED, ...listed })).warnings).toStrictEqual([
      `${REQUIRED_NODES} is ignored while VAULTGATE_RELAY_CALLER_TOKEN_MODE is off`,
    ]);
    const silent = unwrapOk(loadConfig({ ...REQUIRED, ...listed }));
    expect(silent.warnings.filter((warning) => warning.includes('RELAY'))).toStrictEqual([]);
  });
});
