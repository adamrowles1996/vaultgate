/**
 * What the supervisor runs beside the callers while the backend is ready: the
 * vault sync (VAULT-9) and, when an item is configured for it, the calls that
 * keep the vault data loaded (VAULT-22).
 */
import { KeepLoaded } from './keep-loaded.ts';
import { VaultSyncRunner } from './supervisor-sync.ts';

import type { BwServeApi } from './api.ts';
import type { Clock } from './clock.ts';
import type { Config } from '../config/index.ts';
import type { Logger } from '../logger.ts';
import type { VaultClient } from '../vault/client.ts';

export interface BackgroundWorkOptions {
  readonly api: BwServeApi;
  readonly client: VaultClient;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly config: Config['bitwarden'];
  readonly isChildAlive: () => boolean;
}

export class BackgroundWork {
  readonly #keepLoaded: KeepLoaded | undefined;
  readonly sync: VaultSyncRunner;

  constructor({ api, client, clock, logger, config, isChildAlive }: BackgroundWorkOptions) {
    const { syncIntervalMs: intervalMs, keepLoadedItem: itemId } = config;
    this.sync = new VaultSyncRunner({ client, clock, logger, intervalMs, isChildAlive });
    this.#keepLoaded =
      itemId === undefined ? undefined : new KeepLoaded({ api, client, clock, logger, itemId });
  }

  start(): void {
    this.sync.start();
    this.#keepLoaded?.start();
  }

  stop(): void {
    this.sync.stop();
    this.#keepLoaded?.stop();
  }
}
