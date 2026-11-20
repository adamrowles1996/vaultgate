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
const value = 'synthetic value\nβ';

describe('Windmill mint sink', () => {
  it('RELAY-22 uses exact registered paths, inserts only and reads the stored string in process', async () => {
    const http = vi
      .fn<MintHttp>()
      .mockResolvedValueOnce({ status: 200, body: 'false', headers: {} })
      .mockResolvedValueOnce({ status: 201, body: 'variable created', headers: {} })
      .mockResolvedValueOnce({ status: 200, body: JSON.stringify(value), headers: {} });
    const adapter = createWindmillMintAdapter(http);
    expect(await adapter.create(sink, Buffer.from(value))).toStrictEqual({
      state: 'created',
      objectId: sink.path,
    });
    expect(await adapter.readBack(sink, sink.path)).toStrictEqual(Buffer.from(value));
    expect(http.mock.calls).toStrictEqual([
      [sink.target, { method: 'GET', path: `${prefix}/exists/${sink.path}` }],
      [
        sink.target,
        {
          method: 'POST',
          path: `${prefix}/create`,
          body: { path: sink.path, value, is_secret: true, description: '' },
        },
      ],
      [sink.target, { method: 'GET', path: `${prefix}/get_value/${sink.path}` }],
    ]);
  });

  it.each([
    [200, 'true'],
    [200, '"false"'],
    [403, 'false'],
    [404, 'false'],
    [200, '!'],
  ])('refuses to write after an inconclusive or positive existence check', async (status, body) => {
    const http = vi.fn<MintHttp>().mockResolvedValueOnce({ status, body, headers: {} });
    const adapter = createWindmillMintAdapter(http);
    expect(await adapter.create(sink, Buffer.from(value))).toStrictEqual({ state: 'refused' });
    expect(http).toHaveBeenCalledTimes(1);
  });

  it.each(['$external:path', '$encrypted:encoded'])(
    'does not send a value with a special Windmill prefix',
    async (reference) => {
      const http = vi.fn<MintHttp>();
      const adapter = createWindmillMintAdapter(http);
      expect(await adapter.create(sink, Buffer.from(reference))).toStrictEqual({
        state: 'refused',
      });
      expect(http).not.toHaveBeenCalled();
    },
  );

  it('reports an ambiguous POST without copying its response or retrying', async () => {
    const http = vi
      .fn<MintHttp>()
      .mockResolvedValueOnce({ status: 200, body: 'false', headers: {} })
      .mockResolvedValueOnce({ status: 500, body: value, headers: {} });
    const adapter = createWindmillMintAdapter(http);
    await expect(adapter.create(sink, Buffer.from(value))).rejects.toThrow(
      'Mint Windmill write uncertain.',
    );
    expect(http).toHaveBeenCalledTimes(2);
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
