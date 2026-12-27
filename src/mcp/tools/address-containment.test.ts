import { describe, expect, it } from 'vitest';

import { SCOPES } from '../../scopes/registry.ts';
import { InMemoryVaultClient } from '../../test-support/in-memory-vault-client.ts';
import { callTool } from '../../test-support/mcp-client.ts';
import { createTestApp } from '../../test-support/test-app.ts';
import { FIXTURE_ITEMS } from '../../test-support/vault-fixture.ts';

/**
A made-up secret that every planted address holds.
*/
const CANARY = 'c4n4ry7Zq9'.repeat(4);
const TOKEN = ['ghp', CANARY].join('_');

const URIS: readonly string[] = [
  'https://app.example.com/login?next=1',
  `https://svc:${CANARY}@app.example.com/admin`,
  `//svc:${CANARY}@files.example.com/x`,
  `https://sso.example.com/cb#access_token=${CANARY}`,
  `https://hooks.example.com/in/${TOKEN}`,
];
const SHOWN = [
  'https://app.example.com/login?next=1',
  'https://app.example.com/admin',
  'files.example.com',
  'https://sso.example.com/cb',
];
const WITHHELD = ['login.uri.2', 'login.uri.3', 'login.uri.4', 'login.uri.5'];

function session(): (name: string, input: unknown) => ReturnType<typeof callTool> {
  const vault = new InMemoryVaultClient(
    FIXTURE_ITEMS.map((item) => ({
      ...item,
      summary: {
        ...item.summary,
        ...(item.summary.id === 'item-login' &&
          item.summary.login !== null && { login: { ...item.summary.login, uris: URIS } }),
      },
    })),
  );
  const { app, verifier } = createTestApp({ vault });
  const token = verifier.issue({ scopes: [...SCOPES] });
  return (name, input) => callTool(app, name, input, { token });
}

describe('a secret in a login address', () => {
  it.each([
    ['search_items', { query: 'Example Login' }],
    ['get_item', { item_id: 'item-login' }],
    ['update_item', { item_id: 'item-login', favorite: false }],
  ])('MCP-23 %s returns the safe part and names what it withheld', async (name, input) => {
    const outcome = await session()(name, input);
    expect(outcome.isError).toBe(false);
    expect(outcome.text).not.toContain(CANARY);
    const output = outcome.structuredContent as { item?: unknown; items?: unknown[] };
    expect(output.item ?? output.items?.[0]).toMatchObject({
      id: 'item-login',
      login: { uris: SHOWN, redacted_uris: WITHHELD },
    });
  });

  it('MCP-23 get_secret still reads each address whole, by the name the summary gave', async () => {
    const call = session();
    for (const [index, field] of WITHHELD.entries()) {
      const outcome = await call('get_secret', { item_id: 'item-login', field });
      expect(outcome.structuredContent).toStrictEqual({ kind: 'text', value: URIS[index + 1] });
    }
    const missing = await call('get_secret', { item_id: 'item-login', field: 'login.uri.6' });
    expect(missing.isError).toBe(true);
  });
});
