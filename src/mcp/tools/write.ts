/**
 * `vault:write` tools. Passwords are set either by asking vaultgate to generate
 * one (the agent never sees it) or explicitly, which additionally needs
 * `vault:reveal` (spec §06.2), as does a one-time-code seed (MCP-24); no tool deletes permanently.
 */
import { z } from 'zod';

import { ok } from '../../result.ts';

import { defineTool, type Tool, type ToolRun, WRITE } from './definition.ts';
import {
  checkSeedUpdate,
  loginFields,
  loginSecretInputs,
  resolvePassword,
  seedNeedsLogin,
} from './login-inputs.ts';
import { collectionIdSchema, writableCollection } from './organization.ts';
import { folderSchema, itemIdSchema, itemSummarySchema, toItemSummaryOutput } from './schemas.ts';

import type { Collection, CustomFieldEdits, ItemPatch, NewItem } from '../../vault/client.ts';

const itemOutput = z.strictObject({ item: itemSummarySchema });

const newItemInput = z.strictObject({
  type: z.enum(['login', 'secureNote']),
  name: z.string().min(1),
  folder_id: z.string().optional(),
  notes: z.string().optional(),
  favorite: z.boolean().default(false),
  username: z.string().optional(),
  uris: z.array(z.string()).optional(),
  ...loginSecretInputs,
  collection_id: collectionIdSchema
    .optional()
    .describe("Create the item in this organisation collection instead of the account's vault."),
});

function newItemOf(
  input: z.output<typeof newItemInput>,
  collection: Collection | undefined,
  password: string | undefined,
): NewItem {
  return {
    type: input.type,
    name: input.name,
    favorite: input.favorite,
    ...(collection !== undefined && { collection }),
    ...(input.folder_id !== undefined && { folderId: input.folder_id }),
    ...(input.notes !== undefined && { notes: input.notes }),
    ...(input.type === 'login' && { login: loginFields(input, password) }),
  };
}

const runCreateItem: ToolRun<typeof newItemInput, typeof itemOutput> = async (
  vault,
  input,
  settings,
) => {
  if (input.type !== 'login' && input.totp !== undefined) {
    return seedNeedsLogin();
  }
  const collection =
    input.collection_id === undefined
      ? ok(undefined)
      : await writableCollection(vault, settings, input.collection_id);
  if (!collection.ok) {
    return collection;
  }
  const password = await resolvePassword(vault, input);
  if (!password.ok) {
    return password;
  }
  const result = await vault.createItem(newItemOf(input, collection.value, password.value));
  return result.ok ? ok({ item: toItemSummaryOutput(result.value) }) : result;
};

export const toolCreateItem: Tool = defineTool({
  name: 'create_item',
  description:
    'Creates a login or a secure note and returns its summary (id, name, type, folder; never the ' +
    'password or notes). For a login, set generate_password: true to have a strong password ' +
    'generated and stored without it ever being returned; an explicit password also needs the ' +
    'vault:reveal scope, and so does totp, the seed for its one-time codes. Use list_folders for a folder_id. With a collection_id from ' +
    "list_collections the item is created in that collection's organisation, if the operator " +
    'lets items be written into it (policy_denied otherwise).',
  annotations: { ...WRITE, title: 'Create item' },
  inputSchema: newItemInput,
  outputSchema: itemOutput,
  run: runCreateItem,
});

/**
MCP-17: at most this many changes of each kind in one call.
*/
const MAX_FIELD_CHANGES = 50;
const fieldName = z.string().min(1);

const fieldInputs = {
  set_fields: z
    .array(
      z.strictObject({
        name: fieldName,
        value: z.string().describe('The value; the empty string leaves the field empty.'),
        kind: z
          .enum(['text', 'hidden', 'boolean'])
          .optional()
          .describe(
            'For a new field, its kind (default hidden). An existing field keeps its own kind; ' +
              'naming a different one is refused.',
          ),
      }),
    )
    .max(MAX_FIELD_CHANGES)
    .optional()
    .describe(
      'Custom fields to write, by exact name; a missing one is created. A non-empty value ' +
        'for a hidden field (any kind but text or boolean) also needs vault:reveal.',
    ),
  rename_fields: z
    .array(z.strictObject({ from: fieldName, to: fieldName }))
    .max(MAX_FIELD_CHANGES)
    .optional()
    .describe('Custom fields to rename; each keeps its kind and value.'),
  remove_fields: z
    .array(fieldName)
    .max(MAX_FIELD_CHANGES)
    .optional()
    .describe('Custom fields to delete, by exact name.'),
};

interface FieldInputs {
  readonly set_fields?:
    | readonly { name: string; value: string; kind?: 'text' | 'hidden' | 'boolean' | undefined }[]
    | undefined;
  readonly rename_fields?: readonly { from: string; to: string }[] | undefined;
  readonly remove_fields?: readonly string[] | undefined;
}

