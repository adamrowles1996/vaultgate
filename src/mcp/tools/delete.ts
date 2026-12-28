/**
 * MCP-26: the one tool that deletes for good. It exists only on a deployment
 * that sets `VAULTGATE_ENABLE_PERMANENT_DELETE`, takes only an item that has
 * been in the trash for a week, and only when the caller names it by both id
 * and name, so a wrong id alone can never destroy anything.
 */
import { z } from 'zod';

import { fail, ok } from '../../result.ts';
import { VaultError } from '../../vault/client.ts';

import { currentItem } from './current-item.ts';
import {
  defineTool,
  type Tool,
  ToolError,
  type ToolFailure,
  type ToolRun,
  type ToolSettings,
  WRITE,
} from './definition.ts';
import { itemIdSchema } from './schemas.ts';

import type { ItemSummary } from '../../vault/client.ts';

const inputSchema = z.strictObject({
  item_id: itemIdSchema,
  name: z
    .string()
    .min(1)
    .describe('The exact name of the item, as get_item returns it; the call is refused otherwise.'),
});
const outputSchema = z.strictObject({ item_id: z.string(), deleted: z.literal(true) });

/**
How long an item must have been in the trash, so that a person has time to notice and restore it.
*/
const MINIMUM_TRASH_MS = 7 * 24 * 60 * 60 * 1000;

/**
A date that cannot be read counts as too recent: only a known age lets a delete through.
*/
function isTrashedLongEnough(deletedDate: string, now: number): boolean {
  return now - Date.parse(deletedDate) >= MINIMUM_TRASH_MS;
}

/**
Why this item may not be deleted, or `undefined` when it may.
*/
function refusal(
  item: ItemSummary,
  input: z.output<typeof inputSchema>,
  settings: ToolSettings,
): ToolFailure | undefined {
  // The vault may answer an id that is not one with an item it matches by name.
  if (item.id.toLowerCase() !== input.item_id.toLowerCase()) {
    return new VaultError('not_found', 'no item with that id');
  }
  const organization = item.organizationId?.toLowerCase();
  if (organization !== undefined && !settings.writeOrganizations.includes(organization)) {
    return new ToolError(
      'policy_denied',
      "the item's organisation is not one the operator lets items be written into",
    );
  }
  if (item.deletedDate === null) {
    return new ToolError('item_not_in_trash', 'the item is not in the trash; nothing was deleted');
  }
  if (!isTrashedLongEnough(item.deletedDate, settings.now())) {
    return new ToolError(
      'item_recently_trashed',
      'the item has been in the trash for less than 7 days; nothing was deleted',
    );
  }
  return item.name === input.name
    ? undefined
    : new ToolError('name_mismatch', "that is not the item's name; nothing was deleted");
}

const runDelete: ToolRun<typeof inputSchema, typeof outputSchema> = async (
  vault,
  input,
  settings,
) => {
  const item = await currentItem(vault, input.item_id, settings);
  if (!item.ok) {
    return item;
  }
  const refused = refusal(item.value, input, settings);
  if (refused !== undefined) {
    return fail(refused);
  }
  const deleted = await vault.deleteItem(item.value.id);
  return deleted.ok ? ok({ item_id: item.value.id, deleted: true as const }) : deleted;
};

export const toolDeleteTrashedItem: Tool = defineTool({
  name: 'delete_trashed_item',
  description:
    'Permanently deletes one item that has been in the trash for at least 7 days. This cannot be ' +
    "undone, by anyone. Give both the item's id and its exact name, from get_item; the call is " +
    'refused, and nothing is deleted, with item_not_in_trash when the item is not in the trash ' +
    '(use trash_item first), item_recently_trashed when it was trashed less than 7 days ago, ' +
    'name_mismatch when the name is not exactly the one it has, and policy_denied when it ' +
    'belongs to an organisation the operator does not let items be written into. Returns the id ' +
    'once the item can no longer be read. On vault_unavailable or vault_protocol_error the item ' +
    'may already be gone: check with get_item before trying again.',
  annotations: { ...WRITE, destructiveHint: true, title: 'Delete trashed item permanently' },
  inputSchema,
  outputSchema,
  auditReference: (input) => ({ itemId: input.item_id }),
  run: runDelete,
});
