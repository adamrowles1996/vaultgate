/**
 * Which custom-field values look like they carry a secret, whatever the field's name (MCP-18).
 *
 * A field named "Custom Field 1" can still hold a connection string with a password in it, so the
 * name alone is not enough. A value is secret-looking when it embeds a credential in one of the
 * shapes people paste into text fields: a `key=value` or `key: value` pair (ADO.NET, ODBC, JDBC,
 * PostgreSQL keyword strings, Azure storage, service-bus and SAS strings, URL query strings,
 * JSON, HTTP headers) with a secret-looking key and a non-empty value, an address with a password
 * in it (`scheme://user:password@host`, `//user:password@host`, `user:password@host`,
 * `user/password@host`), a path segment that a label before it gives away (`secret-paths.ts`), a
 * PEM or PGP private key, or a bare token of a listed shape (`secret-tokens.ts`). The value is read
 * as written and with its percent codes decoded. Every pattern is bounded, so the scan stays linear
 * in the length of the value.
 */
import { isSecretLookingName, nameWords } from './secret-names.ts';
import { hasSecretPathSegment } from './secret-paths.ts';
import { hasToken } from './secret-tokens.ts';

/**
Values longer than this are withheld unread: no credential-free metadata needs one, and it bounds
the work a planted value can cause.
*/
const MAX_SCANNED_LENGTH = 8192;

/**
A key (a letter, then up to 40 word characters, spaces, dots or hyphens, taken as short as
possible), an optional closing quote, `=` or `:`, then a quoted, braced or bare value; a bare
value (whose first character may be anything but a space, `;`, `&` or `,`) stops at a space or
at `;`, `&`, `?` or `,`, so a URL never swallows its query.
*/
const KEY_VALUE_PAIR =
  /([a-z][\w .-]{0,40}?)["']?\s{0,8}[=:]\s{0,8}("[^"]{0,512}"|'[^']{0,512}'|\{[^}]{0,512}\}|[^\s;&,][^\s;&?,"'}]{0,511})/gi;

/**
The key and `=` of a pair, wherever it starts. The scan above reads on from the end of each value,
so it never sees a pair inside another pair's value, as in `https://host/#access_token=x` or
`note: password=x`. The value is only looked at, never consumed, so a pair that starts right after
another `=` is seen too. Only `=` counts here: colons join the parts of ordinary names, such as
`urn:…:token-type:…`.
*/
const EMBEDDED_PAIR = /([a-z][\w .-]{0,40}?)["']?\s{0,8}=(?=\s{0,8}[="'{}]{0,8}[^\s;&,="'{}])/gi;

/**
An address carrying a password: `scheme://user:password@host` or the same with no scheme, where
the user may be empty and the password may hold `;`, `=` and `,` as RFC 3986 allows, whatever comes
before the two slashes, or a
bare `user:password@host` or `user/password@host` that starts the value or follows a space, `:`,
`;`, `=` or `,` (so a URL path is never read as a user). Each branch has bounded parts, so the scan
stays linear.
*/
const ADDRESS_WITH_PASSWORD =
  /(?:\/\/[^\s/@:;=,]{0,128}:[^\s/@]{1,256}|(?<![^\s:;=,])[^\s/@:;=,]{1,128}[:/][^\s/@:;=,]{1,256})@[a-z\d[]/i;

/**
The `BEGIN … PRIVATE KEY` armour line of a pasted private key: OpenSSH and PKCS#8 alike, and
PGP, whose line ends in `BLOCK`.
*/
const PRIVATE_KEY_ARMOUR = /-{5}BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-{5}/;

/**
Words that mark a pair's key as secret on top of the name rule: they sit in connection, SAS and
header strings (`Pass=`, `sig=`, `?code=`, `Authorization: Bearer …`) but are too common to
withhold as field names.
*/
const VALUE_KEY_WORDS: ReadonlySet<string> = new Set([
  'pass',
  'sig',
  'signature',
  'sas',
  'auth',
  'authorization',
  'bearer',
  'code',
]);

/**
Characters that only wrap a value, as ODBC writes `PWD={x}` and others quote it.
*/
const VALUE_WRAPPING = /^["'{]+|["'}]+$/g;

function isSecretKey(key: string): boolean {
  return isSecretLookingName(key) || nameWords(key).some((word) => VALUE_KEY_WORDS.has(word));
}

function hasSecretPair(value: string): boolean {
  for (const [, key = '', raw = ''] of value.matchAll(KEY_VALUE_PAIR)) {
    if (raw.replaceAll(VALUE_WRAPPING, '').trim().length > 0 && isSecretKey(key)) {
      return true;
    }
  }
  for (const [, key = ''] of value.matchAll(EMBEDDED_PAIR)) {
    if (isSecretKey(key)) {
      return true;
    }
  }
  return false;
}

function hasShape(value: string): boolean {
  return (
    ADDRESS_WITH_PASSWORD.test(value) ||
    PRIVATE_KEY_ARMOUR.test(value) ||
    hasToken(value) ||
    hasSecretPair(value) ||
    hasSecretPathSegment(value, isSecretKey)
  );
}

/**
The percent code of a printable ASCII character. Decoding only these never fails on a malformed one.
*/
const PERCENT_CODE = /%([2-7][\da-f])/gi;

/**
The percent code of any other byte: a line break, or part of a letter outside ASCII.
*/
const OTHER_PERCENT_CODE = /%[0189a-f][\da-f]/gi;

/**
Reads the value twice when it holds such a code: as written, where the code may be part of a
password, and with a space for the code, whose last digit would otherwise join the word after it.
*/
function hasEmbeddedSecret(value: string): boolean {
  const spaced = value.replaceAll(OTHER_PERCENT_CODE, ' ');
  return hasShape(value) || (spaced !== value && hasShape(spaced));
}

/**
How many times percent codes are decoded: an address inside the query of an address inside another.
*/
const MAX_DECODES = 3;

function decodePercentCodes(value: string): string {
  return value.replaceAll(PERCENT_CODE, (_, code: string) =>
    String.fromCodePoint(Number.parseInt(code, 16)),
  );
}

/**
True when a text value embeds a credential: a secret-looking pair, an address with a password, a
labelled path segment, a private key or a bare token, as written or behind percent codes.
*/
export function isSecretLookingValue(value: string): boolean {
  if (value.length > MAX_SCANNED_LENGTH || hasEmbeddedSecret(value)) {
    return true;
  }
  let text = value;
  for (let pass = 0; pass < MAX_DECODES; pass += 1) {
    const decoded = decodePercentCodes(text);
    if (decoded === text) {
      return false;
    }
    if (hasEmbeddedSecret(decoded)) {
      return true;
    }
    text = decoded;
  }
  return false;
}
