import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { fail } from '../result.ts';
import { all } from '../storage/query.ts';
import {
  caller,
  createActionsHarness,
  createHttpTarget,
  errorOf,
  httpInvocation,
  resultOf,
  storedCalls,
} from '../test-support/actions-fixtures.ts';
import { createEchoConnector } from '../test-support/fake-connector.ts';
import { httpConnectorOver, redirectResponse, scripted } from '../test-support/http-connector.ts';

import { ActionError } from './errors.ts';

import type { DatabaseSync } from 'node:sqlite';

const rowSchema = z.record(z.string(), z.unknown());

/**
Every row of the two trail tables as text, so a stored result would be found wherever it hid.
*/
function storeText(database: DatabaseSync): string {
  return JSON.stringify([
    ...all(database, 'SELECT * FROM action_calls', rowSchema),
    ...all(database, 'SELECT * FROM audit_events', rowSchema),
  ]);
}

describe('what a call leaves behind', () => {
  it('ACT-60 ACT-61 writes every column of the call row and the MCP-13 audit event, results never stored, arguments capped at 4 KiB', async () => {
    const harness = createActionsHarness();
    await createHttpTarget(harness);
    const at = harness.clock.now();
    resultOf(await harness.engine.call(caller(), httpInvocation()));
    expect(storedCalls(harness.database)).toStrictEqual([
      {
        id: 'id-2',
        at,
        targetId: 'id-1',
        targetName: 'api',
        connector: 'http',
        revision: 1,
        tool: 'http_request',
        sessionIdHash: undefined,
        clientId: 'vg_c_agent',
        tokenPrefix: 'aabbccdd0011',
        operation: 'read',
        classification: 'GET',
        arguments: '{"target":"api","method":"GET","path":"/v1/me"}',
        argumentsTruncated: false,
        outputBytes: expect.any(Number) as number,
        outputTruncated: false,
        durationMs: 0,
        outcome: 'ok',
        elicitation: 'not_required',
        confirmationNonce: undefined,
        requestId: 'req-1',
        ip: '203.0.113.9',
        callerTag: undefined,
      },
    ]);
    expect(harness.audit.at(-1)).toStrictEqual({
      category: 'mcp',
      action: 'http_request',
      outcome: 'ok',
      clientId: 'vg_c_agent',
      tokenPrefix: 'aabbccdd0011',
      requestId: 'req-1',
      ip: '203.0.113.9',
      durationMs: 0,
      details: {
        clientName: 'Agent One',
        target: 'api',
        outcome: 'ok',
      },
    });
    expect(storeText(harness.database)).not.toContain('"status":200');
    const large = httpInvocation({ body: 'x'.repeat(5000) });
    resultOf(await harness.engine.call(caller(), large));
    expect(storedCalls(harness.database)[1]).toMatchObject({ argumentsTruncated: true });
  });

  it('ACT-26 ACT-60 a call the policy refuses is recorded with the classification it was refused for; its operation is empty because the policy never allowed one', async () => {
    const harness = createActionsHarness();
    await createHttpTarget(harness, {
      policy: { allowed_methods: ['GET'], allowed_paths: ['/v1/**'] },
    });
    const refusedMethod = await harness.engine.call(
      caller(),
      httpInvocation({ method: 'POST', path: '/v1/me' }),
    );
    expect(errorOf(refusedMethod).code).toBe('policy_denied');
    const refusedPath = await harness.engine.call(
      caller(),
      httpInvocation({ method: 'GET', path: '/other' }),
    );
    expect(errorOf(refusedPath).code).toBe('policy_denied');
    // The operator who finds an unexpected refusal must see what was asked
    // for, so the classification is known even though the call never ran;
    // `operation` stays empty because the policy allowed none.
    expect(storedCalls(harness.database)).toMatchObject([
      { outcome: 'denied:policy_denied', operation: undefined, classification: 'POST' },
      { outcome: 'denied:policy_denied', operation: undefined, classification: 'GET' },
    ]);
  });
});

describe('internal sensitive HTTP calls', () => {
  const canary = 'synthetic-sensitive-request-canary';
  const invocation = {
    ...httpInvocation({ method: 'POST', path: '/v1/me', body: canary }),
    sensitive: true as const,
  };

  it('redacts the body even on a denial before credential resolution', async () => {
    const harness = createActionsHarness();
    await createHttpTarget(harness, {
      policy: { allowed_methods: ['GET'], allowed_paths: ['/v1/**'] },
    });
    const error = errorOf(await harness.engine.call(caller(), invocation));
    expect(error.code).toBe('policy_denied');
    expect(error.detail).toBeUndefined();
    expect(harness.connector.contexts).toHaveLength(0);
    expect(storeText(harness.database)).not.toContain(canary);
    expect(storedCalls(harness.database)).toMatchObject([{ arguments: '{"redacted":true}' }]);
  });

  it('retains an upstream response in process while omitting it and its request from the trail', async () => {
    const harness = createActionsHarness();
    await createHttpTarget(harness, { policy: { allowed_methods: ['POST'] } });
    const outcome = await harness.engine.call(caller(), invocation);
    expect(resultOf(outcome)['body']).toContain(canary);
    expect(storeText(harness.database)).not.toContain(canary);
    expect(JSON.stringify(harness.logged())).not.toContain(canary);
  });

  it('drops arbitrary upstream error details and direct connector logging', async () => {
    const harness = createActionsHarness({
      connector: {
        ...createEchoConnector(),
        run(context, operation) {
          context.logger.warn({ body: operation.body }, 'synthetic connector log');
          return Promise.resolve(
            fail(new ActionError('upstream_error', { message: operation.body ?? '' })),
          );
        },
      },
    });
    await createHttpTarget(harness, { policy: { allowed_methods: ['POST'] } });
    const error = errorOf(await harness.engine.call(caller(), invocation));
    expect(error.code).toBe('upstream_error');
    expect(error.detail).toBeUndefined();
    expect(JSON.stringify(harness.logged())).not.toContain(canary);
    expect(storeText(harness.database)).not.toContain(canary);
  });

  it('does not follow a redirect even when the HTTP target would allow it', async () => {
    const fake = scripted([redirectResponse(307, '/v1/other')]);
    const harness = createActionsHarness({ runtime: httpConnectorOver(fake) });
    await createHttpTarget(harness, {
      policy: { allowed_methods: ['POST'], follow_redirects: true },
    });
    const outcome = await harness.engine.call(caller(), invocation);
    expect(resultOf(outcome)['status']).toBe(307);
    expect(fake.requests).toHaveLength(1);
  });
});
