import { describe, expect, it } from 'vitest';

import { SCOPES } from '../../scopes/registry.ts';
import { InMemoryVaultClient } from '../../test-support/in-memory-vault-client.ts';
import { callTool } from '../../test-support/mcp-client.ts';
import { failureCode, runOk } from '../../test-support/run-tool.ts';
import { createTestApp, testConfig } from '../../test-support/test-app.ts';
import { CANARIES, CANARY, FIXTURE_ITEMS } from '../../test-support/vault-fixture.ts';
import { VaultError } from '../../vault/client.ts';

import { toolAddItemToCollection, toolMoveItemToCollection } from './organization.ts';
import { toolCreateItem } from './write.ts';

const WRITABLE = { writeOrganizations: ['org-acme'] };
const ELSEWHERE = { writeOrganizations: ['org-other'] };
const NOTE = { type: 'secureNote', name: 'Shared note', notes: 'dummy' };
const IN_INFRA = { organization_id: 'org-acme', collection_ids: ['collection-infra'] };

describe('create_item with a collection_id', () => {
  it('MCP-19 creates the item in the collection and its organisation', async () => {
    const vault = new InMemoryVaultClient();
    const output = await runOk(
      toolCreateItem,
      vault,
      { ...NOTE, collection_id: 'COLLECTION-INFRA' },
      WRITABLE,
    );
    expect(output['item']).toMatchObject({ id: 'item-new-1', ...IN_INFRA });
    expect(JSON.stringify(output)).not.toContain('dummy');
  });

  it('MCP-19 without a collection_id creates the item in the account vault', async () => {
    const output = await runOk(toolCreateItem, new InMemoryVaultClient(), NOTE, WRITABLE);
    expect(output['item']).toMatchObject({ organization_id: null, collection_ids: [] });
  });

  it('MCP-19 refuses an organisation the operator has not listed, and writes nothing', async () => {
    const vault = new InMemoryVaultClient();
    const input = { ...NOTE, collection_id: 'collection-infra' };
    expect(await failureCode(toolCreateItem, vault, input, ELSEWHERE)).toBe('policy_denied');
    expect(await failureCode(toolCreateItem, vault, input)).toBe('policy_denied');
    expect(unwrapSearch(await vault.searchItems({ text: 'Shared note', limit: 50 }))).toBe(0);
  });

  it('MCP-19 reports a collection the account cannot see as not_found', async () => {
    const vault = new InMemoryVaultClient();
    const input = { ...NOTE, collection_id: 'collection-unknown' };
    expect(await failureCode(toolCreateItem, vault, input, WRITABLE)).toBe('not_found');
  });

  it('MCP-19 passes a vault failure through while looking the collection up', async () => {
    const vault = new InMemoryVaultClient();
    vault.failWith(new VaultError('vault_unavailable', 'down'));
    const input = { ...NOTE, collection_id: 'collection-infra' };
    expect(await failureCode(toolCreateItem, vault, input, WRITABLE)).toBe('vault_unavailable');
  });
});

function unwrapSearch(result: Awaited<ReturnType<InMemoryVaultClient['searchItems']>>): number {
  return result.ok ? result.value.length : -1;
}

