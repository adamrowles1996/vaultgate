/**
 * Write operations with read-after-write consistency (VAULT-10): after a
 * create, update or trash, the item is polled until the new revision is
 * readable, bounded to five seconds. No sync is triggered.
 */
import { z } from 'zod';

import { fail, ok, type Result } from '../result.ts';
import { VaultError } from '../vault/client.ts';

import { type Clock, sleep } from './clock.ts';
import { newItemBody, patchedItemBody, summariseItem, withFieldEdits } from './items.ts';
import { itemCollectionsPath, itemPath, movePath, permanentDeletePath } from './requests.ts';
import { itemSchema, type RawItem } from './types.ts';

import type { BwServeApi } from './api.ts';
import type { Collection, Folder, ItemPatch, ItemSummary, NewItem } from '../vault/client.ts';

const READ_AFTER_WRITE_BUDGET_MS = 5000;
const READ_AFTER_WRITE_POLL_MS = 100;
const READ_AFTER_SYNC_BUDGET_MS = 2000;

const createdFolderSchema = z.object({ id: z.string(), name: z.string() });
const anyDataSchema = z.unknown();

export interface WriteContext {
  readonly api: BwServeApi;
  readonly clock: Clock;
}

type RawResult = Promise<Result<RawItem, VaultError>>;

function readItem(api: BwServeApi, id: string): RawResult {
  return api.call({ method: 'GET', path: itemPath(id), schema: itemSchema });
}

function isSettled(
  current: Result<RawItem, VaultError>,
  isVisible: (item: RawItem) => boolean,
): boolean {
  return current.ok ? isVisible(current.value) : current.error.code !== 'not_found';
}

/**
 * Polls the item until `isVisible` holds or the budget elapses. A `not_found`
 * counts as "not visible yet" (a just-created item). On timeout the last
 * observation is returned rather than an error: the write itself succeeded.
 */
async function awaitRevision(
  { api, clock }: WriteContext,
  id: string,
  isVisible: (item: RawItem) => boolean,
  budgetMs = READ_AFTER_WRITE_BUDGET_MS,
): RawResult {
  const deadline = clock.now() + budgetMs;
  for (;;) {
    const current = await readItem(api, id);
    if (isSettled(current, isVisible) || clock.now() >= deadline) {
      return current;
    }
    await sleep(clock, READ_AFTER_WRITE_POLL_MS).done;
  }
}

/**
 * VAULT-22: an item straight after a sync. `bw serve` answers `/sync` a moment
 * before it has put the new copy in place, and until then an item that exists
 * can read as `not_found`, so that answer is believed only once it lasts.
 */
export async function readSyncedItem(
  context: WriteContext,
  id: string,
): Promise<Result<ItemSummary, VaultError>> {
  const item = await awaitRevision(context, id, () => true, READ_AFTER_SYNC_BUDGET_MS);
  return item.ok ? ok(summariseItem(item.value)) : item;
}

async function summariseWhenVisible(
  context: WriteContext,
  written: RawItem,
): Promise<Result<ItemSummary, VaultError>> {
  const visible = await awaitRevision(
    context,
    written.id,
    (raw) => raw.revisionDate === written.revisionDate,
  );
  return visible.ok ? ok(summariseItem(visible.value)) : visible;
}

export async function createItem(
  context: WriteContext,
  item: NewItem,
): Promise<Result<ItemSummary, VaultError>> {
  const created = await context.api.call({
    method: 'POST',
    path: '/object/item',
    body: newItemBody(item),
    schema: itemSchema,
    rejectedCode: 'invalid_item',
  });
  return created.ok ? summariseWhenVisible(context, created.value) : created;
}

