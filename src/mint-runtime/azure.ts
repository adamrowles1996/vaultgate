import type { AzureMintSink, CreateOutcome } from '../mint/types.ts';

/**
 * Azure's application settings API replaces the settings map without a documented
 * create-only precondition. Refuse until a provider adapter guarantees that
 * the registered new setting cannot replace an existing secret.
 */
export function createAzureMintAdapter(): {
  requireAvailable(): never;
  create(sink: AzureMintSink, secret: Buffer): Promise<CreateOutcome>;
  readBack(sink: AzureMintSink, objectId: string): Promise<Buffer>;
} {
  return {
    requireAvailable() {
      throw new Error(
        'Mint registry rejects Azure sinks until create-only settings are supported.',
      );
    },
    create: () => Promise.resolve({ state: 'refused' }),
    readBack: () => Promise.reject(new Error('Azure new-setting adapter unavailable.')),
  };
}
