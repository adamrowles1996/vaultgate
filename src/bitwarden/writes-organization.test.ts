import { describe, expect, it } from 'vitest';

import { FakeBwServe } from '../test-support/fake-bw-serve.ts';
import { CANARY, FIXTURE_IDS } from '../test-support/fake-vault-fixture.ts';
import { ManualClock } from '../test-support/manual-clock.ts';
import { unwrapFail, unwrapOk } from '../test-support/result.ts';

import { BwServeApi } from './api.ts';
import { BwServeVaultClient } from './vault-client.ts';

const SHARED = {
  id: FIXTURE_IDS.collection,
  name: 'Shared',
  organizationId: FIXTURE_IDS.organization,
};
const MOVE_PATH = `/move/${FIXTURE_IDS.secureNote}/${FIXTURE_IDS.organization}`;

function clientFor(fake: FakeBwServe): { client: BwServeVaultClient; clock: ManualClock } {
  const clock = new ManualClock();
  const api = new BwServeApi(() => 'http://127.0.0.1:4242', fake.fetch);
  return { client: new BwServeVaultClient({ api, clock }), clock };
}

describe('createItem in a collection', () => {
  it('MCP-19 sends the organisation and the one collection, and reports them back', async () => {
    const fake = new FakeBwServe();
    const { client } = clientFor(fake);
    const created = unwrapOk(
      await client.createItem({ type: 'secureNote', name: 'Shared note', collection: SHARED }),
    );
    expect(created).toMatchObject({
      organizationId: FIXTURE_IDS.organization,
      collectionIds: [FIXTURE_IDS.collection],
    });
    const post = fake.requests.find((request) => request.path === '/object/item');
    expect(post?.body).toMatchObject({
      organizationId: FIXTURE_IDS.organization,
      collectionIds: [FIXTURE_IDS.collection],
    });
  });

  it('MCP-19 leaves an item without a collection in the account vault', async () => {
    const fake = new FakeBwServe();
    const { client } = clientFor(fake);
    const created = unwrapOk(await client.createItem({ type: 'secureNote', name: 'Own note' }));
    expect(created).toMatchObject({ organizationId: null, collectionIds: [] });
    const post = fake.requests.find((request) => request.path === '/object/item');
    expect(post?.body).toMatchObject({ organizationId: null, collectionIds: null });
  });
});

describe('moveItem', () => {
  it('MCP-20 posts the collection to /move and waits until the organisation is readable', async () => {
    const fake = new FakeBwServe({ revisionLag: 2 });
    const { client, clock } = clientFor(fake);
    const pending = client.moveItem(FIXTURE_IDS.secureNote, SHARED);
    await clock.advance(200);
    const moved = unwrapOk(await pending);
    expect(moved).toMatchObject({
      id: FIXTURE_IDS.secureNote,
      organizationId: FIXTURE_IDS.organization,
      collectionIds: [FIXTURE_IDS.collection],
    });
    const post = fake.requestsTo(MOVE_PATH);
    expect(post.map((request) => [request.method, request.body])).toStrictEqual([
      ['POST', [FIXTURE_IDS.collection]],
    ]);
    expect(fake.requestsTo('/sync')).toStrictEqual([]);
  });

  it('MCP-20 reports not_found for an unknown item', async () => {
    const { client } = clientFor(new FakeBwServe());
    expect(unwrapFail(await client.moveItem('missing', SHARED)).code).toBe('not_found');
  });

  it('MCP-20 maps a refused move to invalid_item without forwarding its text', async () => {
    const fake = new FakeBwServe();
    fake.override('POST', MOVE_PATH, { success: false, message: 'secret-looking text' });
    const { client } = clientFor(fake);
    const error = unwrapFail(await client.moveItem(FIXTURE_IDS.secureNote, SHARED));
    expect(error.code).toBe('invalid_item');
    expect(error.message).not.toContain('secret-looking text');
  });

  it('VAULT-10 propagates a read failure after the move', async () => {
    const fake = new FakeBwServe();
    fake.override('GET', `/object/item/${FIXTURE_IDS.secureNote}`, 'garbage');
    const { client } = clientFor(fake);
    const error = unwrapFail(await client.moveItem(FIXTURE_IDS.secureNote, SHARED));
    expect(error.code).toBe('vault_protocol_error');
  });
});

