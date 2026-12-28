import { type Clock, createRateLimiter, type RateLimiter } from '../net/rate-limit.ts';

/**
 * MCP-27: how often tool calls may sync the vault, all clients together. A
 * Vaultwarden server allows ten sign-ins in a burst and then one a minute;
 * five and then one every 90 seconds leaves room for the scheduled syncs and
 * for a restart of `bw serve`.
 */
const SYNC_BURST = 5;
const SYNC_REFILL_MS = 90_000;

export function createSyncBudget(now: Clock): RateLimiter {
  return createRateLimiter({ limit: SYNC_BURST, windowMs: SYNC_BURST * SYNC_REFILL_MS, now });
}
