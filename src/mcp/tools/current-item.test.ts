import { describe, expect, it } from 'vitest';

import { InMemoryVaultClient } from '../../test-support/in-memory-vault-client.ts';
import { unwrapFail, unwrapOk } from '../../test-support/result.ts';
import { createSyncBudget } from '../../vault/sync-budget.ts';

import { currentItem } from './current-item.ts';

const ID = 'item-login';

describe('currentItem', () => {
  it('MCP-27 syncs five times, then not again until 90 seconds have passed', async () => {
    let now = 0;
    let syncs = 0;
    const vault = new InMemoryVaultClient();
    vault.sync = (): ReturnType<InMemoryVaultClient['sync']> => {
      syncs += 1;
      return Promise.resolve({ ok: true, value: undefined });
    };
    const settings = {
      writeOrganizations: [],
      syncBudget: createSyncBudget(() => now),
      now: () => now,
    };
    for (let call = 0; call < 5; call += 1) {
      expect(unwrapOk(await currentItem(vault, ID, settings)).id).toBe(ID);
    }
    expect(unwrapFail(await currentItem(vault, ID, settings)).code).toBe('rate_limited');
    now = 89_999;
    expect(unwrapFail(await currentItem(vault, ID, settings)).code).toBe('rate_limited');
    expect(syncs).toBe(5);
    now = 90_000;
    expect(unwrapOk(await currentItem(vault, ID, settings)).id).toBe(ID);
    expect(unwrapFail(await currentItem(vault, ID, settings)).code).toBe('rate_limited');
    expect(syncs).toBe(6);
  });
});
