import { describe, expect, it } from 'vitest';

import { FakeBwServe } from '../test-support/fake-bw-serve.ts';
import { FIXTURE_IDS } from '../test-support/fake-vault-fixture.ts';
import { ManualClock } from '../test-support/manual-clock.ts';
import { unwrapFail, unwrapOk } from '../test-support/result.ts';

import { BwServeApi } from './api.ts';
import { BwServeVaultClient } from './vault-client.ts';

const ID = FIXTURE_IDS.login;

function clientFor(fake: FakeBwServe): { client: BwServeVaultClient; clock: ManualClock } {
  const clock = new ManualClock();
  const api = new BwServeApi(() => 'http://127.0.0.1:4242', fake.fetch);
  return { client: new BwServeVaultClient({ api, clock }), clock };
}
describe('currentItem', () => {
  it('VAULT-22 syncs, then waits out the moment in which the item reads as missing', async () => {
    const fake = new FakeBwServe();
    const { client, clock } = clientFor(fake);
    const item = fake.items.get(ID) ?? {};
    fake.items.delete(ID);
    const pending = client.currentItem(ID);
    await clock.advance(300);
    fake.items.set(ID, item);
    await clock.advance(100);
    expect(unwrapOk(await pending).id).toBe(ID);
    expect(fake.requestsTo('/sync')).toHaveLength(1);
  });

  it('VAULT-22 believes not_found after two seconds', async () => {
    const { client, clock } = clientFor(new FakeBwServe());
    const pending = client.currentItem('no-such-item');
    await clock.advance(2000);
    expect(unwrapFail(await pending).code).toBe('not_found');
  });

  it('VAULT-22 reads nothing when the sync fails', async () => {
    const fake = new FakeBwServe();
    fake.override('POST', '/sync', 'garbage');
    const { client } = clientFor(fake);
    expect(unwrapFail(await client.currentItem(ID)).code).toBe('vault_protocol_error');
    expect(fake.requestsTo(`/object/item/${ID}`)).toStrictEqual([]);
  });
});
