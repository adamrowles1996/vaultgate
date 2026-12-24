import { createCipheriv, publicEncrypt, randomBytes } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { createMintEngine } from './engine.ts';
import { MAX_SECRET_BYTES, mintAssociatedData } from './protocol.ts';
import { createEnvelopeKey } from './seal.ts';
import { mintRegistrySchema, mintSinkSchema } from './templates.ts';

import type { MintPublicKey, SealedRequest } from './protocol.ts';
import type { MintAdapter, MintJournal, MintRecord, MintSink, MintTemplate } from './types.ts';

const NODE = 'node-a';
const PEER = 'node-b';
const ORGANIZATION = '11111111-1111-4111-8111-111111111111';
const COLLECTION = '22222222-2222-4222-8222-222222222222';
const VAULT_ITEM = '33333333-3333-4333-8333-333333333333';
const SUBSCRIPTION = '44444444-4444-4444-8444-444444444444';
const SINKS = [
  {
    id: 'vault',
    kind: 'vault',
    organizationId: ORGANIZATION,
    collectionId: COLLECTION,
    name: 'Disposable mint fixture',
    field: { hidden: 'Fixture MFA' },
  },
  {
    id: 'worker',
    kind: 'windmill',
    target: 'windmill-test',
    workspace: 'test',
    path: 'f/disposable/secret',
  },
  {
    id: 'setting',
    kind: 'azure',
    target: 'azure-test',
    setting: 'MINT_FIXTURE',
    resourcePath: `/subscriptions/${SUBSCRIPTION}/resourceGroups/fixture/providers/Microsoft.Web/sites/test`,
  },
] as const satisfies readonly MintSink[];
const TEMPLATE = {
  id: 'disposable',
  callers: [NODE, PEER],
  sinks: SINKS,
} as const satisfies MintTemplate;
const OTHER_TEMPLATE = {
  ...TEMPLATE,
  id: 'second',
  sinks: [{ ...SINKS[0], name: 'Second fixture' }],
} as const satisfies MintTemplate;
const REQUEST = {
  template: TEMPLATE.id,
  idempotencyKey: 'sample-mint-operation-1',
  mode: 'generate',
} as const;

function fixture(organizations: readonly string[] = [ORGANIZATION]) {
  let record: MintRecord | undefined;
  let stored: Buffer | undefined;
  const journal: MintJournal = {
    get: (caller, key) =>
      record?.caller === caller && record.status.idempotencyKey === key ? record : undefined,
    claim(row) {
      record = row;
      return 'claimed';
    },
    save(row) {
      record = row;
    },
  };
  const create = vi.fn<MintAdapter['create']>((_, secret) => {
    stored = Buffer.from(secret);
    return Promise.resolve({ state: 'created', objectId: VAULT_ITEM });
  });
  const engine = createMintEngine({
    journal,
    templates: [{ ...TEMPLATE, sinks: [SINKS[0]] }, OTHER_TEMPLATE],
    writeOrganizations: organizations,
    adapter: { create, readBack: () => Promise.resolve(Buffer.from(stored ?? [])) },
  });
  return { create, engine, storedValue: () => stored };
}

function seal(key: MintPublicKey, value: Buffer, wrappingKey?: Buffer): SealedRequest {
  const contentKey = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', contentKey, nonce);
  const input = {
    ...REQUEST,
    mode: 'sealed',
    sealed: {
      kid: key.kid,
      wrappedKey: '',
      iv: nonce.toString('base64url'),
      ciphertext: '',
      tag: '',
    },
  } as const;
  cipher.setAAD(mintAssociatedData(input));
  return {
    ...input,
    sealed: {
      ...input.sealed,
      wrappedKey: publicEncrypt(
        { key: key.publicKeyPem, oaepHash: 'sha256' },
        wrappingKey ?? contentKey,
      ).toString('base64url'),
      ciphertext: Buffer.concat([cipher.update(value), cipher.final()]).toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
    },
  };
}

