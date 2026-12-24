/**
Log-only attribution, never an access grant. Enforcement uses its existing reader.
*/
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

import { z } from 'zod';

import { fileRegistrations, parseRegistrations } from './relay-registration.ts';

import type { RelayRegistration, RelayRegistrations } from './relay-registration.ts';

const MAX_BYTES = 1024 * 1024;
const AI_SESSION = z.uuid();

export interface RegistrationAuditIdentity {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly aiSession?: string;
}

/**
The registrar publishes sessionId as AI UUID/native ID; plain host IDs stay plain.
*/
export function registrationAuditIdentity(
  registration: RelayRegistration,
): RegistrationAuditIdentity {
  const [aiSession, native, extra] = registration.sessionId.split('/', 3);
  return {
    nodeId: registration.nodeId,
    sessionId: registration.sessionId,
    ...(aiSession !== undefined &&
      native !== undefined &&
      native.length > 0 &&
      extra === undefined &&
      AI_SESSION.safeParse(aiSession).success && { aiSession }),
  };
}

/**
Root-owned regular anchor; no writable or symlinked parent can replace it.
*/
function checkParents(path: string): void {
  let parent = dirname(path);
  for (;;) {
    const info = lstatSync(parent);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) {
      throw new Error('Invalid audit anchor.');
    }
    if (parent === '/') break;
    parent = dirname(parent);
  }
}

function readAuditFile(path: string): string {
  if (
    !isAbsolute(path) ||
    path.split('/').some((part) => part === '.' || part === '..') ||
    process.getuid?.() === 0
  ) {
    throw new Error('Invalid audit anchor.');
  }
  checkParents(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) !== 0 || info.size > MAX_BYTES) {
      throw new Error('Invalid audit anchor.');
    }
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count));
  } finally {
    closeSync(fd);
  }
}

/**
One redacted startup warning; failures never throw or cache a stale registration.
*/
export function auditFileRegistrations(
  path: string | undefined,
  warn: () => void,
  read: (path: string) => string = readAuditFile,
): RelayRegistrations {
  try {
    if (path === undefined) throw new Error('No audit anchor.');
    parseRegistrations(read(path));
  } catch {
    warn();
  }
  return fileRegistrations('log-only', path, read);
}
