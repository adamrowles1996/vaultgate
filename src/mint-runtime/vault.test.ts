import { describe, expect, it, vi } from 'vitest';

import { fail } from '../result.ts';
import { InMemoryVaultClient } from '../test-support/in-memory-vault-client.ts';
import { FIXTURE_COLLECTIONS } from '../test-support/vault-fixture.ts';
import { VaultError } from '../vault/client.ts';

import { createVaultMintAdapter } from './vault.ts';

import type { VaultMintSink } from '../mint/types.ts';

const collection = FIXTURE_COLLECTIONS[0];
const sink: VaultMintSink = {
  id: 'vault',
  kind: 'vault',
  organizationId: collection.organizationId,
  collectionId: collection.id,
  name: 'Synthetic fixture',
  field: 'password',
};
const secret = Buffer.from('synthetic value\nβ', 'utf8');
const objectId = 'item-new-1';
const vaultUnavailable = fail(new VaultError('vault_unavailable', 'synthetic upstream detail'));

describe('Vault mint sink', () => {
  it.each([
    {
      field: 'password' as const,
      body: { type: 'login', login: { password: secret.toString('utf8') } },
    },
    { field: 'notes' as const, body: { type: 'secureNote', notes: secret.toString('utf8') } },
    {
      field: { hidden: 'Captured value' },
      body: {
        type: 'secureNote',
        customFields: [{ name: 'Captured value', value: secret.toString('utf8') }],
      },
    },
  ])(
    'RELAY-22 creates and reads exactly one $field without returning it in the receipt',
    async ({ field, body }) => {
      const vault = new InMemoryVaultClient();
      const create = vi.spyOn(vault, 'createItem');
      const update = vi.spyOn(vault, 'updateItem');
      const adapter = createVaultMintAdapter(vault);
      const target = { ...sink, field };
      const receipt = await adapter.create(target, secret);
      expect(receipt).toStrictEqual({ state: 'created', objectId: 'item-new-1' });
      expect(create).toHaveBeenCalledExactlyOnceWith(
        { ...body, collection, name: sink.name },
        { receiptOnly: true },
      );
      expect(update).not.toHaveBeenCalled();
      expect(await adapter.readBack(target, 'item-new-1')).toStrictEqual(secret);
    },
  );

  it('refuses a wrong organisation and a same-name item even in Trash', async () => {
    const vault = new InMemoryVaultClient();
    const create = vi.spyOn(vault, 'createItem');
    const adapter = createVaultMintAdapter(vault);
    expect(await adapter.create({ ...sink, organizationId: 'wrong-org' }, secret)).toStrictEqual({
      state: 'refused',
    });
    await vault.createItem({ name: sink.name.toUpperCase(), collection, type: 'secureNote' });
    await vault.trashItem('item-new-1');
    create.mockClear();
    expect(await adapter.create(sink, secret)).toStrictEqual({ state: 'refused' });
    expect(create).not.toHaveBeenCalled();
  });

  it('returns the receipt before read-back and hides read errors', async () => {
    const vault = new InMemoryVaultClient();
    const read = vi
      .spyOn(vault, 'getItem')
      .mockResolvedValue(fail(new VaultError('vault_unavailable', 'synthetic upstream detail')));
    const adapter = createVaultMintAdapter(vault);
    expect(await adapter.create(sink, secret)).toStrictEqual({
      state: 'created',
      objectId: 'item-new-1',
    });
    expect(read).not.toHaveBeenCalled();
    await expect(adapter.readBack(sink, 'item-new-1')).rejects.toThrow(
      'Mint vault read-back unavailable.',
    );
  });

  it('checks the object coordinates before reading its value', async () => {
    const vault = new InMemoryVaultClient();
    const read = vi.spyOn(vault, 'getSecret');
    const adapter = createVaultMintAdapter(vault);
    await adapter.create(sink, secret);
    await expect(
      adapter.readBack({ ...sink, name: 'Different name' }, 'item-new-1'),
    ).rejects.toThrow('Mint vault read-back unavailable.');
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['sync', 'listCollections', 'searchItems'] as const)(
    'refuses a write when %s cannot establish the destination',
    async (step) => {
      const vault = new InMemoryVaultClient();
      vi.spyOn(vault, step).mockResolvedValue(vaultUnavailable);
      const create = vi.spyOn(vault, 'createItem');
      const adapter = createVaultMintAdapter(vault);
      expect(await adapter.create(sink, secret)).toStrictEqual({ state: 'refused' });
      expect(create).not.toHaveBeenCalled();
    },
  );

  it('refuses after a thrown preflight error without reporting its text', async () => {
    const vault = new InMemoryVaultClient();
    vi.spyOn(vault, 'sync').mockRejectedValue(new Error('synthetic upstream detail'));
    const adapter = createVaultMintAdapter(vault);
    expect(await adapter.create(sink, secret)).toStrictEqual({ state: 'refused' });
  });

  it('reports uncertain writes for a vault error result or exception', async () => {
    const vault = new InMemoryVaultClient();
    vi.spyOn(vault, 'createItem')
      .mockResolvedValueOnce(vaultUnavailable)
      .mockRejectedValueOnce(new Error('synthetic upstream detail'));
    const adapter = createVaultMintAdapter(vault);
    for (let index = 0; index < 2; index += 1) {
      await expect(adapter.create(sink, secret)).rejects.toThrow('Mint vault write uncertain.');
    }
  });

  it('waits for the exact item to become visible before reading the value', async () => {
    const vault = new InMemoryVaultClient();
    const adapter = createVaultMintAdapter(vault);
    await adapter.create(sink, secret);
    const getItem = vi.spyOn(vault, 'getItem');
    getItem.mockResolvedValueOnce(fail(new VaultError('not_found', 'not visible yet')));
    expect(await adapter.readBack(sink, objectId)).toStrictEqual(secret);
    expect(getItem).toHaveBeenCalledTimes(2);
  });

  it('stops visibility checks at the deadline', async () => {
    const vault = new InMemoryVaultClient();
    const getItem = vi.spyOn(vault, 'getItem');
    vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(5000);
    const adapter = createVaultMintAdapter(vault);
    await expect(adapter.readBack(sink, objectId)).rejects.toThrow(
      'Mint vault read-back unavailable.',
    );
    expect(getItem).toHaveBeenCalledTimes(1);
  });

  it.each([
    { itemType: 'login' as const, field: 'password' as const },
    { itemType: 'login' as const, field: 'notes' as const },
    { itemType: 'secureNote' as const, field: 'notes' as const },
    { itemType: 'secureNote' as const, field: { hidden: 'Missing field' } },
  ])('rejects $itemType without the expected $field field', async ({ itemType, field }) => {
    const vault = new InMemoryVaultClient();
    await vault.createItem({ name: sink.name, type: itemType, collection });
    const read = vi.spyOn(vault, 'getSecret');
    const adapter = createVaultMintAdapter(vault);
    await expect(adapter.readBack({ ...sink, field }, objectId)).rejects.toThrow(
      'Mint vault read-back unavailable.',
    );
    expect(read).not.toHaveBeenCalled();
  });

  it('does not accept an unexpected secret result during read-back', async () => {
    const vault = new InMemoryVaultClient();
    const adapter = createVaultMintAdapter(vault);
    await adapter.create(sink, secret);
    vi.spyOn(vault, 'getSecret').mockResolvedValue(vaultUnavailable);
    await expect(adapter.readBack(sink, objectId)).rejects.toThrow(
      'Mint vault read-back unavailable.',
    );
  });
});
