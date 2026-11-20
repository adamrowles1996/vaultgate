import { describe, expect, it, vi } from 'vitest';

import { ActionError } from '../actions/errors.ts';
import { createActionsHarness } from '../test-support/actions-fixtures.ts';

import { createMintHttp } from './http.ts';

import type { ActionsEngine } from '../actions/engine.ts';

const value = 'synthetic secret in process';
const target = 'mint-only';
const clientId = 'internal-mint-client';
const operation = { method: 'POST', path: '/provider/create', body: { value } } as const;
const response = {
  status: 201,
  headers: { 'content-type': 'application/json' },
  body: value,
  bytes: value.length,
  truncated: false,
  duration_ms: 1,
};

function wrapper() {
  const { engine } = createActionsHarness();
  const call = vi.fn<ActionsEngine['call']>();
  return { call, http: createMintHttp({ ...engine, call }, clientId) };
}

describe('internal mint HTTP', () => {
  it('RELAY-22 binds the configured client and sensitive flag and delivers the raw result only in process', async () => {
    const { http, call } = wrapper();
    call.mockResolvedValueOnce({ kind: 'ok', result: response });
    expect(await http(target, operation)).toStrictEqual({
      status: response.status,
      headers: response.headers,
      body: value,
    });
    expect(call).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ clientId, scopes: ['actions:http'] }),
      { tool: 'http_request', target, sensitive: true, arguments: { target, ...operation } },
    );
  });

  it('hides engine error details', async () => {
    const { http, call } = wrapper();
    call.mockResolvedValueOnce({
      kind: 'error',
      error: new ActionError('upstream_error', { message: value }),
    });
    await expect(http(target, operation)).rejects.toThrow('Mint transport unavailable.');
  });

  it('converts a thrown error into the same safe transport failure', async () => {
    const { http, call } = wrapper();
    call.mockRejectedValueOnce(new Error(value));
    await expect(http(target, operation)).rejects.toThrow('Mint transport unavailable.');
  });

  it.each([
    { body: value },
    { ...response, truncated: true },
    { ...response, body_encoding: 'base64' },
  ])('fails closed on an incomplete, truncated, or binary response', async (result) => {
    const { http, call } = wrapper();
    call.mockResolvedValueOnce({ kind: 'ok', result });
    await expect(http(target, operation)).rejects.toThrow('Mint response unavailable.');
  });
});