describe('move_item_to_collection', () => {
  const MOVE = { item_id: 'item-note', collection_id: 'collection-infra' };

  it('MCP-20 moves an item of the account vault into the collection', async () => {
    const vault = new InMemoryVaultClient();
    const output = await runOk(toolMoveItemToCollection, vault, MOVE, WRITABLE);
    expect(output['item']).toMatchObject({ id: 'item-note', ...IN_INFRA });
    expect(JSON.stringify(output)).not.toContain(CANARY.secureNote);
  });

  it('MCP-20 refuses an organisation the operator has not listed, and moves nothing', async () => {
    const vault = new InMemoryVaultClient();
    expect(await failureCode(toolMoveItemToCollection, vault, MOVE, ELSEWHERE)).toBe(
      'policy_denied',
    );
    const item = await vault.getItem('item-note');
    expect(item.ok && item.value.organizationId).toBeNull();
  });

  it('MCP-20 refuses an item already in an organisation', async () => {
    const vault = new InMemoryVaultClient();
    const input = { ...MOVE, item_id: 'item-login' };
    expect(await failureCode(toolMoveItemToCollection, vault, input, WRITABLE)).toBe(
      'item_in_organization',
    );
  });

  it('MCP-20 refuses a trashed item', async () => {
    const vault = new InMemoryVaultClient();
    const input = { ...MOVE, item_id: 'item-trashed' };
    expect(await failureCode(toolMoveItemToCollection, vault, input, WRITABLE)).toBe(
      'item_in_trash',
    );
  });

  it('MCP-20 reports an unknown item or collection as not_found', async () => {
    const vault = new InMemoryVaultClient();
    const unknownItem = { ...MOVE, item_id: 'item-missing' };
    const unknownCollection = { ...MOVE, collection_id: 'collection-unknown' };
    expect(await failureCode(toolMoveItemToCollection, vault, unknownItem, WRITABLE)).toBe(
      'not_found',
    );
    expect(await failureCode(toolMoveItemToCollection, vault, unknownCollection, WRITABLE)).toBe(
      'not_found',
    );
  });

  it('MCP-20 passes a failed move through', async () => {
    const vault = new InMemoryVaultClient();
    vault.moveItem = (): ReturnType<InMemoryVaultClient['moveItem']> =>
      Promise.resolve({ ok: false, error: new VaultError('invalid_item', 'refused') });
    expect(await failureCode(toolMoveItemToCollection, vault, MOVE, WRITABLE)).toBe('invalid_item');
  });

  it('MCP-13 audits the moved item id', () => {
    expect(toolMoveItemToCollection.auditReference(MOVE)).toStrictEqual({
      itemId: 'item-note',
      collectionId: 'collection-infra',
    });
  });
});