describe('RELAY-25 RELAY-26 mint authorization and validation', () => {
  it('demands an exact node grant and an approved vault organization', async () => {
    const { engine, create } = fixture();
    const denied = fixture([]);
    expect(engine.key('node-ab')).toStrictEqual({ status: 403, body: { code: 'forbidden' } });
    expect(denied.engine.key(NODE).status).toBe(403);
    const ungranted = await engine.submit('node-ab', REQUEST);
    const wrongOrganization = await denied.engine.submit(NODE, REQUEST);
    expect(ungranted.status).toBe(403);
    expect(wrongOrganization.status).toBe(403);
    expect(engine.status('node-ab', REQUEST.template, REQUEST.idempotencyKey).status).toBe(403);
    expect(create).not.toHaveBeenCalled();
    expect(denied.create).not.toHaveBeenCalled();
  });

  it('rejects malformed keys, caller-provided destinations and oversized ciphertext', async () => {
    const { engine, create } = fixture();
    const key = engine.key(NODE).body as MintPublicKey;
    expect(engine.status(NODE, REQUEST.template, '/bad').status).toBe(400);
    expect(engine.status(NODE, REQUEST.template, REQUEST.idempotencyKey).status).toBe(404);
    const wrongPath = await engine.submit(NODE, { ...REQUEST, path: 'f/other/path' });
    const badTemplate = await engine.submit(NODE, { ...REQUEST, template: '../bad' });
    const largeSeal = seal(key, Buffer.alloc(MAX_SECRET_BYTES + 1, 0x41));
    const tooLarge = await engine.submit(NODE, largeSeal);
    expect(wrongPath.status).toBe(400);
    expect(badTemplate.status).toBe(400);
    expect(tooLarge.body).toStrictEqual({ code: 'invalid_request' });
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps the template registry strict and detects repeated destinations', () => {
    expect(mintRegistrySchema.safeParse([TEMPLATE, OTHER_TEMPLATE]).success).toBe(true);
    expect(mintRegistrySchema.safeParse([TEMPLATE, TEMPLATE]).success).toBe(false);
    expect(
      mintRegistrySchema.safeParse([
        { ...TEMPLATE, sinks: [SINKS[0], { ...SINKS[1], id: 'vault' }] },
      ]).success,
    ).toBe(false);
    expect(mintRegistrySchema.safeParse([TEMPLATE, { ...TEMPLATE, id: 'duplicate' }]).success).toBe(
      false,
    );
    expect(
      mintRegistrySchema.safeParse([
        { ...TEMPLATE, sinks: [{ ...SINKS[1], path: 'f/a/%2e%2e/b' }] },
      ]).success,
    ).toBe(false);
    expect(
      mintRegistrySchema.safeParse([
        { ...TEMPLATE, sinks: [{ ...SINKS[2], resourcePath: 'https://fixture.invalid/' }] },
      ]).success,
    ).toBe(false);
  });

  it('accepts a target pin only in a private snapshot and rejects embedded credentials', () => {
    const targetPin = { id: 'id-1', revision: 2, baseUrl: 'https://windmill.fixture.invalid/api' };
    const pinned = { ...SINKS[1], targetPin };
    expect(mintRegistrySchema.safeParse([{ ...TEMPLATE, sinks: [pinned] }]).success).toBe(false);
    expect(mintSinkSchema.safeParse(pinned).success).toBe(true);
    const invalidPins = [
      { ...targetPin, id: 'not an id' },
      { ...targetPin, revision: 0 },
      { ...targetPin, revision: 1.5 },
      { ...targetPin, baseUrl: 'http://windmill.fixture.invalid/api' },
      { ...targetPin, baseUrl: 'https://user@windmill.fixture.invalid/api' },
      { ...targetPin, baseUrl: 'https://windmill.fixture.invalid/api?query=1' },
      { ...targetPin, baseUrl: 'https://[invalid]/api' },
      { ...targetPin, password: 'synthetic-extra-field' },
    ];
    expect(
      invalidPins.every((pin) => !mintSinkSchema.safeParse({ ...pinned, targetPin: pin }).success),
    ).toBe(true);
  });

  it('authenticates the complete envelope and binds it to the node, request and template', async () => {
    const { engine, create, storedValue } = fixture();
    const key = engine.key(NODE).body as MintPublicKey;
    const synthetic = Buffer.alloc(MAX_SECRET_BYTES, 0x41);
    const input = seal(key, synthetic);
    const tagSuffix = input.sealed.tag.at(-1)!;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const nonCanonicalTag = `${input.sealed.tag.slice(0, -1)}${alphabet.charAt(alphabet.indexOf(tagSuffix) + 1)}`;
    const invalid = [
      { caller: NODE, body: { ...input, template: OTHER_TEMPLATE.id } },
      { caller: NODE, body: { ...input, idempotencyKey: `${input.idempotencyKey}-different` } },
      {
        caller: NODE,
        body: {
          ...input,
          sealed: { ...input.sealed, tag: Buffer.alloc(16).toString('base64url') },
        },
      },
      {
        caller: NODE,
        body: { ...input, sealed: { ...input.sealed, tag: `${input.sealed.tag.slice(0, -1)}!` } },
      },
      { caller: NODE, body: { ...input, sealed: { ...input.sealed, tag: nonCanonicalTag } } },
      { caller: NODE, body: seal(key, Buffer.from([0x00])) },
      { caller: NODE, body: seal(key, Buffer.from([0xff])) },
      { caller: NODE, body: seal(key, synthetic, Buffer.alloc(31)) },
      { caller: PEER, body: input },
    ];
    const actual = await Promise.all(
      invalid.map(({ caller, body }) => engine.submit(caller, body)),
    );
    expect(actual.map((reply) => reply.status)).toStrictEqual([
      400, 400, 400, 400, 400, 400, 400, 400, 400,
    ]);
    expect(create).not.toHaveBeenCalled();
    const reply = await engine.submit(NODE, input);
    expect(reply.status).toBe(200);
    expect(storedValue()).toStrictEqual(synthetic);
    expect(await engine.submit(NODE, input)).toStrictEqual(reply);
  });

  it('bounds decryption independently of the HTTP request parser', () => {
    const envelope = createEnvelopeKey();
    const key = envelope.describe(NODE);
    const input = seal(key, Buffer.alloc(MAX_SECRET_BYTES + 1, 0x41));
    expect(envelope.open(NODE, input)).toBeUndefined();
  });
});
