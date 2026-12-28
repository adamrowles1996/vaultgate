/**
 * What `create_item` and `update_item` take for a login: the username, the
 * addresses, the password (given or generated) and the one-time-code seed
 * (MCP-24). A given password or seed is secret material, so `scopes.ts` asks
 * for `vault:reveal` as well.
 */
import { z } from 'zod';

import { fail, ok, type Result } from '../../result.ts';

import { currentItem } from './current-item.ts';
import { ToolError, type ToolFailure, type ToolSettings } from './definition.ts';
import { DEFAULT_PASSWORD_LENGTH } from './generate.ts';

import type { NewLoginFields, VaultClient } from '../../vault/client.ts';

const BASE32_KEY = /^[A-Z2-7]{16,}=*$/i;
const STEAM_KEY = /^steam:\/\/[A-Z2-7]+=*$/i;
const KEY_SEPARATORS = /[\s-]/g;

function isBase32Key(value: string): boolean {
  return BASE32_KEY.test(value.replaceAll(KEY_SEPARATORS, ''));
}

/**
MCP-24: a seed Bitwarden can make codes from, so a mistyped one is refused rather than stored.
*/
function isTotpSeed(value: string): boolean {
  if (!value.toLowerCase().startsWith('otpauth:')) {
    return STEAM_KEY.test(value) || isBase32Key(value);
  }
  const address = URL.parse(value);
  return address?.host === 'totp' && isBase32Key(address.searchParams.get('secret') ?? '');
}

export const loginSecretInputs = {
  password: z
    .string()
    .min(1)
    .optional()
    .describe('An explicit password; requires the vault:reveal scope as well as vault:write.'),
  generate_password: z
    .boolean()
    .default(false)
    .describe('Have vaultgate generate a strong password and store it without returning it.'),
  totp: z
    .string()
    .refine((value) => isTotpSeed(value), 'must be a base32 key or an otpauth://totp address')
    .optional()
    .describe(
      "The seed for a login's one-time codes: a base32 key or an otpauth://totp address. " +
        'Requires the vault:reveal scope as well as vault:write.',
    ),
};

interface PasswordChoice {
  readonly password?: string | undefined;
  readonly generate_password: boolean;
}

export async function resolvePassword(
  vault: VaultClient,
  choice: PasswordChoice,
): Promise<Result<string | undefined, ToolFailure>> {
  if (choice.password !== undefined && choice.generate_password) {
    return fail(
      new ToolError('conflicting_arguments', 'give password or generate_password, not both'),
    );
  }
  if (!choice.generate_password) {
    return ok(choice.password);
  }
  return vault.generatePassword({
    length: DEFAULT_PASSWORD_LENGTH,
    uppercase: true,
    lowercase: true,
    numbers: true,
    special: true,
  });
}

/**
MCP-24: only a login holds a seed; any other item would drop it without a word.
*/
export function seedNeedsLogin(): Result<never, ToolFailure> {
  return fail(new ToolError('conflicting_arguments', 'only a login can hold a one-time-code seed'));
}

/**
 * MCP-24: whether an existing item may take the seed an update gives. Nothing
 * keeps the old seed, and losing it can lock an account out for good, so one
 * that is already there is replaced only when the call says so.
 */
export async function checkSeedUpdate(
  vault: VaultClient,
  input: { readonly item_id: string; readonly replace_totp: boolean },
  settings: ToolSettings,
): Promise<Result<void, ToolFailure>> {
  const item = await currentItem(vault, input.item_id, settings);
  if (!item.ok) {
    return item;
  }
  if (item.value.type !== 'login') {
    return seedNeedsLogin();
  }
  return item.value.login?.hasTotp === true && !input.replace_totp
    ? fail(
        new ToolError(
          'totp_already_set',
          'the item already has a one-time-code seed; nothing was changed',
        ),
      )
    : ok(undefined);
}

interface LoginInputs {
  readonly username?: string | undefined;
  readonly uris?: readonly string[] | undefined;
  readonly totp?: string | undefined;
}

export function loginFields(input: LoginInputs, password: string | undefined): NewLoginFields {
  return {
    ...(input.username !== undefined && { username: input.username }),
    ...(input.uris !== undefined && { uris: input.uris }),
    ...(password !== undefined && { password }),
    ...(input.totp !== undefined && { totp: input.totp }),
  };
}
