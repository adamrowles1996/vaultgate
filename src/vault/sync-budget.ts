import { type Clock, createRateLimiter, type RateLimitDecision } from '../net/rate-limit.ts';

/**
 * MCP-27: how often callers may make vaultgate sync the vault, tool calls and
 * the credential relay together (RELAY-13). A Vaultwarden server allows ten
 * sign-ins in a burst and then one a minute; five and then one every 90
 * seconds leaves room for the scheduled syncs and for a restart of `bw serve`.
 */
const SYNC_BURST = 5;
const SYNC_REFILL_MS = 90_000;

export interface SyncBudget {
  /**
  Spends one sync, or says that none is left.
  */
  take(): RateLimitDecision;
}

/**
One per process: a second one would allow the server's limit to be passed.
*/
export function createSyncBudget(now: Clock): SyncBudget {
  const limiter = createRateLimiter({
    limit: SYNC_BURST,
    windowMs: SYNC_BURST * SYNC_REFILL_MS,
    now,
  });
  return { take: () => limiter.take('sync') };
}
