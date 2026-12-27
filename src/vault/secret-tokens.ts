// cspell:ignore abeprs dckr GOCSPX opru pypi scim svcacct tskey whsec xapp
/**
 * Tokens recognisable on their own, with no label beside them (MCP-18).
 *
 * Many providers start their tokens with a fixed prefix, so a bare token pasted into a text field
 * can be told from ordinary text. This list is finite and written out: a token of any other shape
 * is found only through its field's name or a label in the value. A prefix counts only at the
 * documented or observed length and when no letter, digit, `_` or `-` comes before it, so the
 * prefix in a sentence, a placeholder or a longer word stays readable. Every pattern is a fixed
 * prefix and one or two bounded runs, so the scan stays linear in the length of the value.
 */
import { z } from 'zod';

const TOKEN_PATTERNS: readonly RegExp[] = [
  // GitHub: classic, OAuth, user and refresh tokens; installation tokens, which may hold a JWT; fine-grained.
  /(?<![\w-])gh[opru]_[A-Za-z\d]{36}/,
  /(?<![\w-])ghs_\w{36}/,
  /(?<![\w-])github_pat_\w{40}/,
  // GitLab: personal, project and group access tokens; deploy tokens; runner tokens.
  /(?<![\w-])gl(?:pat|dt|rt)-[\w-]{20}/,
  // `sk-` API keys: unnamed ones are one unbroken run, named ones may hold `_` and `-`.
  /(?<![\w-])sk-[A-Za-z\d]{32}/,
  /(?<![\w-])sk-(?:proj|svcacct|admin|ant|or)-[\w-]{32}/,
  // Slack.
  /(?<![\w-])(?:xox[abeprs]|xapp)-[\w-]{20}/,
  // AWS access key ids, long-term and temporary: exactly twenty characters.
  /(?<![\w-])A(?:KI|SI)A[A-Z2-7]{16}(?![\w-])/,
  // Google API keys and OAuth client secrets.
  /(?<![\w-])AIza[\w-]{35}(?![\w-])/,
  /(?<![\w-])GOCSPX-[\w-]{28}(?![\w-])/,
  // Stripe secret, restricted and webhook signing keys; a `pk_` key is public.
  /(?<![\w-])(?:[rs]k_(?:live|test)|whsec)_[A-Za-z\d]{24}/,
  // SendGrid.
  /(?<![\w-])SG\.[\w-]{22}\.[\w-]{43}/,
  // Tailscale.
  /(?<![\w-])tskey-(?:api|auth|client|scim|webhook)-[\w-]{20}/,
  // HubSpot private apps: a region, then a UUID. HubSpot documents `na1`; the source for `eu1` is
  // posts on its community forum.
  /(?<![\w-])pat-(?:eu|na)1-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/,
  // Shopify Admin API and delegate access tokens.
  /(?<![\w-])shp(?:at|pa)_[A-Za-z\d]{20}/,
  // Package and model registries.
  /(?<![\w-])npm_[A-Za-z\d]{36}/,
  /(?<![\w-])pypi-[\w-]{50}/,
  /(?<![\w-])hf_[A-Za-z\d]{34}/,
  /(?<![\w-])dckr_pat_[\w-]{27}/,
  // vaultgate's own authorization codes, access tokens, relay caller tokens and refresh tokens.
  /(?<![\w-])vg_(?:ac|at|rc|rt)_[\w-]{43}/,
];

/**
The first part of a signed JSON Web Token: `eyJ` is how a JSON object starts in base64url, and
a payload that is one and a signature follow it.
*/
const JWT_HEADER = /(?<![\w-])eyJ[\w-]{8,2048}(?=\.eyJ[\w-]{2,6144}\.[\w-]{16})/g;

const joseHeaderSchema = z.object({ alg: z.string() });

/**
True when the part decodes to a JSON object naming its algorithm, as RFC 7515 requires of one.
*/
function isJoseHeader(part: string): boolean {
  try {
    const header: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return joseHeaderSchema.safeParse(header).success;
  } catch {
    return false;
  }
}

function hasSignedJwt(value: string): boolean {
  for (const [part] of value.matchAll(JWT_HEADER)) {
    if (isJoseHeader(part)) {
      return true;
    }
  }
  return false;
}

/**
True when the value holds a token of a listed shape, whatever is written around it.
*/
export function hasToken(value: string): boolean {
  return TOKEN_PATTERNS.some((pattern) => pattern.test(value)) || hasSignedJwt(value);
}