export async function updateItem(
  context: WriteContext,
  id: string,
  patch: ItemPatch,
): Promise<Result<ItemSummary, VaultError>> {
  const read = await readItem(context.api, id);
  const before =
    read.ok && patch.fieldEdits !== undefined ? withFieldEdits(read.value, patch.fieldEdits) : read;
  if (!before.ok) {
    return before;
  }
  const updated = await context.api.call({
    method: 'PUT',
    path: itemPath(id),
    body: patchedItemBody(before.value, patch),
    schema: itemSchema,
    rejectedCode: 'invalid_item',
  });
  return updated.ok ? summariseWhenVisible(context, updated.value) : updated;
}

export async function trashItem(
  context: WriteContext,
  id: string,
): Promise<Result<void, VaultError>> {
  const deleted = await context.api.call({
    method: 'DELETE',
    path: itemPath(id),
    schema: anyDataSchema,
    rejectedCode: 'invalid_item',
  });
  if (!deleted.ok) {
    return deleted;
  }
  const visible = await awaitRevision(context, id, (raw) => raw.deletedDate != null);
  return visible.ok ? ok(undefined) : visible;
}

/**
 * MCP-26: a permanent delete, then a wait until the item is gone. Unlike the
 * other writes, one that is still readable at the end of the budget is an
 * error: "deleted" must never be said of an item that is still there.
 */
export async function deleteItem(
  context: WriteContext,
  id: string,
): Promise<Result<void, VaultError>> {
  const deleted = await context.api.call({
    method: 'DELETE',
    path: permanentDeletePath(id),
    schema: anyDataSchema,
    rejectedCode: 'invalid_item',
  });
  if (!deleted.ok) {
    return deleted;
  }
  const deadline = context.clock.now() + READ_AFTER_WRITE_BUDGET_MS;
  for (;;) {
    const current = await readItem(context.api, id);
    if (!current.ok) {
      return current.error.code === 'not_found' ? ok(undefined) : current;
    }
    if (context.clock.now() >= deadline) {
      return fail(new VaultError('vault_protocol_error', 'the item is still readable'));
    }
    await sleep(context.clock, READ_AFTER_WRITE_POLL_MS).done;
  }
}

/**
 * MCP-20: Bitwarden's "move to organisation" (`bw move`), then a wait until
 * the item reads with that organisation (VAULT-10).
 */
export async function moveItem(
  context: WriteContext,
  id: string,
  collection: Collection,
): Promise<Result<ItemSummary, VaultError>> {
  const moved = await context.api.call({
    method: 'POST',
    path: movePath(id, collection.organizationId),
    body: [collection.id],
    schema: anyDataSchema,
    rejectedCode: 'invalid_item',
  });
  if (!moved.ok) {
    return moved;
  }
  const visible = await awaitRevision(
    context,
    id,
    (raw) => raw.organizationId === collection.organizationId,
  );
  return visible.ok ? ok(summariseItem(visible.value)) : visible;
}

/**
 * MCP-25: `bw serve` replaces the whole list, so the collections the item is
 * in are read just before and sent back with the new one; then a wait until
 * the item reads as a member (VAULT-10). The caller syncs first, so that the
 * list read here is the server's.
 */
export async function addItemToCollection(
  context: WriteContext,
  id: string,
  collection: Collection,
): Promise<Result<ItemSummary, VaultError>> {
  const before = await readItem(context.api, id);
  if (!before.ok) {
    return before;
  }
  const current = summariseItem(before.value).collectionIds;
  const added = await context.api.call({
    method: 'PUT',
    path: itemCollectionsPath(id),
    body: [...current, collection.id],
    schema: anyDataSchema,
    rejectedCode: 'invalid_item',
  });
  if (!added.ok) {
    return added;
  }
  const visible = await awaitRevision(context, id, (raw) =>
    summariseItem(raw).collectionIds.includes(collection.id),
  );
  return visible.ok ? ok(summariseItem(visible.value)) : visible;
}

export function createFolder(api: BwServeApi, name: string): Promise<Result<Folder, VaultError>> {
  return api.call({
    method: 'POST',
    path: '/object/folder',
    body: { name },
    schema: createdFolderSchema,
    rejectedCode: 'invalid_item',
  });
}
