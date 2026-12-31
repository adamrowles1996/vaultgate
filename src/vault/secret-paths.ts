/**
 * Secrets in the path of an address (MCP-18): a password-reset link, an invitation or a webhook
 * carries its secret as a path segment, after a segment that says what it is, as in
 * `/reset/<secret>` or `/token/<secret>`. The label alone is ordinary (`/token/refresh`), and so is
 * an opaque segment alone (`/items/<id>`); only the two together count.
 */
import { nameWords } from './secret-names.ts';

/**
Words that announce a secret when they name the path segment before it, on top of the words that
mark the key of a pair.
*/
const PATH_LABEL_WORDS: ReadonlySet<string> = new Set([
  'reset',
  'invite',
  'invitation',
  'activate',
  'activation',
  'verify',
  'verification',
  'confirm',
  'confirmation',
  'magic',
  'otp',
  'hook',
  'hooks',
  'webhook',
  'webhooks',
]);

/**
A path segment and the one after it. A segment after two slashes is a host, not a label, unless the
slashes follow a name: that is a doubled slash inside a path. The second is only looked at, never
consumed, so it can be the label of a third; both are bounded, so the scan stays linear.
*/
const PATH_PAIR = /(?<!(?<![\w.-])\/)\/(\w[\w.-]{0,40})(?=\/{1,2}([^\s/?#&;,"'<>]{8,512}))/g;

/**
A run of eight or more letters and digits with a letter and two digits in it, which words, versions,
dates and names such as `oauth2callback` are not.
*/
const MIXED_RUN = /(?=[a-z]*\d[a-z]*\d)(?=\d*[a-z])[a-z\d]{8}/i;

/**
A long segment in upper case, lower case and digits, however `-` and `_` divide it.
*/
const LONG_MIXED = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{20}/;

/**
Twenty-four letters in a row: longer than the words of a path.
*/
const LONG_RUN = /[a-z]{24}/i;

function isOpaque(segment: string): boolean {
  return MIXED_RUN.test(segment) || LONG_MIXED.test(segment) || LONG_RUN.test(segment);
}

/**
True when a path segment that looks random follows one that names a secret, by `isSecretKey` or by
the words above.
*/
export function hasSecretPathSegment(
  value: string,
  isSecretKey: (label: string) => boolean,
): boolean {
  for (const [, label = '', segment = ''] of value.matchAll(PATH_PAIR)) {
    if (
      isOpaque(segment) &&
      (isSecretKey(label) || nameWords(label).some((word) => PATH_LABEL_WORDS.has(word)))
    ) {
      return true;
    }
  }
  return false;
}