describe('addToCollection', () => {
  const FURTHER = { ...SHARED, id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Further' };
  const ADD_PATH = `/object/item-collections/${FIXTURE_IDS.secureNote}`;

  async function sharedNote(): Promise<{ fake: FakeBwServe; client: BwServeVaultClient }> {
    const fake = new FakeBwServe();
    const { client } = clientFor(fake);
    unwrapOk(await client.moveItem(FIXTURE_IDS.secureNote, SHARED));
    return { fake, client };
  }

  it('MCP-25 sends the collections the item is in with the new one, and reports them all', async () => {
    const { fake, client } = await sharedNote();
    const added = unwrapOk(await client.addToCollection(FIXTURE_IDS.secureNote, FURTHER));
    expect(added.collectionIds).toStrictEqual([FIXTURE_IDS.collection, FURTHER.id]);
    expect(
      fake.requestsTo(ADD_PATH).map((request) => [request.method, request.body]),
    ).toStrictEqual([['PUT', [FIXTURE_IDS.collection, FURTHER.id]]]);
  });

  it('MCP-25 reads an item the vault gives no collections for as being in none', async () => {
    const { fake, client } = await sharedNote();
    const { collectionIds: _none, ...bare } = fake.items.get(FIXTURE_IDS.secureNote) ?? {};
    fake.items.set(FIXTURE_IDS.secureNote, bare);
    const added = unwrapOk(await client.addToCollection(FIXTURE_IDS.secureNote, FURTHER));
    expect(added.collectionIds).toStrictEqual([FURTHER.id]);
  });

  it('VAULT-10 returns the last reading when the new collection never shows', async () => {
    const { fake } = await sharedNote();
    fake.override('PUT', ADD_PATH, { success: true });
    const { client, clock } = clientFor(fake);
    const pending = client.addToCollection(FIXTURE_IDS.secureNote, FURTHER);
    await clock.advance(6000);
    expect(unwrapOk(await pending).collectionIds).toStrictEqual([FIXTURE_IDS.collection]);
  });

  it('MCP-25 reports an unknown item, and maps a refusal without forwarding its text', async () => {
    const { fake, client } = await sharedNote();
    expect(unwrapFail(await client.addToCollection('missing', FURTHER)).code).toBe('not_found');
    fake.override('PUT', ADD_PATH, { success: false, message: 'secret-looking text' });
    const error = unwrapFail(await client.addToCollection(FIXTURE_IDS.secureNote, FURTHER));
    expect(error.code).toBe('invalid_item');
    expect(error.message).not.toContain('secret-looking text');
  });

  it('VAULT-10 propagates a read failure after the change', async () => {
    const { fake, client } = await sharedNote();
    let reads = 0;
    const read = fake.items.get.bind(fake.items);
    fake.items.get = (id): ReturnType<typeof read> => {
      reads += 1;
      return reads > 2 ? { broken: true } : read(id);
    };
    const error = unwrapFail(await client.addToCollection(FIXTURE_IDS.secureNote, FURTHER));
    expect(error.code).toBe('vault_protocol_error');
  });
});

describe('one-time-code seeds', () => {
  const SEED = 'A2B3C4D5E6F7A2B3C4D5';

  it('MCP-24 creates a login with the seed, and updates only the seed of an existing one', async () => {
    const fake = new FakeBwServe();
    const { client } = clientFor(fake);
    const created = unwrapOk(
      await client.createItem({ type: 'login', name: 'Fresh', login: { totp: SEED } }),
    );
    expect(created.login).toMatchObject({ hasTotp: true, hasPassword: false });
    const before = fake.items.get(FIXTURE_IDS.login)?.['login'];
    const updated = unwrapOk(await client.updateItem(FIXTURE_IDS.login, { login: { totp: SEED } }));
    expect(fake.items.get(FIXTURE_IDS.login)?.['login']).toStrictEqual({
      ...(before as object),
      totp: SEED,
    });
    expect(JSON.stringify([created, updated])).not.toContain(SEED);
  });

  it('MCP-24 keeps the seed when another login field changes', async () => {
    const fake = new FakeBwServe();
    const { client } = clientFor(fake);
    unwrapOk(await client.updateItem(FIXTURE_IDS.login, { login: { username: 'carol' } }));
    expect(fake.items.get(FIXTURE_IDS.login)?.['login']).toMatchObject({
      username: 'carol',
      totp: CANARY.totpSeed,
    });
  });
});
