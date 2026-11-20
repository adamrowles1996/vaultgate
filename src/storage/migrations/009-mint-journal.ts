import type { Migration } from './types.ts';

export const mintJournal: Migration = {
  version: 9,
  name: 'mint-journal',
  sql: `CREATE TABLE mint_journal (
    caller TEXT NOT NULL,
    request_key TEXT NOT NULL,
    template TEXT NOT NULL UNIQUE,
    record TEXT NOT NULL,
    PRIMARY KEY (caller, request_key)
  ) STRICT;`,
};
