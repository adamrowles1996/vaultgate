/**
 * RELAY-31: whether the audit trail records a relay caller token ever being
 * issued. The trail is in the database and so in its backup, which lets the
 * relay tell a restore without its token store from a first start.
 */
import type { DatabaseSync } from 'node:sqlite';

const ISSUED =
  "SELECT 1 FROM audit_events WHERE category = 'relay' AND action = 'relay.caller_token' " +
  "AND outcome = 'ok' LIMIT 1";

export function hasIssuedCallerToken(database: DatabaseSync): boolean {
  return database.prepare(ISSUED).get() !== undefined;
}
