/**
 * Keeps `bw serve`'s vault data loaded between reads (VAULT-22). Bitwarden
 * CLI 2026.9.0 drops what it has read about a second after the last command
 * that used it, and the next command reads, parses and decrypts it all again
 * while every call behind it waits (VAULT-20). Two calls that hand nothing
 * back stop that: a search that matches nothing keeps the decrypted item list,
 * and the username of an item that has none keeps what a read by id needs.
 */
import { randomUUID } from 'node:crypto';

import { fail, ok, type Result } from '../result.ts';

import { fieldPath, searchPath } from './requests.ts';
import { itemListSchema, stringDataSchema } from './types.ts';

import type { BwServeApi } from './api.ts';
import type { Clock } from './clock.ts';
import type { Logger } from '../logger.ts';
import type { VaultError, VaultClient } from '../vault/client.ts';

/**
How long after one round the next starts: well inside the second after which the CLI drops its data.
*/
export const KEEP_LOADED_INTERVAL_MS = 500;

/**
The pause after a failed round; it doubles up to the maximum until a round succeeds.
*/
export const KEEP_LOADED_RETRY_MS = 1000;
export const KEEP_LOADED_MAX_RETRY_MS = 60_000;

const UNSUITABLE =
  'the keep-loaded item is not a live item without a username; not keeping the vault loaded';

export interface KeepLoadedOptions {
  readonly api: BwServeApi;
  readonly client: VaultClient;
  readonly clock: Clock;
  readonly logger: Logger;
  /**
  An item that is not a login, so asking for its username finds nothing.
  */
  readonly itemId: string;
}

/**
`false`: the configured item cannot be used, so there is nothing more to try.
*/
type Round = Result<boolean, VaultError>;

export class KeepLoaded {
  readonly #options: KeepLoadedOptions;
  /**
  Matches no item: a name nobody chose, new for each process.
  */
  readonly #search = searchPath({ text: randomUUID(), limit: 1 }, false);
  /**
  The run in progress; a round that ends after `stop` or a restart sees it has changed and goes no further.
  */
  #run: symbol | undefined;
  #cancel: (() => void) | undefined;
  #retryMs = 0;

  constructor(options: KeepLoadedOptions) {
    this.#options = options;
  }

  /**
  One read of the item when a run starts, so a wrong id is reported rather than half working.
  */
  async #check(): Promise<Round> {
    const item = await this.#options.client.getItem(this.#options.itemId);
    if (item.ok) {
      return ok(item.value.type !== 'login' && item.value.deletedDate === null);
    }
    return item.error.code === 'not_found' ? ok(false) : item;
  }

  async #touch(): Promise<Round> {
    const { api, itemId } = this.#options;
    const searched = await api.call({ method: 'GET', path: this.#search, schema: itemListSchema });
    if (!searched.ok) {
      return searched;
    }
    const username = await api.call({
      method: 'GET',
      path: fieldPath('username', itemId),
      schema: stringDataSchema,
    });
    if (username.ok) {
      return ok(false);
    }
    return username.error.code === 'not_found' ? ok(true) : fail(username.error);
  }

  #failed(error: VaultError): number {
    if (this.#retryMs === 0) {
      this.#options.logger.warn({ err: error }, 'keeping the vault loaded failed; retrying');
    }
    this.#retryMs = Math.min(
      Math.max(this.#retryMs * 2, KEEP_LOADED_RETRY_MS),
      KEEP_LOADED_MAX_RETRY_MS,
    );
    return this.#retryMs;
  }

  async #round(run: symbol, isChecked: boolean): Promise<void> {
    const outcome = await (isChecked ? this.#touch() : this.#check());
    if (this.#run !== run) {
      return;
    }
    if (!outcome.ok) {
      this.#next(run, isChecked, this.#failed(outcome.error));
      return;
    }
    if (!outcome.value) {
      this.stop();
      this.#options.logger.warn(UNSUITABLE);
      return;
    }
    if (!isChecked) {
      this.#options.logger.info('keeping the vault loaded');
    }
    this.#retryMs = 0;
    this.#next(run, true, KEEP_LOADED_INTERVAL_MS);
  }

  /**
  The next round is scheduled only once the last has ended, so rounds never queue up.
  */
  #next(run: symbol, isChecked: boolean, delayMs: number): void {
    this.#cancel = this.#options.clock.schedule(() => {
      void this.#round(run, isChecked);
    }, delayMs);
  }

  /**
  Starts a run; called each time the backend becomes ready.
  */
  start(): void {
    this.stop();
    const run = Symbol('run');
    this.#run = run;
    this.#next(run, false, KEEP_LOADED_INTERVAL_MS);
  }

  /**
  Ends the run; a round in flight finishes on its own and starts nothing.
  */
  stop(): void {
    this.#run = undefined;
    this.#cancel?.();
    this.#cancel = undefined;
    this.#retryMs = 0;
  }
}
