import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { captureLogger } from '../test-support/logging.ts';
import { RecordingSink, relayVault } from '../test-support/relay-fixtures.ts';

import { createRegisteredMint } from './index.ts';

describe('registered mint composition', () => {
  it('announces a registered engine through the supplied safe observability sinks', () => {
    const directory = mkdtempSync(join(tmpdir(), 'mint-registration-'));
    using database = new DatabaseSync(':memory:');
    try {
      const file = join(directory, 'registry.json');
      writeFileSync(file, JSON.stringify({ templates: [] }), { mode: 0o600 });
      const { logger, lines } = captureLogger();
      const audit = new RecordingSink();
      const mint = createRegisteredMint({
        file,
        enabled: true,
        writeOrganizations: [],
        vault: relayVault(),
        actions: undefined,
        database,
        observability: { logger, audit },
      });
      expect(mint?.key('unregistered')).toStrictEqual({ status: 403, body: { code: 'forbidden' } });
      expect(lines()).toStrictEqual([]);
      expect(audit.events).toStrictEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
