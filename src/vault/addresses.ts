/**
 * Addresses a vault item holds, made safe to show: people paste a login, a key or a whole
 * connection string into an address, and neither a metadata tool (MCP-23) nor an operator page
 * (ACT-2, ACT-5) may carry it, not even in the value of an option.
 */
import { uriSelector } from './fields.ts';
import { isSecretLookingValue } from './secret-values.ts';

const WEB_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

/**
The text as a URL that names a host. `db.example.com:1433` parses as one whose scheme is the host
name, with no host at all, and is not.
*/
export function urlWithHost(text: string): URL | undefined {
  const url = URL.parse(text);
  return url === null || url.hostname === '' ? undefined : url;
}

export function isWebUrl(text: string): boolean {
  const url = urlWithHost(text);
  return url !== undefined && WEB_PROTOCOLS.has(url.protocol);
}

/**
An address written with no scheme, `//host/path`, which a URL parser reads only against a base.
*/
const NO_SCHEME = /^\s*[/\\]{2}/;

function namedUrl(text: string): URL | undefined {
  return urlWithHost(NO_SCHEME.test(text) ? `https:${text.trimStart()}` : text);
}

/**
True when the text is a URL, with a scheme or without one, that has a user name or a password in it.
*/
export function hasLogin(text: string): boolean {
  const url = namedUrl(text);
  return url !== undefined && (url.username !== '' || url.password !== '');
}

/**
 * What of an address may be shown: all of it when nothing in it looks secret, else only the
 * part a connection keeps, a web address without its login, query and fragment or another
 * address's host and port. Nothing when that part still looks secret or cannot be told apart.
 */
export function safeAddress(text: string): string | undefined {
  if (!hasLogin(text) && !isSecretLookingValue(text)) {
    return text;
  }
  const url = namedUrl(text);
  if (url === undefined) {
    return undefined;
  }
  const safe = isWebUrl(text) ? `${url.origin}${url.pathname}` : url.host;
  return isSecretLookingValue(safe) ? undefined : safe;
}

/**
 * How a list names an address: its host, or the address as written when it names none and could
 * hold no login.
 */
export function addressLabel(text: string): string {
  const label = namedUrl(text)?.host ?? text;
  return label.includes('@') || isSecretLookingValue(label) ? 'address hidden' : label;
}

export interface ShownAddresses {
  /**
  Every address in the item's order, each whole or as its safe part; one with no safe part is absent.
  */
  readonly shown: readonly string[];
  /**
  The `get_secret` field of each address that is not shown whole.
  */
  readonly withheld: readonly string[];
}

/**
MCP-23: a login's addresses as metadata may carry them.
*/
export function shownAddresses(uris: readonly string[]): ShownAddresses {
  const parts = uris.map((held, index) => ({ held, safe: safeAddress(held), position: index + 1 }));
  return {
    shown: parts.flatMap(({ safe }) => (safe === undefined ? [] : [safe])),
    withheld: parts
      .filter(({ held, safe }) => safe !== held)
      .map(({ position }) => uriSelector(position)),
  };
}
