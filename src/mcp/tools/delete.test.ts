import { describe, expect, it } from 'vitest';

import { SCOPES } from '../../scopes/registry.ts';
import { InMemoryVaultClient } from '../../test-support/in-memory-vault-client.ts';
import { callTool } from '../../test-support/mcp-client.ts';
import { failureCode, runOk } from '../../test-support/run-tool.ts';
import { createTestApp, testConfig } from '../../test-support/test-app.ts';
import { VaultError } from '../../vault/client.ts';

import { toolDeleteTrashedItem } from './delete.ts';

const TRASHED = { item_id: 'item-trashed', name: 'Old Login' };
const SHARED = { item_id: 'item-login', name: 'Example Login' };
const WRITABLE = { writeOrganizations: ['org-acme'] };

async function isStored(vault: InMemoryVaultClient, id: string): Promise<boolean> {
  const item = await vault.getItem(id);
  return item.ok;
}

async function sharedItemInTrash(): Promise<{ vault: InMemoryVaultClient; name: string }> {
  const vault = new InMemoryVaultClient();
  await vault.trashItem(SHARED.item_id);
  const item = await vault.getItem(SHARED.item_id);
  return { vault, name: item.ok ? item.value.name : '' };
}

describe('delete_trashed_item', () => {
  it('MCP-26 deletes the trashed item named by id and name, and only that one', async () => {
    const vault = new InMemoryVaultClient();
    const output = await runOk(toolDeleteTrashedItem, vault, TRASHED);
    expect(output).toStrictEqual({ item_id: 'item-trashed', deleted: true });
    expect(await isStored(vault, 'item-trashed')).toBe(false);
    expect(await isStored(vault, 'item-note')).toBe(true);
    expect(await failureCode(toolDeleteTrashedItem, vault, TRASHED)).toBe('not_found');
  });

  it.each([
    ['an item that is not in the trash', { item_id: 'item-note', name: 'Recovery Codes' }],
    ['an item that is not in the trash, whatever the name', { item_id: 'item-note', name: 'x' }],
  ])('MCP-26 refuses %s', async (_name, input) => {
    const vault = new InMemoryVaultClient();
    expect(await failureCode(toolDeleteTrashedItem, vault, input)).toBe('item_not_in_trash');
    expect(await isStored(vault, 'item-note')).toBe(true);
  });

  it.each(['old login', 'Old Login ', 'Old', 'Recovery Codes'])(
    'MCP-26 refuses the name %j, which is not exactly the one the item has',
    async (name) => {
      const vault = new InMemoryVaultClient();
      const input = { ...TRASHED, name };
      expect(await failureCode(toolDeleteTrashedItem, vault, input)).toBe('name_mismatch');
      expect(await isStored(vault, 'item-trashed')).toBe(true);
    },
  );

  it("MCP-26 deletes an organisation's item only when the operator lists the organisation", async () => {
    const { vault, name } = await sharedItemInTrash();
    const input = { ...SHARED, name };
    expect(await failureCode(toolDeleteTrashedItem, vault, input)).toBe('policy_denied');
    expect(await isStored(vault, SHARED.item_id)).toBe(true);
    await runOk(toolDeleteTrashedItem, vault, input, WRITABLE);
    expect(await isStored(vault, SHARED.item_id)).toBe(false);
  });

  it('MCP-26 treats an answer for another id as no item', async () => {
    const vault = new InMemoryVaultClient();
    const trashed = await vault.getItem('item-trashed');
    vault.getItem = (): ReturnType<InMemoryVaultClient['getItem']> => Promise.resolve(trashed);
    const input = { ...TRASHED, item_id: 'Old Login' };
    expect(await failureCode(toolDeleteTrashedItem, vault, input)).toBe('not_found');
    expect(vault.storedSecrets('item-trashed')).toBeDefined();
  });

  it('MCP-26 syncs first, so an item restored elsewhere is not deleted', async () => {
    const vault = new InMemoryVaultClient();
    const trashed = await vault.getItem('item-trashed');
    let isSynced = false;
    vault.sync = (): ReturnType<InMemoryVaultClient['sync']> => {
      isSynced = true;
      return Promise.resolve({ ok: true, value: undefined });
    };
    vault.getItem = (): ReturnType<InMemoryVaultClient['getItem']> =>
      Promise.resolve(
        isSynced && trashed.ok
          ? { ok: true, value: { ...trashed.value, deletedDate: null } }
          : trashed,
      );
    expect(await failureCode(toolDeleteTrashedItem, vault, TRASHED)).toBe('item_not_in_trash');
    expect(vault.storedSecrets('item-trashed')).toBeDefined();
  });

  it('MCP-26 deletes nothing when the sync fails, and passes a failed delete through', async () => {
    const vault = new InMemoryVaultClient();
    const down = { ok: false, error: new VaultError('vault_unavailable', 'down') } as const;
    vault.deleteItem = (): ReturnType<InMemoryVaultClient['deleteItem']> => Promise.resolve(down);
    expect(await failureCode(toolDeleteTrashedItem, vault, TRASHED)).toBe('vault_unavailable');
    vault.deleteItem = (): never => {
      throw new Error('deleted without a sync');
    };
    vault.sync = (): ReturnType<InMemoryVaultClient['sync']> => Promise.resolve(down);
    expect(await failureCode(toolDeleteTrashedItem, vault, TRASHED)).toBe('vault_unavailable');
  });

  it('MCP-26 does not exist unless the operator enables it, even for a token with every scope', async () => {
    const { app, verifier, vault } = createTestApp();
    const token = verifier.issue({ scopes: [...SCOPES] });
    const outcome = await callTool(app, 'delete_trashed_item', TRASHED, { token });
    expect(outcome.structuredContent).not.toMatchObject({ deleted: true });
    expect(await isStored(vault, 'item-trashed')).toBe(true);
  });

  it('MCP-13 audits every delete and every refusal with the item id, never the name', async () => {
    const config = testConfig({ VAULTGATE_ENABLE_PERMANENT_DELETE: 'true' });
    const { app, verifier, audit } = createTestApp({ config });
    const token = verifier.issue({ scopes: [...SCOPES] });
    await callTool(app, 'delete_trashed_item', { ...TRASHED, name: 'wrong' }, { token });
    await callTool(app, 'delete_trashed_item', TRASHED, { token });
    expect(audit.events.map((event) => [event.action, event.outcome, event.itemId])).toStrictEqual([
      ['delete_trashed_item', 'error:name_mismatch', 'item-trashed'],
      ['delete_trashed_item', 'ok', 'item-trashed'],
    ]);
    expect(JSON.stringify(audit.events)).not.toContain(TRASHED.name);
  });
});
