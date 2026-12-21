import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';

import { descriptorPath, openDirectory } from './directories.ts';
import { MAX_SNAPSHOT_BYTES, validateSnapshot } from './validate.ts';

const NAME = 'registrations.json';
const PATHS = {
  staging: '/var/lib/relay-registrar-stage',
  destination: '/var/lib/relay-registrar-public',
};

function remove(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
}

function readStaging(directory: number): string {
  const fd = openSync(
    descriptorPath(directory, NAME),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.uid !== fstatSync(directory).uid ||
      info.nlink !== 1 ||
      (info.mode & 0o7777) !== 0o600 ||
      info.size > MAX_SNAPSHOT_BYTES
    ) {
      throw new Error('Invalid relay snapshot.');
    }
    const bytes = Buffer.alloc(MAX_SNAPSHOT_BYTES + 1);
    let count = 0;
    let received: number;
    do {
      received = readSync(fd, bytes, count, bytes.length - count, count);
      count += received;
    } while (received > 0 && count < bytes.length);
    return validateSnapshot(bytes.subarray(0, count));
  } finally {
    closeSync(fd);
  }
}

function replace(directory: number, text: string): void {
  const temporary = descriptorPath(directory, `.publish-${randomUUID()}`);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, text, 'utf8');
    fchmodSync(fd, 0o640);
    fsyncSync(fd);
    renameSync(temporary, descriptorPath(directory, NAME));
    fsyncSync(directory);
  } finally {
    closeSync(fd);
    remove(temporary);
  }
}

/**
Fixed-path root entrypoint; no environment, credentials, subprocess or network.
*/
export function publishSnapshot(paths = PATHS): void {
  if (process.getuid?.() !== 0) throw new Error('Root publisher required.');
  const destination = openDirectory(paths.destination, 'destination');
  try {
    const staging = openDirectory(paths.staging, 'staging');
    try {
      replace(destination, readStaging(staging));
    } finally {
      closeSync(staging);
    }
  } catch {
    // Audit-only withdrawal: never retain stale attribution on invalid input or IO failure.
    remove(descriptorPath(destination, NAME));
    fsyncSync(destination);
    throw new Error('Relay snapshot publication failed.');
  } finally {
    closeSync(destination);
  }
}
