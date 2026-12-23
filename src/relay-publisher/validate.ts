import { parseRegistrations } from '../auth/relay-registration.ts';

export const MAX_SNAPSHOT_BYTES = 1024 * 1024;

/**
Same strict schema as the consumer, with no scoped registrations permitted.
*/
export function validateSnapshot(bytes: Uint8Array): string {
  if (bytes.length > MAX_SNAPSHOT_BYTES) {
    throw new Error('Invalid relay snapshot.');
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const registrations = parseRegistrations(text);
  if (registrations.some((entry) => entry.access !== 'full')) {
    throw new Error('Invalid relay snapshot.');
  }
  return JSON.stringify({ version: 1, registrations });
}
