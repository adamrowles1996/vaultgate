import { fail, type Result } from '../../result.ts';

import { ToolError, type ToolFailure, type ToolSettings } from './definition.ts';

import type { ItemSummary, VaultClient } from '../../vault/client.ts';

/**
 * One item as the server has it now. The local copy can be as old as the last
 * scheduled sync, so a write that depends on what the item already holds reads
 * it through here; without a sync there is no answer and nothing may be
 * written.
 *
 * MCP-27: `bw` signs in again for a sync that finds a change, and a server
 * limits sign-ins. Past that limit `bw serve` exits, which takes the vault
 * away from every caller, so these syncs draw on one small shared budget.
 */
export async function currentItem(
  vault: VaultClient,
  id: string,
  settings: ToolSettings,
): Promise<Result<ItemSummary, ToolFailure>> {
  return settings.syncBudget.take('sync').allowed
    ? vault.currentItem(id)
    : fail(
        new ToolError(
          'rate_limited',
          'too many writes that sync the vault first; nothing was changed, try again in 90 seconds',
        ),
      );
}
