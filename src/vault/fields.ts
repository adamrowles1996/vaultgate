/**
 * The field selector grammar `get_secret` accepts (spec §06.2) and the
 * actions layer's credential mappings reuse (ACT-4, §14): `password`, `totp`,
 * `notes`, `card.number`, `card.code`, `sshKey.privateKey`,
 * `identity.<field>`, `custom.<name>`, `login.uri.<n>`, plus the non-secret `login.username`.
 */
import type { ItemSummary, LoginSummary, SecretField } from './client.ts';

const FIXED_FIELDS: Readonly<Record<string, SecretField>> = {
  password: { kind: 'password' },
  totp: { kind: 'totp' },
  notes: { kind: 'notes' },
  'card.number': { kind: 'card', field: 'number' },
  'card.code': { kind: 'card', field: 'code' },
  'sshKey.privateKey': { kind: 'sshKey', field: 'privateKey' },
};

const IDENTITY_PREFIX = 'identity.';
const CUSTOM_PREFIX = 'custom.';
const USERNAME_SELECTOR = 'login.username';
const URI_PREFIX = 'login.uri.';
/**
A position counted from 1; no item holds anywhere near a thousand addresses.
*/
const POSITION = /^[1-9]\d{0,2}$/;

/**
The selector of a login's nth address, counted from 1.
*/
export function uriSelector(position: number): string {
  return `${URI_PREFIX}${String(position)}`;
}

function parseUri(text: string): SecretField | undefined {
  const position = text.slice(URI_PREFIX.length);
  return POSITION.test(position) ? { kind: 'uri', position: Number(position) } : undefined;
}

/**
Parses a secret field selector into the vault contract's discriminated union.
*/
export function parseSecretField(text: string): SecretField | undefined {
  const fixed = FIXED_FIELDS[text];
  if (fixed !== undefined) {
    return fixed;
  }
  if (text.startsWith(IDENTITY_PREFIX) && text.length > IDENTITY_PREFIX.length) {
    return { kind: 'identity', field: text.slice(IDENTITY_PREFIX.length) };
  }
  if (text.startsWith(URI_PREFIX)) {
    return parseUri(text);
  }
  return text.startsWith(CUSTOM_PREFIX) && text.length > CUSTOM_PREFIX.length
    ? { kind: 'customField', name: text.slice(CUSTOM_PREFIX.length) }
    : undefined;
}

export type FieldSelector = SecretField | { readonly kind: 'username' };

/**
A secret selector or `login.username`, the one non-secret field a mapping may name.
*/
export function parseFieldSelector(text: string): FieldSelector | undefined {
  return text === USERNAME_SELECTOR ? { kind: 'username' } : parseSecretField(text);
}

function isLoginFieldPresent(
  login: LoginSummary | null,
  selector: Extract<FieldSelector, { kind: 'username' | 'password' | 'totp' | 'uri' }>,
): boolean {
  if (login === null) {
    return false;
  }
  switch (selector.kind) {
    case 'username': {
      return login.username !== null;
    }
    case 'password': {
      return login.hasPassword;
    }
    case 'totp': {
      return login.hasTotp;
    }
    case 'uri': {
      return login.uris[selector.position - 1] !== undefined;
    }
  }
}

/**
 * ACT-4: whether the item reports the selected field as present. Secret
 * values are never read here; the summary's flags and field list decide.
 */
export function isFieldPresent(item: ItemSummary, selector: FieldSelector): boolean {
  switch (selector.kind) {
    case 'username':
    case 'password':
    case 'totp':
    case 'uri': {
      return isLoginFieldPresent(item.login, selector);
    }
    case 'notes': {
      return item.hasNotes;
    }
    case 'card':
    case 'identity':
    case 'sshKey': {
      return item.type === selector.kind;
    }
    case 'customField': {
      return item.customFields.some((field) => field.name === selector.name);
    }
  }
}
