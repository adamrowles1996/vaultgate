import { FIXED_NOW } from './in-memory-vault-logic.ts';
import { unwrapFail, unwrapOk } from './result.ts';

import type { Tool, ToolFailure, ToolSettings } from '../mcp/tools/definition.ts';
import type { Result } from '../result.ts';
import type { VaultClient } from '../vault/client.ts';

const DEFAULT_SETTINGS: ToolSettings = {
  writeOrganizations: [],
  syncBudget: { take: () => ({ allowed: true }) },
  now: () => Date.parse(FIXED_NOW),
};

/**
 * Validates raw arguments exactly as the SDK would (defaults applied), then
 * runs the tool; no organisation is writable, syncs are not limited, and the
 * time is `FIXED_NOW`, unless `settings` says otherwise.
 */
function runTool(
  tool: Tool,
  vault: VaultClient,
  input: unknown,
  settings: Partial<ToolSettings>,
): Promise<Result<Record<string, unknown>, ToolFailure>> {
  return tool.run(vault, tool.inputSchema.parse(input), { ...DEFAULT_SETTINGS, ...settings });
}

export async function runOk(
  tool: Tool,
  vault: VaultClient,
  input: unknown,
  settings: Partial<ToolSettings> = {},
): Promise<Record<string, unknown>> {
  return unwrapOk(await runTool(tool, vault, input, settings));
}

export async function runFail(
  tool: Tool,
  vault: VaultClient,
  input: unknown,
  settings: Partial<ToolSettings> = {},
): Promise<ToolFailure> {
  return unwrapFail(await runTool(tool, vault, input, settings));
}

export async function failureCode(
  tool: Tool,
  vault: VaultClient,
  input: unknown,
  settings: Partial<ToolSettings> = {},
): Promise<string> {
  const failure = await runFail(tool, vault, input, settings);
  return failure.code;
}
