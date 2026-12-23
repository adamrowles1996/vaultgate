/**
 * Addresses a vault item holds, made safe to draw (ACT-2, ACT-5): people paste a login, a key or
 * a whole connection string into an address, and a page must never carry it, not even in the value
 * of an option.
 */
import { isSecretLookingValue } from '../../vault/secret-values.ts';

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
True when the text is a URL with a user name or a password in it.
*/
export function hasLogin(text: string): boolean {
  const url = urlWithHost(text);
  return url !== undefined && (url.username !== '' || url.password !== '');
}

/**
 * What of an address may be offered: all of it when nothing in it looks secret, else only the
 * part a connection keeps, a web address without its login, query and fragment or another
 * address's host and port. Nothing when that part still looks secret or cannot be told apart.
 */
export function safeAddress(text: string): string | undefined {
  if (!hasLogin(text) && !isSecretLookingValue(text)) {
    return text;
  }
  const url = urlWithHost(text);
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
  const label = urlWithHost(text)?.host ?? text;
  return label.includes('@') || isSecretLookingValue(label) ? 'address hidden' : label;
}
