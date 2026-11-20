import { describe, expect, it, vi } from 'vitest';

import { ActionError } from '../actions/errors.ts';
import {
  CLIENT_ID,
  OPERATOR_ID,
  createActionsHarness,
  createHttpTarget,
  storedCalls,
} from '../test-support/actions-fixtures.ts';

import { createMintHttp } from './http.ts';

import type { ActionsEngine } from '../actions/engine.ts';

const value = 'synthetic secret in process';
const target = 'mint-only';
const clientId = CLIENT_ID;
const operation = { method: 'POST', path: '/provider/create', body: { value } } as const;
const response = {
  status: 201,
  headers: { 'content-type': 'application/json' },
  body: value,
  bytes: value.length,
  truncated: false,
  duration_ms: 1,
};

async function wrapper() {
  const harness = createActionsHarness();
  const { engine } = harness;
  const { id, revision } = await createHttpTarget(harness, {
    name: target,
    policy: { allowed_methods: ['GET', 'POST'] },
  });
  const call = vi.fn<ActionsEngine['call']>();
  return { call, http: createMintHttp({ ...engine, call }, clientId, [target]), id, revision };
}

describe('internal mint HTTP', () => {
  it('RELAY-22 binds the configured client and sensitive flag and delivers the raw result only in process', async () => {
    const { http, call, id, revision } = await wrapper();
    call.mockResolvedValueOnce({ kind: 'ok', result: response });
    expect(await http(target, operation)).toStrictEqual({
      status: response.status,
      headers: response.headers,
      body: value,
    });
    expect(http.targetPin(target)).toStrictEqual({
      id,
      revision,
      baseUrl: 'https://api.example.com/v1',
    });
    expect(call).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ clientId, scopes: ['actions:http'] }),
      {
        tool: 'http_request',
        target,
        targetPin: { id, revision },
        sensitive: true,
        arguments: { target, ...operation },
      },
    );
  });

  it('hides engine error details', async () => {
    const { http, call } = await wrapper();
    call.mockResolvedValueOnce({
      kind: 'error',
      error: new ActionError('upstream_error', { message: value }),
    });
    await expect(http(target, operation)).rejects.toThrow('Mint transport unavailable.');
  });

  it('converts a thrown error into the same safe transport failure', async () => {
    const { http, call } = await wrapper();
    call.mockRejectedValueOnce(new Error(value));
    await expect(http(target, operation)).rejects.toThrow('Mint transport unavailable.');
  });

  it.each([
    { body: value },
    { ...response, truncated: true },
    { ...response, body_encoding: 'base64' },
  ])('fails closed on an incomplete, truncated, or binary response', async (result) => {
    const { http, call } = await wrapper();
    call.mockResolvedValueOnce({ kind: 'ok', result });
    await expect(http(target, operation)).rejects.toThrow('Mint response unavailable.');
  });

  it('refuses an unknown runtime target without calling actions', async () => {
    const { http, call } = await wrapper();
    await expect(http('unregistered', operation)).rejects.toThrow('Mint transport unavailable.');
    expect(call).not.toHaveBeenCalled();
  });

  it('refuses startup when a target name is absent', () => {
    const { engine } = createActionsHarness();
    expect(() => createMintHttp(engine, clientId, [target])).toThrow(
      'Mint HTTP target is unavailable or lacks an active write grant.',
    );
  });

  it.each([
    { grantTo: [] },
    { enabled: false },
    { policy: { allowed_methods: ['GET'] } },
    { policy: { allowed_methods: ['POST'] } },
  ])(
    'refuses to install a target without a live write grant and enabled HTTP operations',
    async (overrides) => {
      const harness = createActionsHarness();
      await createHttpTarget(harness, { name: target, ...overrides });
      expect(() => createMintHttp(harness.engine, clientId, [target])).toThrow(
        'Mint HTTP target is unavailable or lacks an active write grant.',
      );
    },
  );

  it('rejects a non-HTTP listing even when the client holds write access', async () => {
    const harness = createActionsHarness();
    const { engine } = harness;
    await createHttpTarget(harness, { name: target, policy: { allowed_methods: ['GET', 'POST'] } });
    vi.spyOn(engine, 'listTargets').mockReturnValue([
      {
        name: target,
        description: 'Other connector',
        connector: 'sql',
        operations: ['read', 'write'],
      },
    ]);
    expect(() => createMintHttp(engine, clientId, [target])).toThrow(
      'Mint HTTP target is unavailable or lacks an active write grant.',
    );
  });

  it.each([{ base_url: 'http://api.example.com/v1' }, { base_url: 'invalid' }])(
    'requires a validated HTTPS row even if the listing saw a valid earlier version',
    async (destination) => {
      const harness = createActionsHarness();
      const { engine } = harness;
      const row = await createHttpTarget(harness, {
        name: target,
        policy: { allowed_methods: ['GET', 'POST'] },
      });
      vi.spyOn(engine.targets.repo, 'findByName').mockReturnValue({ ...row, destination });
      expect(() => createMintHttp(engine, clientId, [target])).toThrow(
        'Mint HTTP target requires a valid HTTPS destination.',
      );
    },
  );

  it.each(['revision', 'replacement', 'revoked', 'read-only', 'disabled'] as const)(
    'refuses a target after a %s change before resolving credentials or recording the request',
    async (change) => {
      const harness = createActionsHarness();
      const { engine } = harness;
      const overrides = { name: target, policy: { allowed_methods: ['GET', 'POST'] } };
      const { id } = await createHttpTarget(harness, overrides);
      const http = createMintHttp(engine, clientId, [target]);
      switch (change) {
        case 'revision': {
          engine.targets.setEnabled(id, false, OPERATOR_ID);
          engine.targets.setEnabled(id, true, OPERATOR_ID);
          break;
        }
        case 'replacement': {
          engine.targets.remove(id, OPERATOR_ID);
          await createHttpTarget(harness, overrides);
          break;
        }
        case 'revoked': {
          engine.targets.revokeGrant(id, clientId, OPERATOR_ID);
          break;
        }
        case 'read-only': {
          engine.targets.grant(id, clientId, OPERATOR_ID, true);
          break;
        }
        case 'disabled': {
          engine.targets.setEnabled(id, false, OPERATOR_ID);
          break;
        }
      }
      const read = vi.spyOn(harness.vault, 'getSecret');
      await expect(http(target, { ...operation, method: 'GET' })).rejects.toThrow(
        'Mint transport unavailable.',
      );
      expect(read).not.toHaveBeenCalled();
      const records = storedCalls(harness.database);
      expect(records).toMatchObject([{ arguments: '{"redacted":true}' }]);
      expect(JSON.stringify(records)).not.toContain(value);
    },
  );
});
