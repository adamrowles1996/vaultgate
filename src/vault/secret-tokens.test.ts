// cspell:ignore AKIA ASIAPACIFICREGIONHEAD dckr gldt glpat glrt GOCSPX NWBK pypi SCIM shpat shppa SLOVAKIAREGIONALOFFICE svcacct tskey whsec xapp xoxa xoxb xoxe xoxp xoxr xoxs
import { describe, expect, it } from 'vitest';

import { hasToken } from './secret-tokens.ts';
import { isSecretLookingValue } from './secret-values.ts';

const FILLER = 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY3zA5bC7dE9fG1hJ3kL5mN7pQ9rS2tU4v';

/**
Made-up token bodies: every token here is joined when the test runs, so the file holds none whole.
*/
function filler(length: number): string {
  return FILLER.repeat(3).slice(0, length);
}

function hex(length: number): string {
  return '0a1b2c3d'.repeat(8).slice(0, length);
}

function encoded(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

const UUID = [hex(8), hex(4), hex(4), hex(4), hex(12)].join('-');
const HEADER = encoded({ typ: 'JWT', alg: 'HS256' });
const PAYLOAD = encoded({ sub: 'made-up' });
const JWT = [HEADER, PAYLOAD, filler(43)].join('.');
const AWS_BODY = 'ABCDEFGH234567JK';

/**
Each listed shape: what it is, its prefix and the shortest body that counts.
*/
const TOKENS: readonly (readonly [name: string, prefix: string, body: string])[] = [
  ['GitHub classic', 'ghp_', filler(36)],
  ['GitHub OAuth', 'gho_', filler(36)],
  ['GitHub refresh', 'ghr_', filler(36)],
  ['GitHub user', 'ghu_', filler(36)],
  ['GitHub installation', 'ghs_', filler(36)],
  ['GitHub stateless installation', 'ghs_', `12345_${JWT}`],
  ['GitHub fine-grained', 'github_pat_', `${filler(22)}_${filler(17)}`],
  ['GitLab access', 'glpat-', filler(20)],
  ['GitLab deploy', 'gldt-', filler(20)],
  ['GitLab runner', 'glrt-', filler(20)],
  ['sk- unnamed', 'sk-', filler(32)],
  ['sk- project', 'sk-proj-', `${filler(15)}_${filler(16)}`],
  ['sk- service account', 'sk-svcacct-', filler(32)],
  ['sk- admin', 'sk-admin-', filler(32)],
  ['sk- ant', 'sk-ant-', `api03-${filler(26)}`],
  ['sk- or', 'sk-or-', `v1-${hex(29)}`],
  ['Slack app-level', 'xapp-', `1-${filler(18)}`],
  ['Slack legacy workspace', 'xoxa-', filler(20)],
  ['Slack bot', 'xoxb-', `123456789012-${filler(7)}`],
  ['Slack configuration', 'xoxe-', filler(20)],
  ['Slack user', 'xoxp-', filler(20)],
  ['Slack legacy refresh', 'xoxr-', filler(20)],
  ['Slack session', 'xoxs-', filler(20)],
  ['AWS long-term key id', 'AKIA', AWS_BODY],
  ['AWS temporary key id', 'ASIA', AWS_BODY],
  ['Google API key', 'AIza', filler(35)],
  ['Google client secret', 'GOCSPX-', filler(28)],
  ['Stripe secret, live', 'sk_live_', filler(24)],
  ['Stripe secret, test', 'sk_test_', filler(24)],
  ['Stripe restricted, live', 'rk_live_', filler(24)],
  ['Stripe restricted, test', 'rk_test_', filler(24)],
  ['Stripe webhook', 'whsec_', filler(24)],
  ['SendGrid', 'SG.', `${filler(22)}.${filler(43)}`],
  ['Tailscale API', 'tskey-api-', `${filler(12)}-${filler(7)}`],
  ['Tailscale auth', 'tskey-auth-', filler(20)],
  ['Tailscale client', 'tskey-client-', filler(20)],
  ['Tailscale SCIM', 'tskey-scim-', filler(20)],
  ['Tailscale webhook', 'tskey-webhook-', filler(20)],
  ['HubSpot private app, EU', 'pat-eu1-', UUID],
  ['HubSpot private app, NA', 'pat-na1-', UUID],
  ['Shopify Admin API', 'shpat_', filler(20)],
  ['Shopify delegate', 'shppa_', filler(20)],
  ['npm', 'npm_', filler(36)],
  ['PyPI', 'pypi-', filler(50)],
  ['Hugging Face', 'hf_', filler(34)],
  ['Docker Hub', 'dckr_pat_', filler(27)],
  ['vaultgate code', 'vg_ac_', filler(43)],
  ['vaultgate access', 'vg_at_', filler(43)],
  ['vaultgate refresh', 'vg_rt_', filler(43)],
  ['vaultgate relay caller', 'vg_rc_', filler(43)],
  ['JSON Web Token', 'eyJ', JWT.slice(3)],
];

describe('a bare token in a text value', () => {
  it.each(TOKENS)('MCP-18 finds a %s token wherever it is written', (_name, prefix, body) => {
    const token = `${prefix}${body}`;
    for (const value of [
      token,
      ` ${token}\n`,
      `use ${token} for the build`,
      `"${token}"`,
      `(${token})`,
      `https://api.example.com/hook/${token}`,
    ]) {
      expect(isSecretLookingValue(value)).toBe(true);
    }
  });

  it.each(TOKENS)(
    'MCP-18 leaves a cut-short %s token or a longer word readable',
    (name, prefix, body) => {
      const short = name === 'GitHub stateless installation' ? '12345_eyJ' : body.slice(0, -1);
      const cut =
        name === 'JSON Web Token' ? [HEADER, PAYLOAD, 'short'].join('.') : `${prefix}${short}`;
      expect(hasToken(cut)).toBe(false);
      expect(hasToken(prefix)).toBe(false);
      expect(hasToken(`token starts ${prefix}, see notes`)).toBe(false);
      expect(hasToken(`a${prefix}${body}`)).toBe(false);
    },
  );

  it.each([
    ['ghp_xxxxxxxx'],
    ['sk-...'],
    ['xoxb-your-token'],
    ['glpat-<token>'],
    ['AKIA****************'],
    ['sk_test_mode'],
    ['npm_config_registry'],
    ['npm_lifecycle_event'],
    ['hf_hub_download'],
    ['pat-na1-region'],
    ['pat-eu1-region'],
    ['tskey-auth-reusable'],
    [`task-${hex(32)}`],
    [`disk-${hex(32)}`],
    ['risk-assessment'],
    ['desk-booking-system'],
    ['sk-learn'],
    ['sk-SK'],
    ['sk-loading-indicator-for-the-main-page-header'],
    ['sk-administration-team'],
    ['SLOVAKIA'],
    ['SLOVAKIAREGIONALOFFICE'],
    ['ASIAPACIFICREGIONHEAD'],
    ['pypi-mirror.example.com'],
    ['pypi-server-internal-eu-west'],
    ['https://app.example.com/login'],
    ['https://example.com/a/very-long-path-with-many-hyphenated-words-in-it-2026-12-23'],
    ['https://gitlab.example.com/group/project/-/pipelines'],
    ['db.example.com:1433'],
    ['10.0.0.5'],
    ['[fd00::5]:5432'],
    [String.raw`server.example.com\SQL2019`],
    [UUID],
    [hex(40)],
    [`sha256:${hex(64)}`],
    ['GB29NWBK60161331926819'],
    ['arn:aws:iam::123456789012:role/reader'],
    ['cus_ABC123def456'],
    [`pk_live_${filler(24)}`],
    [`ssh-ed25519 ${filler(68)} ops@example`],
    [`SHA256:${filler(43)}`],
    ['+44 1632 960123'],
    ['ops@example.com'],
    ['Expires 2027-05-31'],
    ['Renewed 1 March; ask the service desk'],
  ])('MCP-18 leaves the ordinary text %j readable', (value) => {
    expect(isSecretLookingValue(value)).toBe(false);
  });

  it('MCP-18 takes three parts for a JSON Web Token only when the first names its algorithm', () => {
    const noAlgorithm = encoded({ typ: 'JWT', kid: 'made-up' });
    const notJson = `eyJ${filler(20)}`;
    expect(hasToken([noAlgorithm, PAYLOAD, filler(43)].join('.'))).toBe(false);
    expect(hasToken([notJson, PAYLOAD, filler(43)].join('.'))).toBe(false);
    expect(hasToken([HEADER, PAYLOAD].join('.'))).toBe(false);
    expect(hasToken([notJson, HEADER, PAYLOAD, filler(43)].join('.'))).toBe(true);
  });

  it('MCP-18 scans a long value of near misses in linear time', () => {
    const nearMisses = [
      ...TOKENS.map(([, prefix, body]) => `${prefix}${body.slice(0, -1)} `),
      ...TOKENS.map(([, prefix]) => prefix),
      `${HEADER}.`,
      `${HEADER}.${PAYLOAD}.`,
      'eyJ',
      '.eyJ',
      `eyJ${'a'.repeat(4000)}.`,
      '-',
      '_',
      'a',
    ];
    const started = performance.now();
    for (const text of nearMisses) {
      hasToken(text.repeat(Math.ceil(8192 / text.length)).slice(0, 8192));
    }
    expect(performance.now() - started).toBeLessThan(500);
  });
});
