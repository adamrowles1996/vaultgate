import { setTimeout as delay } from 'node:timers/promises';

import type { CreateOutcome, VaultMintSink } from '../mint/types.ts';
import type {
  Collection,
  ItemSummary,
  NewItem,
  SecretField,
  VaultClient,
} from '../vault/client.ts';

const SEARCH_LIMIT = 50;
const READ_BUDGET_MS = 5000;
const READ_INTERVAL_MS = 100;

type MintVault = Pick<
  VaultClient,
  'sync' | 'listCollections' | 'searchItems' | 'createItem' | 'getItem' | 'getSecret'
>;

async function newDestination(
  vault: MintVault,
  sink: VaultMintSink,
): Promise<Collection | undefined> {
  const sync = await vault.sync();
  if (!sync.ok) return undefined;
  const collections = await vault.listCollections();
  const collection = collections.ok
    ? collections.value.find(
        ({ id, organizationId }) =>
          id === sink.collectionId && organizationId === sink.organizationId,
      )
    : undefined;
  if (collection === undefined) return undefined;
  const candidates = await vault.searchItems({
    text: sink.name,
    includeTrash: true,
    limit: SEARCH_LIMIT,
  });
  if (!candidates.ok || candidates.value.length >= SEARCH_LIMIT) return undefined;
  const name = sink.name.toLowerCase();
  const hasMatchingName = candidates.value.some(
    (item) => item.organizationId === sink.organizationId && item.name.toLowerCase() === name,
  );
  return hasMatchingName ? undefined : collection;
}

function newItem(sink: VaultMintSink, collection: Collection, value: string): NewItem {
  const { name, field } = sink;
  if (field === 'password') return { name, collection, type: 'login', login: { password: value } };
  return field === 'notes'
    ? { name, collection, type: 'secureNote', notes: value }
    : { name, collection, type: 'secureNote', customFields: [{ name: field.hidden, value }] };
}

function isExpectedItem(item: ItemSummary, sink: VaultMintSink, objectId: string): boolean {
  return (
    item.id === objectId &&
    item.name === sink.name &&
    item.deletedDate === null &&
    item.organizationId === sink.organizationId &&
    item.collectionIds.length === 1 &&
    item.collectionIds[0] === sink.collectionId
  );
}

function readField(item: ItemSummary, sink: VaultMintSink): SecretField | undefined {
  const { field } = sink;
  if (field === 'password')
    return item.type === 'login' && item.login?.hasPassword === true ? { kind: field } : undefined;
  if (item.type !== 'secureNote') return undefined;
  if (field === 'notes') return item.hasNotes ? { kind: field } : undefined;
  return item.customFields.some(({ name, kind }) => name === field.hidden && kind === 'hidden')
    ? { kind: 'customField', name: field.hidden }
    : undefined;
}

async function itemWhenVisible(
  vault: MintVault,
  objectId: string,
): Promise<ItemSummary | undefined> {
  const deadline = performance.now() + READ_BUDGET_MS;
  for (;;) {
    const result = await vault.getItem(objectId);
    if (result.ok) return result.value;
    if (performance.now() >= deadline || result.error.code !== 'not_found') return undefined;
    await delay(READ_INTERVAL_MS);
  }
}

export function createVaultMintAdapter(vault: MintVault): {
  create(sink: VaultMintSink, secret: Buffer): Promise<CreateOutcome>;
  readBack(sink: VaultMintSink, objectId: string): Promise<Buffer>;
} {
  return {
    async create(sink, secret) {
      let collection: Collection | undefined;
      try {
        collection = await newDestination(vault, sink);
      } catch {
        return { state: 'refused' };
      }
      if (collection === undefined) return { state: 'refused' };
      try {
        const result = await vault.createItem(newItem(sink, collection, secret.toString('utf8')), {
          receiptOnly: true,
        });
        if (result.ok) return { state: 'created', objectId: result.value.id };
      } catch {
        // Upstream errors may include item data.
      }
      throw new Error('Mint vault write uncertain.');
    },
    async readBack(sink, objectId) {
      try {
        const item = await itemWhenVisible(vault, objectId);
        const field =
          item !== undefined && isExpectedItem(item, sink, objectId)
            ? readField(item, sink)
            : undefined;
        if (field !== undefined) {
          const result = await vault.getSecret(objectId, field);
          if (result.ok && result.value.kind === 'text')
            return Buffer.from(result.value.value, 'utf8');
        }
      } catch {
        // Upstream errors may include item data.
      }
      throw new Error('Mint vault read-back unavailable.');
    },
  };
}
