import { describe, expect, it, vi } from 'vitest';

import { createWindmillMintAdapter } from './windmill.ts';

import type { MintHttp } from './http.ts';
import type { WindmillMintSink } from '../mint/types.ts';

const sink: WindmillMintSink = {
  id: 'windmill',
  kind: 'windmill',
  target: 'provider',
  workspace: 'workspace',
  path: 'f/fixtures/minted',
};
const prefix = '/w/workspace/variables';
const resourcePath = `/w/${sink.workspace}/resources/exists/${sink.path}`;
const value = 'synthetic value\nβ';
const ciphertext = Buffer.alloc(32, 7).toString('base64');
const variablesCreatePath = `${prefix}/create?already_encrypted=true`;
const version = 'CE v1.855.1';
const newerVersion = 'CE v1.915.0';
const liveVersion = 'CE v1.921.1';
const absent = { status: 200, body: 'false', headers: {} };

function reviewedTransport(reportedVersion = version) {
  return vi
    .fn<MintHttp>()
    .mockResolvedValueOnce({ status: 200, body: reportedVersion, headers: {} });
}

function vacantTransport(reportedVersion = version) {
  return reviewedTransport(reportedVersion)
    .mockResolvedValueOnce(absent)
    .mockResolvedValueOnce(absent);
}

