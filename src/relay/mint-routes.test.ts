import { describe, expect, it, vi } from 'vitest';

import { fileRegistrations } from '../auth/relay-registration.ts';
import { PEER, RELAY_HOST, relayHarness } from '../test-support/relay-fixtures.ts';

import type { MintEngine, MintStatus } from '../mint/types.ts';

const status: MintStatus = {
  template: 'test-mint',
  idempotencyKey: 'a-test-key-123456',
  state: 'complete',
  sinks: [{ id: 'vault-test', kind: 'vault', state: 'verified', fingerprint: 'a'.repeat(64) }],
};
function issuer(): MintEngine {
  return {
    key: vi.fn<MintEngine['key']>(() => ({
      status: 200,
      body: { kid: 'key', publicKeyPem: 'public' },
    })),
    status: vi.fn<MintEngine['status']>(() => ({ status: 200, body: status })),
    submit: vi.fn<MintEngine['submit']>(() => Promise.resolve({ status: 200, body: status })),
  };
}
function harness(mint = issuer()) {
  return {
    ...relayHarness({ mint, whoIs: () => Promise.resolve({ ...PEER, nodeId: 'nTest' }) }),
    mint,
  };
}

function registrations(expiresAt: number) {
  return fileRegistrations('enforce', '/trusted/registrations.json', () =>
    JSON.stringify({
      version: 1,
      registrations: [{ nodeId: 'nTest', sessionId: 'mint-test', expiresAt, access: 'full' }],
    }),
  );
}

describe('RELAY-24 one-shot mint relay routes', () => {
  it('keeps enforced registration admission ahead of mint template authorization', async () => {
    const mint = issuer();
    for (const [nodeId, expiresAt, expected] of [
      ['nTest', Number.MAX_SAFE_INTEGER, 200],
      ['nOther', Number.MAX_SAFE_INTEGER, 403],
      ['nTest', 1, 403],
    ] as const) {
      const h = relayHarness({
        mint,
        registrations: registrations(expiresAt),
        whoIs: () => Promise.resolve({ ...PEER, nodeId }),
      });
      const response = await h.app.request('/mint/key', { headers: { host: RELAY_HOST } });
      expect(response.status).toBe(expected);
    }
    expect(mint.key).toHaveBeenCalledExactlyOnceWith('nTest');
  });

  it('is absent without the operator registry and refuses a peer without stable identity', async () => {
    const disabled = relayHarness();
    const missing = await disabled.app.request('/mint/key', { headers: { host: RELAY_HOST } });
    expect(missing.status).toBe(404);
    const mint = issuer();
    const unnamed = relayHarness({
      mint,
      whoIs: () => Promise.resolve({ ...PEER, nodeId: undefined }),
    });
    for (const [path, method] of [
      ['/mint/key', 'GET'],
      ['/mint', 'POST'],
    ] as const) {
      const response = await unnamed.app.request(path, { method, headers: { host: RELAY_HOST } });
      expect(response.status).toBe(403);
    }
    expect(mint.key).not.toHaveBeenCalled();
    expect(mint.submit).not.toHaveBeenCalled();
  });

  it('uses stable identity after relay admission for key and status requests', async () => {
    const h = harness();
    const key = await h.app.request('/mint/key', { headers: { host: RELAY_HOST } });
    expect(key.status).toBe(200);
    expect(key.headers.get('cache-control')).toBe('no-store');
    expect(h.mint.key).toHaveBeenCalledWith('nTest');
    const response = await h.app.request('/mint/status/test-mint/a-test-key-123456', {
      headers: { host: RELAY_HOST },
    });
    expect(response.status).toBe(200);
    expect(h.mint.status).toHaveBeenCalledWith('nTest', 'test-mint', 'a-test-key-123456');
    const refused = await h.app.request('/mint/key', {
      headers: { host: RELAY_HOST, origin: 'https://evil.example' },
    });
    expect(refused.status).toBe(403);
  });

  it('audits only the outcome and never the sealed request or an error echo', async () => {
    const h = harness();
    const body = {
      template: 'test-mint',
      idempotencyKey: 'a-test-key-123456',
      mode: 'sealed',
      sealed: 'synthetic-ciphertext-canary',
    };
    const response = await h.app.request('/mint', {
      method: 'POST',
      headers: { host: RELAY_HOST, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(await response.json()).toStrictEqual(status);
    expect(h.mint.submit).toHaveBeenCalledWith('nTest', body);
    expect(h.audit.events).toContainEqual(
      expect.objectContaining({
        action: 'relay.mint',
        outcome: 'ok',
      }),
    );
    expect(
      h.audit.events.find((event) => event.action === 'relay.mint')?.details?.['stableId'],
    ).toBe('nTest');
    expect(JSON.stringify(h.audit.events) + h.logged()).not.toContain(
      'synthetic-ciphertext-canary',
    );
  });

  it('bounds the actual body and rejects malformed JSON before engine execution', async () => {
    const h = harness();
    for (const [body, expected] of [
      ['{', 400],
      ['x'.repeat(8193), 413],
    ] as const) {
      const response = await h.app.request('/mint', {
        method: 'POST',
        headers: { host: RELAY_HOST },
        body,
      });
      expect(response.status).toBe(expected);
    }
    expect(h.mint.submit).not.toHaveBeenCalled();
  });

  it('returns an engine refusal without upstream text', async () => {
    const mint: MintEngine = {
      ...issuer(),
      submit: vi.fn<MintEngine['submit']>(() =>
        Promise.resolve({ status: 403, body: { code: 'forbidden' } }),
      ),
    };
    const h = harness(mint);
    const response = await h.app.request('/mint', {
      method: 'POST',
      headers: { host: RELAY_HOST },
      body: '{}',
    });
    expect(response.status).toBe(403);
    expect(h.audit.events).toContainEqual(
      expect.objectContaining({ action: 'relay.mint', outcome: 'denied' }),
    );
  });

  it('alerts on incomplete and uncertain writes without logging payloads', async () => {
    for (const state of ['running', 'failed', 'uncertain'] as const) {
      const mint = issuer();
      mint.submit = vi.fn<MintEngine['submit']>(() =>
        Promise.resolve({ status: 200, body: { ...status, state } }),
      );
      const h = harness(mint);
      await h.app.request('/mint', { method: 'POST', headers: { host: RELAY_HOST }, body: '{}' });
      expect(h.audit.events).toContainEqual(
        expect.objectContaining({ action: 'relay.mint', outcome: 'failure' }),
      );
      expect(h.logged()).toContain('mint_requires_attention');
    }
  });

  it('alerts when an interrupted journal is observed and when storage is unavailable', async () => {
    const mint = issuer();
    mint.status = vi.fn<MintEngine['status']>(() => ({
      status: 200,
      body: { ...status, state: 'uncertain' },
    }));
    mint.submit = vi.fn<MintEngine['submit']>(() =>
      Promise.resolve({ status: 503, body: { code: 'journal_unavailable' } }),
    );
    const h = harness(mint);
    const recovered = await h.app.request('/mint/status/test-mint/a-test-key-123456', {
      headers: { host: RELAY_HOST },
    });
    expect(recovered.status).toBe(200);
    expect(h.audit.events).toContainEqual(
      expect.objectContaining({ action: 'relay.mint_recovered', outcome: 'failure' }),
    );
    const unavailable = await h.app.request('/mint', {
      method: 'POST',
      headers: { host: RELAY_HOST },
      body: '{}',
    });
    expect(unavailable.status).toBe(503);
    expect(h.logged()).toContain('mint_requires_attention');
  });
});
