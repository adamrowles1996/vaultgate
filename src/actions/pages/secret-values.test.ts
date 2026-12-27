import { describe, expect, it } from 'vitest';

import { createPagesHarness, signedInOperator } from '../../test-support/actions-pages.ts';
import { compact, pageText } from '../../test-support/identity-app.ts';
import { InMemoryVaultClient } from '../../test-support/in-memory-vault-client.ts';
import { FIXTURE_ITEMS } from '../../test-support/vault-fixture.ts';

import type { CustomFieldSummary } from '../../vault/client.ts';

/**
A made-up secret that every planted value holds, so one search of a page finds any that leaks.
*/
const CANARY = 'c4n4ry7Zq9'.repeat(4);
const TOKEN = ['ghp', CANARY].join('_');

const FIELDS: readonly CustomFieldSummary[] = [
  { name: 'Environment', kind: 'text', value: 'production' },
  { name: 'API key', kind: 'text', value: CANARY },
  { name: 'Custom Field 1', kind: 'text', value: TOKEN },
  { name: 'Custom Field 2', kind: 'text', value: `Server=db.example.com;Password=${CANARY};` },
  { name: 'Portal', kind: 'text', value: `https://${CANARY}@portal.example.com/start` },
  { name: 'Webhook', kind: 'text', value: `https://hooks.example.com/in/${TOKEN}` },
];

const URIS: readonly string[] = [
  `svc:${CANARY}@db.example.com:5432`,
  `https://svc:${CANARY}@app.example.com/login?code=${CANARY}`,
  `//svc:${CANARY}@files.example.com/x`,
  `https://sso.example.com/cb#access_token=${CANARY}`,
];

function plantedVault(): InMemoryVaultClient {
  return new InMemoryVaultClient(
    FIXTURE_ITEMS.map((item) => ({
      ...item,
      summary: {
        ...item.summary,
        ...(item.summary.login !== null && { login: { ...item.summary.login, uris: URIS } }),
        customFields: FIELDS,
      },
    })),
  );
}

describe('a secret in an item’s text fields and addresses', () => {
  it('ACT-5 never reaches the item search', async () => {
    const { browser } = await signedInOperator(createPagesHarness({ vault: plantedVault() }));
    const page = await pageText(browser, '/account/actions/new?connector=sql&kind=mssql&q=example');
    expect(page).toContain('Example Login');
    expect(page).toContain('address hidden');
    expect(page).not.toContain(CANARY);
  });

  it.each(['sql&kind=mssql', 'ssh&kind=ssh', 'http&kind=http', 'winrm&kind=winrm'])(
    'ACT-2 ACT-4 never reaches the form of connector=%s, which still offers every field and the safe addresses',
    async (connector) => {
      const { browser } = await signedInOperator(createPagesHarness({ vault: plantedVault() }));
      const page = compact(
        await pageText(browser, `/account/actions/new?connector=${connector}&item=item-login`),
      );
      expect(page).not.toContain(CANARY);
      expect(page).toContain(
        '<option value="https://app.example.com/login" selected>https://app.example.com/login · address 2</option>',
      );
      expect(page).toContain('https://portal.example.com/start · field Portal');
      for (const { name } of FIELDS.slice(1)) {
        expect(page).toContain(`${name} · secret</option>`);
      }
    },
  );

  it('ACT-2 copies the safe address in when it is chosen', async () => {
    const harness = createPagesHarness({
      vault: plantedVault(),
      addresses: { 'app.example.com': ['93.184.216.34'] },
    });
    const { browser, csrf } = await signedInOperator(harness);
    const saved = await browser.submit('/account/actions', {
      csrf,
      connector: 'http',
      name: 'portal',
      description: 'The portal API',
      'credential.item_id': 'item-login',
      'destination.base_url': '',
      address_from: 'https://app.example.com/login',
      'credential.mode': 'bearer',
      'credential.field': 'custom.Custom Field 1',
      'policy.allowed_methods': 'GET',
      'policy.allowed_paths': '/v1/*',
      'policy.operations.read': 'on',
      'policy.timeout_ms': '30000',
    });
    expect(saved.status).toBe(303);
    const target = harness.actions.engine.targets.get('id-1');
    expect(target?.destination).toMatchObject({ base_url: 'https://app.example.com/login' });
    expect(target?.credential.mapping).toMatchObject({ field: 'custom.Custom Field 1' });
  });
});
