import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { RELAY_HOST } from './test-support/relay-fixtures.ts';

import type * as BitwardenModule from './bitwarden/index.ts';
import type * as ConfigModule from './config/index.ts';
import type * as LoggerModule from './logger.ts';
import type { RelayOptions } from './relay/index.ts';
import type * as StorageModule from './storage/index.ts';

const startup = vi.hoisted(() => ({
  directory: '',
  registrationMode: 'enforce',
  closeStore: (): void => {
    /*
    Replaced when the core store opens.
    */
  },
  serve: vi.fn((_options: { fetch: (request: Request) => Response | Promise<Response> }) => ({
    close: vi.fn(),
  })),
  adaptor: vi.fn((_options: { fetch: (request: Request) => Response | Promise<Response> }) => ({
    close: vi.fn(),
  })),
  listener: vi.fn(() => ({ close: vi.fn() })),
}));

vi.mock('@hono/node-server', () => ({
  serve: startup.serve,
  createAdaptorServer: startup.adaptor,
}));
vi.mock('./relay/listener.ts', () => ({ startRelayListener: startup.listener }));
vi.mock('./config/index.ts', async (load) => {
  const actual = await load<typeof ConfigModule>();
  return {
    ...actual,
    loadConfig: () =>
      actual.loadConfig({
        VAULTGATE_PUBLIC_URL: 'https://vault.example.com',
        VAULTGATE_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
        VAULTGATE_DATA_DIR: startup.directory,
        VAULTGATE_MINT_REGISTRY_FILE: join(startup.directory, 'missing-registry.json'),
        VAULTGATE_ENABLE_WRITE_SCOPE: 'true',
        VAULTGATE_ENABLE_ACTIONS: 'true',
        VAULTGATE_ACTIONS_ENABLE_HTTP: 'true',
        VAULTGATE_RELAY_LISTEN: RELAY_HOST,
        VAULTGATE_RELAY_TAGS: 'tag:sandbox',
        VAULTGATE_RELAY_REGISTRATIONS_FILE: join(startup.directory, 'registrations.json'),
        VAULTGATE_RELAY_REGISTRATION_MODE: startup.registrationMode,
        VAULTGATE_RELAY_ALL_ITEMS: 'true',
      }),
  };
});
vi.mock('./storage/index.ts', async (load) => {
  const actual = await load<typeof StorageModule>();
  return {
    ...actual,
    openStore: (...arguments_: Parameters<typeof actual.openStore>) => {
      const result = actual.openStore(...arguments_);
      if (result.ok) startup.closeStore = result.value.close;
      return result;
    },
  };
});
vi.mock('./bitwarden/index.ts', async (load) => {
  const actual = await load<typeof BitwardenModule>();
  const { relayVault } = await import('./test-support/relay-fixtures.ts');
  return {
    ...actual,
    startVaultSupervisor: () => ({
      client: relayVault(),
      isReady: () => true,
      source: () => ({ origin: 'none' }),
      syncState: () => ({ lastSyncAt: null }),
    }),
  };
});
vi.mock('./logger.ts', async (load) => {
  const actual = await load<typeof LoggerModule>();
  return { ...actual, createLogger: () => actual.createLogger('fatal') };
});
vi.mock('./relay/index.ts', async () => {
  const { relayHarness } = await import('./test-support/relay-fixtures.ts');
  return { createRelay: (options: RelayOptions) => relayHarness({ mint: options.mint }).app };
});

describe('main startup wiring', () => {
  it.each(['registry failure', 'log-only registration'])(
    'reaches both listeners and installs a refused mint after %s',
    async (failure) => {
      vi.resetModules();
      startup.serve.mockClear();
      startup.listener.mockClear();
      startup.adaptor.mockClear();
      startup.directory = mkdtempSync(join(tmpdir(), 'vaultgate-main-'));
      startup.registrationMode = failure === 'registry failure' ? 'enforce' : 'log-only';
      writeFileSync(
        join(startup.directory, 'missing-registry.json'),
        failure === 'registry failure' ? '{' : JSON.stringify({ templates: [] }),
        { mode: 0o600 },
      );
      const signals = vi.spyOn(process, 'once').mockReturnValue(process);
      try {
        await import('./main.ts');
        expect(startup.serve).toHaveBeenCalledOnce();
        expect(startup.listener).toHaveBeenCalledOnce();
        expect(startup.adaptor).toHaveBeenCalledOnce();
        const relay = startup.adaptor.mock.calls[0]?.[0];
        const refused = await relay?.fetch(
          new Request(`http://${RELAY_HOST}/mint/key`, {
            headers: { host: RELAY_HOST },
          }),
        );
        expect(refused?.status).toBe(503);
        expect(await refused?.json()).toStrictEqual({ code: 'mint_unavailable' });
        const server = startup.serve.mock.calls[0]?.[0];
        const mcp = await server?.fetch(
          new Request('https://vault.example.com/mcp', {
            method: 'POST',
          }),
        );
        expect(mcp?.status).toBe(401);
        expect(signals).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
      } finally {
        signals.mockRestore();
        startup.closeStore();
        rmSync(startup.directory, { recursive: true, force: true });
      }
    },
    // Importing the complete service twice needs headroom during the parallel unit suite.
    15_000,
  );
});
