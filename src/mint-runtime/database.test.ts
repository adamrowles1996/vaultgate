import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../storage/database.ts';

import { openMintDatabase } from './database.ts';
import { createMintJournal } from './journal.ts';

function testDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'vaultgate-mint-database-test-'));
  return {
    dataDir: directory,
    [Symbol.dispose](): void {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

describe('RELAY-21 dedicated mint journal database', () => {
  it.each([
    { networkFs: false, mode: 'wal' },
    { networkFs: true, mode: 'truncate' },
  ])('uses FULL synchronization and file mode 0600 in $mode mode', ({ networkFs, mode }) => {
    using fixture = testDirectory();
    const { dataDir } = fixture;
    using database = openMintDatabase({ dataDir, networkFs });
    expect(statSync(join(dataDir, 'mint-journal.sqlite')).mode & 0o777).toBe(0o600);
    expect(database.prepare('PRAGMA synchronous').get()).toMatchObject({ synchronous: 2 });
    expect(database.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: mode });
  });

  it('keeps the mint table and stronger synchronization off the core database', () => {
    using fixture = testDirectory();
    const { dataDir } = fixture;
    using core = openDatabase({ path: join(dataDir, 'vaultgate.sqlite'), networkFs: false });
    using mint = openMintDatabase({ dataDir, networkFs: false });
    createMintJournal(mint);
    const table = "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'mint_journal'";
    expect(mint.prepare(table).get()).toMatchObject({ name: 'mint_journal' });
    expect(core.prepare(table).get()).toBeUndefined();
    expect(core.prepare('PRAGMA synchronous').get()).toMatchObject({ synchronous: 1 });
  });

  it('closes an opened database if setting FULL synchronization fails', () => {
    using fixture = testDirectory();
    const exec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      statement,
    ) {
      if (statement === 'PRAGMA synchronous = FULL') {
        throw new Error('synthetic pragma failure');
      }
      exec.call(this, statement);
    });
    const close = vi.spyOn(DatabaseSync.prototype, 'close');
    expect(() => openMintDatabase({ dataDir: fixture.dataDir, networkFs: false })).toThrow(
      'synthetic pragma failure',
    );
    expect(close).toHaveBeenCalledOnce();
  });
});