/**
The custom-field changes a call asks for (MCP-17), or `undefined` when it asks for none.
*/
function fieldEditsOf(input: FieldInputs): CustomFieldEdits | undefined {
  const edits: CustomFieldEdits = {
    ...(input.set_fields !== undefined && {
      set: input.set_fields.map(({ name, value, kind }) => ({
        name,
        value,
        ...(kind !== undefined && { kind }),
      })),
    }),
    ...(input.rename_fields !== undefined && { rename: input.rename_fields }),
    ...(input.remove_fields !== undefined && { remove: input.remove_fields }),
  };
  return Object.keys(edits).length > 0 ? edits : undefined;
}

const updateInput = z.strictObject({
  item_id: itemIdSchema,
  name: z.string().min(1).optional(),
  username: z.string().optional(),
  uris: z
    .array(z.string())
    .optional()
    .describe(
      'Replaces every address of the login. When redacted_uris names one, read it with ' +
        'get_secret first, or the part withheld is lost.',
    ),
  notes: z.string().optional(),
  folder_id: z.string().nullable().optional(),
  favorite: z.boolean().optional(),
  ...loginSecretInputs,
  replace_totp: z
    .boolean()
    .default(false)
    .describe(
      'Set true to replace a one-time-code seed the item already has. The old one is lost, which ' +
        'can lock the account out for good.',
    ),
  ...fieldInputs,
});

function patchOf(input: z.output<typeof updateInput>, password: string | undefined): ItemPatch {
  const login = loginFields(input, password);
  const fieldEdits = fieldEditsOf(input);
  return {
    ...(input.name !== undefined && { name: input.name }),
    ...(input.notes !== undefined && { notes: input.notes }),
    ...(input.folder_id !== undefined && { folderId: input.folder_id }),
    ...(input.favorite !== undefined && { favorite: input.favorite }),
    ...(Object.keys(login).length > 0 && { login }),
    ...(fieldEdits !== undefined && { fieldEdits }),
  };
}

const runUpdateItem: ToolRun<typeof updateInput, typeof itemOutput> = async (
  vault,
  input,
  settings,
) => {
  if (input.totp !== undefined) {
    const allowed = await checkSeedUpdate(vault, input, settings);
    if (!allowed.ok) {
      return allowed;
    }
  }
  const password = await resolvePassword(vault, input);
  if (!password.ok) {
    return password;
  }
  const result = await vault.updateItem(input.item_id, patchOf(input, password.value));
  return result.ok ? ok({ item: toItemSummaryOutput(result.value) }) : result;
};

export const toolUpdateItem: Tool = defineTool({
  name: 'update_item',
  description:
    'Partially updates one item: name, username, URIs, notes, folder (null to clear), favourite ' +
    'flag, password, one-time-code seed (totp) and custom fields. Only the fields given change. Set generate_password: true ' +
    'to rotate the password to a new generated one without seeing it; an explicit password or ' +
    'totp also needs vault:reveal. A seed the item already has is refused with totp_already_set ' +
    'unless replace_totp is true. Custom fields are matched by exact name and each may be named once: ' +
    'set_fields writes values (creating a missing field, hidden unless kind says otherwise), ' +
    'rename_fields renames fields keeping their values, remove_fields deletes fields; a ' +
    'non-empty hidden value in set_fields also needs vault:reveal. Returns the updated summary, ' +
    'never secret values.',
  annotations: { ...WRITE, title: 'Update item' },
  inputSchema: updateInput,
  outputSchema: itemOutput,
  auditReference: (input) => ({ itemId: input.item_id }),
  run: runUpdateItem,
});

const trashInput = z.strictObject({ item_id: itemIdSchema });
const trashOutput = z.strictObject({ item_id: z.string(), trashed: z.literal(true) });

const runTrashItem: ToolRun<typeof trashInput, typeof trashOutput> = async (vault, input) => {
  const result = await vault.trashItem(input.item_id);
  return result.ok ? ok({ item_id: input.item_id, trashed: true as const }) : result;
};

export const toolTrashItem: Tool = defineTool({
  name: 'trash_item',
  description:
    'Moves one item to the trash (a soft delete the operator can undo in Bitwarden). There is no ' +
    'permanent delete. Returns the item id and confirmation.',
  annotations: { ...WRITE, destructiveHint: true, idempotentHint: true, title: 'Trash item' },
  inputSchema: trashInput,
  outputSchema: trashOutput,
  auditReference: (input) => ({ itemId: input.item_id }),
  run: runTrashItem,
});

const folderInput = z.strictObject({ name: z.string().min(1) });
const folderOutput = z.strictObject({ folder: folderSchema });

const runCreateFolder: ToolRun<typeof folderInput, typeof folderOutput> = async (vault, input) => {
  const result = await vault.createFolder(input.name);
  return result.ok ? ok({ folder: { id: result.value.id, name: result.value.name } }) : result;
};

export const toolCreateFolder: Tool = defineTool({
  name: 'create_folder',
  description:
    'Creates a folder and returns its id and name. Use list_folders to check for an existing one first.',
  annotations: { ...WRITE, title: 'Create folder' },
  inputSchema: folderInput,
  outputSchema: folderOutput,
  run: runCreateFolder,
});
