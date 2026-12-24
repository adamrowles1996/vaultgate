import { openMintDatabase } from './database.ts';
import { createRegisteredMint } from './index.ts';

import type { MintDatabaseOptions } from './database.ts';
import type { RegisteredMintOptions } from './index.ts';
import type { RelayMint } from '../relay/types.ts';

type StartupOptions = Omit<RegisteredMintOptions, 'database' | 'observability'> &
  MintDatabaseOptions & {
    // Read inside the isolation boundary; an unreadable mode must disable only mint.
    readonly registrationMode: () => unknown;
    readonly observability: NonNullable<RegisteredMintOptions['observability']>;
  };

/**
RELAY-24: an opt-in mint fault must never stop MCP, actions or the credential relay.
*/
export function startMint(options: StartupOptions): {
  readonly mint: RelayMint;
  readonly close: () => void;
} {
  let database: ReturnType<typeof openMintDatabase> | undefined;
  let reason = 'mint_registration_not_enforced';
  try {
    if (options.file === undefined) {
      return {
        mint: undefined,
        close: () => {
          /*
          No journal was opened.
          */
        },
      };
    }
    if (options.registrationMode() !== 'enforce') {
      throw new Error('Mint requires enforced relay registration.');
    }
    reason = 'mint_initialization_failed';
    database = openMintDatabase(options);
    const mint = createRegisteredMint({ ...options, database });
    const opened = database;
    return {
      mint,
      close: () => {
        opened.close();
      },
    };
  } catch {
    database?.close();
    // Exception text, paths and registry contents may contain secret material.
    options.observability.audit.record({
      category: 'relay',
      action: 'relay.mint_unavailable',
      outcome: 'failure',
      details: { reason },
    });
    options.observability.logger.error(
      { reason },
      'mint disabled; other services remain available',
    );
    return {
      mint: 'unavailable',
      close: () => {
        /*
        The failed runtime owns no open journal.
        */
      },
    };
  }
}
