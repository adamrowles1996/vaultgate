import { describe, expect, it } from 'vitest';

import { openTestDatabase } from '../test-support/database.ts';
import { captureLogger } from '../test-support/logging.ts';

import { hasIssuedCallerToken } from './caller-tokens.ts';
import { StoreAuditSink } from './store-sink.ts';

describe('hasIssuedCallerToken', () => {
  it('RELAY-31 is true only once a caller token was issued, not refused or merely missing', () => {
    const database = openTestDatabase();
    let ids = 0;
    const audit = new StoreAuditSink({
      database,
      logger: captureLogger().logger,
      now: () => 0,
      newId: () => `event-${String((ids += 1))}`,
    });
    expect(hasIssuedCallerToken(database)).toBe(false);
    audit.record({ category: 'relay', action: 'relay.caller_token', outcome: 'failure' });
    audit.record({ category: 'relay', action: 'relay.caller_token_unbound', outcome: 'ok' });
    expect(hasIssuedCallerToken(database)).toBe(false);
    audit.record({ category: 'relay', action: 'relay.caller_token', outcome: 'ok' });
    expect(hasIssuedCallerToken(database)).toBe(true);
  });
});
