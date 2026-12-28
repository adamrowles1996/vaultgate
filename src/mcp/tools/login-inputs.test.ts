import { describe, expect, it } from 'vitest';

import { SCOPES } from '../../scopes/registry.ts';
import { InMemoryVaultClient } from '../../test-support/in-memory-vault-client.ts';
import { callTool } from '../../test-support/mcp-client.ts';
import { failureCode, runOk } from '../../test-support/run-tool.ts';
import { createTestApp } from '../../test-support/test-app.ts';
import { VaultError } from '../../vault/client.ts';
import { requiredScopes } from '../scopes.ts';

import { toolCreateItem, toolUpdateItem } from './write.ts';

// Synthetic: base32 characters only, used nowhere.
const SEED = 'A2B3C4D5E6F7A2B3C4D5';
const ADDRESS = `otpauth://totp/Example:bob?secret=${SEED}&issuer=Example`;
const LOGIN = { type: 'login', name: 'Fresh' };

describe('MCP-24 one-time-code seeds', () => {
  it('MCP-24 create_item stores the seed beside a generated password and returns neither', async () => {
    const vault = new InMemoryVaultClient();
    const input = { ...LOGIN, generate_password: true, totp: SEED };
    const output = await runOk(toolCreateItem, vault, input);
    expect(output['item']).toMatchObject({ login: { has_password: true, has_totp: true } });
    expect(vault.storedSecrets('item-new-1')?.totpSeed).toBe(SEED);
    expect(JSON.stringify(output)).not.toContain(SEED);
  });

  it('MCP-24 update_item gives a login without a seed one, and leaves the rest of it alone', async () => {
    const vault = new InMemoryVaultClient();
    await runOk(toolCreateItem, vault, { ...LOGIN, password: 'given-pw' });
    const output = await runOk(toolUpdateItem, vault, { item_id: 'item-new-1', totp: ADDRESS });
    expect(output['item']).toMatchObject({ login: { has_password: true, has_totp: true } });
    expect(vault.storedSecrets('item-new-1')).toStrictEqual({
      password: 'given-pw',
      totpSeed: ADDRESS,
    });
    expect(JSON.stringify(output)).not.toContain(SEED);
  });

  it('MCP-24 never replaces a seed unless the call says so', async () => {
    const vault = new InMemoryVaultClient();
    const before = vault.storedSecrets('item-login');
    const input = { item_id: 'item-login', name: 'Renamed', totp: SEED };
    expect(await failureCode(toolUpdateItem, vault, input)).toBe('totp_already_set');
    expect(await failureCode(toolUpdateItem, vault, { ...input, replace_totp: false })).toBe(
      'totp_already_set',
    );
    expect(vault.storedSecrets('item-login')).toStrictEqual(before);
    await runOk(toolUpdateItem, vault, { ...input, replace_totp: true });
    expect(vault.storedSecrets('item-login')).toStrictEqual({ ...before, totpSeed: SEED });
  });

  it('MCP-24 syncs before it looks for a seed, and writes nothing when the sync fails', async () => {
    const vault = new InMemoryVaultClient();
    await runOk(toolCreateItem, vault, LOGIN);
    const sync = vault.sync.bind(vault);
    vault.sync = async (): ReturnType<InMemoryVaultClient['sync']> => {
      // Another client set this one; until the sync only the server knows.
      await vault.updateItem('item-new-1', { login: { totp: ADDRESS } });
      return sync();
    };
    const input = { item_id: 'item-new-1', totp: SEED };
    expect(await failureCode(toolUpdateItem, vault, input)).toBe('totp_already_set');
    expect(vault.storedSecrets('item-new-1')?.totpSeed).toBe(ADDRESS);
    vault.sync = (): ReturnType<InMemoryVaultClient['sync']> =>
      Promise.resolve({ ok: false, error: new VaultError('vault_unavailable', 'down') });
    const forced = { ...input, replace_totp: true };
    expect(await failureCode(toolUpdateItem, vault, forced)).toBe('vault_unavailable');
    expect(vault.storedSecrets('item-new-1')?.totpSeed).toBe(ADDRESS);
  });

  it.each([
    ['a base32 key', SEED],
    ['a key in lower-case groups', 'a2b3 c4d5-e6f7 a2b3'],
    ['a padded key', `${SEED}=`],
    ['an otpauth address', ADDRESS],
    ['a Steam key', 'steam://A2B3C4D5'],
  ])('MCP-24 accepts %s', (_name, totp) => {
    expect(toolCreateItem.inputSchema.safeParse({ ...LOGIN, totp }).success).toBe(true);
  });

  it.each([
    ['an empty value', ''],
    ['a current code', '123456'],
    ['a key that is too short', 'A2B3C4D5'],
    ['a counter-based address', `otpauth://hotp/Example:bob?secret=${SEED}&counter=1`],
    ['an address with no key', 'otpauth://totp/Example:bob?issuer=Example'],
    ['an address that is not one', 'otpauth://'],
  ])('MCP-24 refuses %s without repeating it', (_name, totp) => {
    const parsed = toolUpdateItem.inputSchema.safeParse({ item_id: 'item-login', totp });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.message)).toStrictEqual([
      'must be a base32 key or an otpauth://totp address',
    ]);
  });

  it('MCP-24 refuses a seed for an item that is not a login, and writes nothing', async () => {
    const vault = new InMemoryVaultClient();
    const note = { type: 'secureNote', name: 'Note', totp: SEED };
    expect(await failureCode(toolCreateItem, vault, note)).toBe('conflicting_arguments');
    expect(vault.storedSecrets('item-new-1')).toBeUndefined();
    const before = vault.storedSecrets('item-note');
    const update = { item_id: 'item-note', name: 'Renamed', totp: SEED };
    expect(await failureCode(toolUpdateItem, vault, update)).toBe('conflicting_arguments');
    expect(vault.storedSecrets('item-note')).toStrictEqual(before);
    const missing = { item_id: 'item-missing', totp: SEED };
    expect(await failureCode(toolUpdateItem, vault, missing)).toBe('not_found');
  });

  it('MCP-24 needs vault:reveal as well as vault:write', () => {
    const both = ['vault:write', 'vault:reveal'];
    expect(requiredScopes('create_item', { ...LOGIN, totp: SEED }).scopes).toStrictEqual(both);
    expect(requiredScopes('update_item', { item_id: 'x', totp: SEED }).scopes).toStrictEqual(both);
    expect(requiredScopes('update_item', { item_id: 'x', totp: 7 }).scopes).toStrictEqual([
      'vault:write',
    ]);
  });

  it('MCP-10 keeps the seed out of the reply and the audit trail, accepted or refused', async () => {
    const { app, verifier, audit } = createTestApp();
    const token = verifier.issue({ scopes: [...SCOPES] });
    const replies = [
      await callTool(
        app,
        'update_item',
        { item_id: 'item-login', totp: SEED, replace_totp: true },
        { token },
      ),
      await callTool(app, 'update_item', { item_id: 'item-login', totp: SEED }, { token }),
      await callTool(app, 'update_item', { item_id: 'item-note', totp: SEED }, { token }),
      await callTool(app, 'create_item', { ...LOGIN, totp: `${SEED}!` }, { token }),
    ];
    expect(replies.map((reply) => reply.isError)).toStrictEqual([false, true, true, true]);
    expect(replies.filter((reply) => reply.text.includes(SEED))).toStrictEqual([]);
    expect(JSON.stringify(audit.events)).not.toContain(SEED);
  });
});
