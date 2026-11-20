import { join } from 'node:path';

import { openDatabase } from '../storage/database.ts';

import type { DatabaseSync } from 'node:sqlite';

const MINT_DATABASE_FILE = 'mint-journal.sqlite';
const SYNC_FULL = 'PRAGMA synchronous = FULL';

export interface MintDatabaseOptions {
  readonly dataDir: string;
  readonly networkFs: boolean;
}

/**
A mint receipt must survive a lost host as well as a lost process before a sink may write.
*/
export function requireDurableMintWrites(database: DatabaseSync): void {
  database.exec(SYNC_FULL);
}

/**
 * Use a separate file so rollback can reopen the core database with its old schema,
 * and so only mint traffic pays for the full synchronization on each commit.
 */
export function openMintDatabase({ dataDir, networkFs }: MintDatabaseOptions): DatabaseSync {
  const database = openDatabase({ path: join(dataDir, MINT_DATABASE_FILE), networkFs });
  try {
    requireDurableMintWrites(database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
