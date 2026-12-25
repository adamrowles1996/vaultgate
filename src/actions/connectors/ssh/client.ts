/**
 * The SSH session over `ssh2` (ACT-87): one client per call, connected to the
 * pinned address with the host name kept for the host-key lookup (ACT-55),
 * the presented key checked against the pinned one during the key exchange
 * and before any authentication method is offered, one exec channel per call
 * and the connection ended when the call ends (ACT-28, ACT-58). A call that
 * passes its limit has everything it started ended first (ACT-134). The
 * library is loaded through a dynamic import, so a deployment that never
 * enables `ssh` never loads it (ACT-73).
 */
import { ActionError } from '../../errors.ts';

import { connectConfigOf, type SshDriver, type SshDriverClient } from './driver.ts';
import { execute } from './exec.ts';
import { connectFailure } from './failures.ts';
import { endCall, sweepSignal } from './sweep.ts';

import type { SshConnection, SshSession } from './session.ts';

function createSession(
  client: SshDriverClient,
  { signal, logger }: SshConnection,
  cleanupSignal: () => AbortSignal,
): SshSession {
  const context = { client, logger, signal: cleanupSignal };
  return {
    exec: (request) =>
      execute(client, request, { signal, atLimit: (channel) => endCall(context, channel) }),
    close: () => {
      client.end();
    },
  };
}

/**
 * ACT-87: a key that is not the pinned one fails the call with
 * `host_key_mismatch`, and because `ssh2` calls the verifier during the key
 * exchange the credential is never offered. The library reports the refusal
 * as a handshake error, so the mismatch is remembered and answered as itself.
 */
export function openSshSession(
  create: SshDriver,
  connection: SshConnection,
  cleanupSignal: () => AbortSignal = sweepSignal,
): Promise<SshSession> {
  return new Promise<SshSession>((resolve, reject) => {
    const client = create();
    let isMismatch = false;
    client.on('ready', () => {
      resolve(createSession(client, connection, cleanupSignal));
    });
    client.on('error', (error) => {
      reject(isMismatch ? new ActionError('host_key_mismatch') : connectFailure(error));
      client.end();
    });
    client.connect(
      connectConfigOf(connection, () => {
        isMismatch = true;
      }),
    );
  });
}

/**
ACT-73: `ssh2` is reached only from here, and only when an `ssh` call actually runs.
*/
export async function loadSshDriver(): Promise<SshDriver> {
  const { Client } = await import('ssh2');
  return () => new Client();
}

export async function sshSession(
  connection: SshConnection,
  load: () => Promise<SshDriver> = loadSshDriver,
): Promise<SshSession> {
  return openSshSession(await load(), connection);
}