describe('add_item_to_collection', () => {
  const ADD = { item_id: 'item-login', collection_id: 'collection-apps' };
  const APPS = { id: 'collection-apps', name: 'Apps', organizationId: 'org-acme' };
  const FOREIGN = { id: 'collection-foreign', name: 'Foreign', organizationId: 'org-other' };
  const BOTH = { writeOrganizations: ['org-acme', 'org-other'] };

  function vaultWith(items = FIXTURE_ITEMS): InMemoryVaultClient {
    const vault = new InMemoryVaultClient(items);
    vault.listCollections = (): ReturnType<InMemoryVaultClient['listCollections']> =>
      Promise.resolve({ ok: true, value: [APPS, FOREIGN] });
    return vault;
  }

  it('MCP-25 adds the collection and keeps the ones the item is in', async () => {
    const vault = vaultWith();
    const output = await runOk(toolAddItemToCollection, vault, ADD, WRITABLE);
    expect(output['item']).toMatchObject({
      id: 'item-login',
      organization_id: 'org-acme',
      collection_ids: ['collection-infra', 'collection-apps'],
    });
    expect(CANARIES.filter((canary) => JSON.stringify(output).includes(canary))).toStrictEqual([]);
  });

  it('MCP-25 returns an item already in the collection unchanged, without a write', async () => {
    const vault = vaultWith();
    await runOk(toolAddItemToCollection, vault, ADD, WRITABLE);
    vault.addToCollection = (): never => {
      throw new Error('a second write');
    };
    const again = await runOk(toolAddItemToCollection, vault, ADD, WRITABLE);
    expect(again['item']).toMatchObject({
      collection_ids: ['collection-infra', 'collection-apps'],
    });
  });

  it.each([
    ['an organisation the operator has not listed', ADD, ELSEWHERE, 'policy_denied'],
    [
      'an item of the account vault',
      { ...ADD, item_id: 'item-note' },
      WRITABLE,
      'item_not_in_organization',
    ],
    [
      'a collection of another organisation',
      { ...ADD, collection_id: FOREIGN.id },
      BOTH,
      'item_not_in_organization',
    ],
    [
      'a collection the account cannot see',
      { ...ADD, collection_id: 'collection-unknown' },
      WRITABLE,
      'not_found',
    ],
    ['an unknown item', { ...ADD, item_id: 'item-missing' }, WRITABLE, 'not_found'],
  ])('MCP-25 refuses %s, and changes nothing', async (_name, input, settings, code) => {
    const vault = vaultWith();
    expect(await failureCode(toolAddItemToCollection, vault, input, settings)).toBe(code);
    const item = await vault.getItem('item-login');
    expect(item.ok && item.value.collectionIds).toStrictEqual(['collection-infra']);
  });

  it('MCP-25 syncs first, so collections changed elsewhere are kept as they now are', async () => {
    const vault = vaultWith();
    const sync = vault.sync.bind(vault);
    vault.sync = async (): ReturnType<InMemoryVaultClient['sync']> => {
      // Another client added this one; until the sync only the server knows.
      await vault.addToCollection('item-login', { ...APPS, id: 'collection-elsewhere' });
      return sync();
    };
    const output = await runOk(toolAddItemToCollection, vault, ADD, WRITABLE);
    expect(output['item']).toMatchObject({
      collection_ids: ['collection-infra', 'collection-elsewhere', 'collection-apps'],
    });
  });

  it('MCP-25 changes nothing when the sync fails', async () => {
    const vault = vaultWith();
    vault.sync = (): ReturnType<InMemoryVaultClient['sync']> =>
      Promise.resolve({ ok: false, error: new VaultError('vault_unavailable', 'down') });
    vault.addToCollection = (): never => {
      throw new Error('written without a sync');
    };
    expect(await failureCode(toolAddItemToCollection, vault, ADD, WRITABLE)).toBe(
      'vault_unavailable',
    );
  });

  it('MCP-25 refuses a trashed item', async () => {
    const vault = vaultWith();
    await vault.trashItem('item-login');
    expect(await failureCode(toolAddItemToCollection, vault, ADD, WRITABLE)).toBe('item_in_trash');
  });

  it('MCP-25 passes a failed write through', async () => {
    const vault = vaultWith();
    vault.addToCollection = (): ReturnType<InMemoryVaultClient['addToCollection']> =>
      Promise.resolve({ ok: false, error: new VaultError('invalid_item', 'refused') });
    expect(await failureCode(toolAddItemToCollection, vault, ADD, WRITABLE)).toBe('invalid_item');
  });

  it('MCP-13 audits the item id and the collection it was shared into', async () => {
    expect(toolAddItemToCollection.auditReference(ADD)).toStrictEqual({
      itemId: 'item-login',
      collectionId: 'collection-apps',
    });
    const config = { ...testConfig(), writeOrganizations: ['org-acme'] };
    const { app, verifier, audit } = createTestApp({ config });
    const token = verifier.issue({ scopes: [...SCOPES] });
    const input = { item_id: 'item-login', collection_id: 'collection-infra' };
    await callTool(app, 'add_item_to_collection', input, { token });
    expect(audit.events.at(-1)).toMatchObject({
      action: 'add_item_to_collection',
      itemId: 'item-login',
      details: { collectionId: 'collection-infra' },
    });
  });

  it('MCP-27 shares one sync budget between clients and between the tools that sync', async () => {
    const config = { ...testConfig(), writeOrganizations: ['org-acme'] };
    const { app, verifier, clock } = createTestApp({ config });
    const add = { item_id: 'item-login', collection_id: 'collection-infra' };
    const seed = { item_id: 'item-login', totp: 'A2B3C4D5E6F7A2B3', replace_totp: true };
    const first = verifier.issue({ scopes: [...SCOPES] });
    const second = verifier.issue({ scopes: [...SCOPES] });
    const outcomes: string[] = [];
    async function call(tool: string, input: unknown, token: string): Promise<void> {
      const reply = await callTool(app, tool, input, { token });
      outcomes.push(reply.isError ? reply.text : 'ok');
    }
    for (const token of [first, second, first]) {
      await call('add_item_to_collection', add, token);
      await call('update_item', seed, token);
    }
    expect(outcomes.slice(0, 5)).toStrictEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
    expect(outcomes[5]).toContain('rate_limited');
    outcomes.length = 0;
    await call('update_item', { item_id: 'item-login', username: 'renamed' }, first);
    clock.advance(90_000);
    await call('update_item', seed, first);
    expect(outcomes).toStrictEqual(['ok', 'ok']);
  });
});