describe('Windmill mint sink', () => {
  it.each([version, 'EE v1.855.1', newerVersion, liveVersion])(
    'RELAY-25 uses exact registered paths with %s',
    async (reportedVersion) => {
      const http = vacantTransport(reportedVersion)
        .mockResolvedValueOnce({ status: 200, body: ciphertext, headers: {} })
        .mockResolvedValueOnce({ status: 201, body: 'variable created', headers: {} })
        .mockResolvedValueOnce({ status: 200, body: JSON.stringify(value), headers: {} });
      const adapter = createWindmillMintAdapter(http);
      expect(await adapter.create(sink, Buffer.from(value))).toStrictEqual({
        state: 'created',
        objectId: sink.path,
      });
      expect(await adapter.readBack(sink, sink.path)).toStrictEqual(Buffer.from(value));
      expect(http.mock.calls).toStrictEqual([
        [sink.target, { method: 'GET', path: '/version' }],
        [sink.target, { method: 'GET', path: `${prefix}/exists/${sink.path}` }],
        [sink.target, { method: 'GET', path: resourcePath }],
        [
          sink.target,
          {
            method: 'POST',
            path: `${prefix}/encrypt`,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(value),
          },
        ],
        [
          sink.target,
          {
            method: 'POST',
            path: variablesCreatePath,
            body: { path: sink.path, value: ciphertext, is_secret: true, description: '' },
          },
        ],
        [sink.target, { method: 'GET', path: `${prefix}/get_value/${sink.path}` }],
      ]);
    },
  );

  it.each([
    [200, 'true'],
    [200, '"false"'],
    [403, 'false'],
    [404, 'false'],
    [200, '!'],
  ])('refuses to write after an inconclusive or positive existence check', async (status, body) => {
    const http = reviewedTransport().mockResolvedValueOnce({ status, body, headers: {} });
    const adapter = createWindmillMintAdapter(http);
    expect(await adapter.create(sink, Buffer.from(value))).toStrictEqual({ state: 'refused' });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it.each([
    [200, 'true'],
    [200, '"false"'],
    [200, '!'],
    [403, 'false'],
    [404, 'false'],
  ])('refuses before any POST when resource absence is unconfirmed', async (status, body) => {
    const http = reviewedTransport()
      .mockResolvedValueOnce(absent)
      .mockResolvedValueOnce({ status, body, headers: {} });
    const adapter = createWindmillMintAdapter(http);
    expect(await adapter.create(sink, Buffer.from(value))).toStrictEqual({ state: 'refused' });
    expect(http.mock.calls).toStrictEqual([
      [sink.target, { method: 'GET', path: '/version' }],
      [sink.target, { method: 'GET', path: `${prefix}/exists/${sink.path}` }],
      [sink.target, { method: 'GET', path: resourcePath }],
    ]);
  });

  it.each([
    [200, 'CE v1.855.0'],
    [200, 'EE v1.855.2'],
    [200, 'CE v1.914.0'],
    [200, 'EE v1.915.0'],
    [200, 'CE v1.915.1'],
    [200, 'CE v1.915.0-rc.1'],
    [200, `${newerVersion}\n`],
    [200, 'CE v1.921.0'],
    [200, 'CE v1.921.2'],
    [200, 'EE v1.921.1'],
    [200, 'CE v1.921.1-rc.1'],
    [200, `${liveVersion}\n`],
    [401, version],
    [401, newerVersion],
    [401, liveVersion],
  ])(
    'refuses to use the encryption contract on an unreviewed or unconfirmed version',
    async (status, body) => {
      const http = vi.fn<MintHttp>().mockResolvedValueOnce({ status, body, headers: {} });
      const adapter = createWindmillMintAdapter(http);
      expect(await adapter.create(sink, Buffer.from(value))).toStrictEqual({ state: 'refused' });
      expect(http).toHaveBeenCalledExactlyOnceWith(sink.target, {
        method: 'GET',
        path: '/version',
      });
    },
  );

  it('refuses to create when the version lookup throws', async () => {
    const http = vi.fn<MintHttp>().mockRejectedValueOnce(new Error(value));
    const adapter = createWindmillMintAdapter(http);
    expect(await adapter.create(sink, Buffer.from(value))).toStrictEqual({ state: 'refused' });
    expect(http).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 403, body: ciphertext },
    { status: 200, body: value },
    { status: 200, body: '' },
    { status: 200, body: 'YWJj' },
    { status: 200, body: ciphertext.replaceAll('=', '') },
    {
      status: 200,
      body: Buffer.from('0123456789abcdef').toString('base64'),
      secret: '0123456789abcdef',
    },
  ])(
    'refuses before create when encrypt fails or returns something other than ciphertext',
    async ({ status, body, secret = value }) => {
      const http = vacantTransport().mockResolvedValueOnce({ status, body, headers: {} });
      const adapter = createWindmillMintAdapter(http);
      expect(await adapter.create(sink, Buffer.from(secret))).toStrictEqual({ state: 'refused' });
      expect(http).toHaveBeenCalledTimes(4);
    },
  );

  it('refuses a thrown encryption error without a create attempt', async () => {
    const http = vacantTransport().mockRejectedValueOnce(new Error(value));
    const adapter = createWindmillMintAdapter(http);
    expect(await adapter.create(sink, Buffer.from(value))).toStrictEqual({ state: 'refused' });
    expect(http).toHaveBeenCalledTimes(4);
  });

  it('reports an ambiguous POST without copying its response or retrying', async () => {
    const http = vacantTransport()
      .mockResolvedValueOnce({ status: 200, body: ciphertext, headers: {} })
      .mockResolvedValueOnce({ status: 500, body: value, headers: {} });
    const adapter = createWindmillMintAdapter(http);
    await expect(adapter.create(sink, Buffer.from(value))).rejects.toThrow(
      'Mint Windmill write uncertain.',
    );
    expect(http).toHaveBeenCalledTimes(5);
  });

  it('leaves the external backend intact when another writer inserts before create', async () => {
    const simulatedBackend = new Map([[sink.path, 'pre-existing external value']]);
    const initial = new Map(simulatedBackend);
    const http = vacantTransport()
      .mockResolvedValueOnce({ status: 200, body: ciphertext, headers: {} })
      .mockImplementationOnce((_target, operation) => {
        if (operation.path !== variablesCreatePath) simulatedBackend.set(sink.path, value);
        return Promise.resolve({ status: 409, body: 'duplicate', headers: {} });
      });
    const adapter = createWindmillMintAdapter(http);
    await expect(adapter.create(sink, Buffer.from(value))).rejects.toThrow(
      'Mint Windmill write uncertain.',
    );
    expect(simulatedBackend).toStrictEqual(initial);
  });

  it('refuses another path and malformed read-back without leaking upstream text', async () => {
    const http = vi.fn<MintHttp>().mockResolvedValueOnce({ status: 200, body: value, headers: {} });
    const adapter = createWindmillMintAdapter(http);
    await expect(adapter.readBack(sink, 'f/fixtures/other')).rejects.toThrow(
      'Mint Windmill identity mismatch.',
    );
    expect(http).not.toHaveBeenCalled();
    await expect(adapter.readBack(sink, sink.path)).rejects.toThrow(
      'Mint Windmill read-back unavailable.',
    );
  });
});
