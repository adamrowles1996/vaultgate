/**
 * Which items the relay answers (RELAY-4) and how a lookup term finds one
 * (RELAY-6). Everything outside the scope is answered exactly as a missing
 * item, so a caller cannot even learn that it exists.
 */
import { ok } from '../result.ts';

import type { RelayRegistration } from '../auth/relay-registration.ts';
import type { ItemSummary, VaultClient, VaultResult } from '../vault/client.ts';

export interface RelayScope {
  /**
  Lower-cased collection ids; an item in any of them is in scope.
  */
  readonly collections: ReadonlySet<string>;
  /**
  Lower-cased item ids in scope whatever their collections.
  */
  readonly items: ReadonlySet<string>;
  /**
  RELAY-12: every live login and secure note, listed or not.
  */
  readonly all: boolean;
}

export type Resolution =
  | { readonly kind: 'one'; readonly item: ItemSummary }
  // For the audit log alone: the reply never says that other items matched.
  | { readonly kind: 'none'; readonly reason: 'not_found' | 'other_name' }
  | { readonly kind: 'many'; readonly ids: readonly string[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
How many matches a search reads before the scope filter; the vault returns them all anyway.
*/
const SEARCH_LIMIT = 500;

export function createScope(
  collections: readonly string[],
  items: readonly string[],
  isWholeVault = false,
): RelayScope {
  return {
    collections: new Set(collections.map((id) => id.toLowerCase())),
    items: new Set(items.map((id) => id.toLowerCase())),
    all: isWholeVault,
  };
}

/**
RELAY-4, RELAY-12: a live login or secure note, listed by id, held in a listed collection, or any with the whole-vault scope.
*/
export function isInScope(scope: RelayScope, item: ItemSummary): boolean {
  // RELAY-20: control-plane credentials are excluded even if a collection
  // or explicit id accidentally includes them, including the migration mode.
  if (/tailscale|tailnet/i.test(item.name)) {
    return false;
  }
  const isServedType = item.type === 'login' || item.type === 'secureNote';
  const isListed =
    scope.all ||
    scope.items.has(item.id.toLowerCase()) ||
    item.collectionIds.some((id) => scope.collections.has(id.toLowerCase()));
  return item.deletedDate === null && isServedType && isListed;
}

/**
 * RELAY-6: the in-scope items a term finds. A UUID reads that one item; any
 * other term is the vault's own search, filtered to the scope. The search
 * looks beyond names (usernames, URIs, notes), so `resolveOne` decides which
 * match, if any, is the item a lookup asked for.
 */
export async function findInScope(
  vault: VaultClient,
  scope: RelayScope,
  term: string,
  registration?: RelayRegistration,
): VaultResult<readonly ItemSummary[]> {
  // RELAY-22: a full-access registration reads the whole global scope; a
  // scoped one (RELAY-20) reads only its intersection with that scope.
  const isAllowed = (item: ItemSummary): boolean =>
    isInScope(scope, item) &&
    (registration === undefined ||
      registration.access === 'full' ||
      isInScope(createScope(registration.collections, registration.items), item));
  if (UUID.test(term)) {
    const item = await vault.getItem(term);
    if (!item.ok) {
      return item.error.code === 'not_found' ? ok([]) : item;
    }
    return ok(isAllowed(item.value) ? [item.value] : []);
  }
  const found = await vault.searchItems({ text: term, limit: SEARCH_LIMIT });
  return found.ok ? ok(found.value.filter((item) => isAllowed(item))) : found;
}

/**
 * RELAY-6: the item a term names. The vault's search is loose, so a match
 * answers only when its name is the term (ignoring case and surrounding
 * space), however few matches there are: a lone match with another name is a
 * different item, and its secret must never answer for the one asked for.
 */
export function resolveOne(term: string, matches: readonly ItemSummary[]): Resolution {
  const wanted = term.trim().toLowerCase();
  const named = UUID.test(term)
    ? matches
    : matches.filter((item) => item.name.trim().toLowerCase() === wanted);
  const [first, second] = named;
  if (first === undefined) {
    return { kind: 'none', reason: matches.length === 0 ? 'not_found' : 'other_name' };
  }
  return second === undefined
    ? { kind: 'one', item: first }
    : { kind: 'many', ids: named.map((item) => item.id) };
}
