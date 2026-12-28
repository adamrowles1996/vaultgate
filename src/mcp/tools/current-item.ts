import type { Result } from '../../result.ts';
import type { ItemSummary, VaultClient, VaultError } from '../../vault/client.ts';

/**
 * One item as the server has it now. The local copy can be as old as the last
 * scheduled sync, so a write that depends on what the item already holds
 * (MCP-24, MCP-25) reads it through here; when the sync fails there is no
 * answer and nothing may be written.
 */
export async function currentItem(
  vault: VaultClient,
  id: string,
): Promise<Result<ItemSummary, VaultError>> {
  const synced = await vault.sync();
  return synced.ok ? vault.getItem(id) : synced;
}
