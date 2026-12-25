/**
 * Ending a call that passed its limit (ACT-134). Closing the connection ends
 * nothing on the server, and a `signal` request on the channel cannot do it
 * either: `ssh2` drops one made after the standard input was closed, OpenSSH
 * refuses one for a root login, and it would not reach `sudo` commands or
 * detached children. So a second channel on the same connection runs the fixed
 * script of `sweep-script.ts`, which ends everything the call started. If the
 * sweep's own limit passes, the connection closes and the script finishes by
 * itself. Whenever something may be left, the operator's log says so.
 */
import { ActionError } from '../../errors.ts';
import { Capture } from '../capture.ts';

import { execute } from './exec.ts';
import { messageOf } from './failures.ts';
import {
  SWEEP_CLEAN,
  SWEEP_COMMAND,
  SWEEP_SCRIPT,
  SWEEP_SESSION,
  SWEEP_STARTED,
} from './sweep-script.ts';

import type { SshDriverClient } from './driver.ts';
import type { SshCommand, SshResult } from './session.ts';
import type { Logger } from '../../../logger.ts';

/**
The sweep starts when the call has no time left, so it has a limit of its own, as WinRM's clean-up does (ACT-90).
It is long because the server is often overloaded by then, and the caller already has its answer.
*/
const SWEEP_TIMEOUT_MS = 30_000;

export function sweepSignal(): AbortSignal {
  return AbortSignal.timeout(SWEEP_TIMEOUT_MS);
}

const SWEEP: SshCommand = { command: SWEEP_COMMAND, stdin: SWEEP_SCRIPT, captureBytes: 4096 };

/**
 * What the sweep could not end, or nothing. Only the script's own words are
 * repeated: an account with a forced command answers with something else, and
 * a server's output does not belong in the log.
 */
function leftBy({ exitCode, stdout }: SshResult): string | undefined {
  const said = stdout.toString('utf8').trimEnd();
  const report = said.slice(said.lastIndexOf('\n') + 1);
  // Ending the login session ends the script with it, so it closes with no exit status.
  if (report === SWEEP_CLEAN || (report === SWEEP_SESSION && exitCode === null)) {
    return undefined;
  }
  return report.startsWith('vaultgate: ') ? report : 'the server did not run the sweep';
}

/**
Why the sweep never answered: the library's own words when the server refused the channel, else the code.
*/
function reasonOf(error: unknown): string {
  if (error instanceof ActionError) {
    const message = error.detail?.['message'];
    return typeof message === 'string' ? message : error.code;
  }
  return messageOf(error);
}

async function sweep(client: SshDriverClient, signal: AbortSignal): Promise<string | undefined> {
  const stdout = new Capture(SWEEP.captureBytes);
  try {
    return leftBy(await execute(client, SWEEP, { signal, stdout }));
  } catch (error) {
    return stdout.bytes.includes(SWEEP_STARTED)
      ? 'the sweep has not finished and goes on by itself'
      : reasonOf(error);
  }
}

export interface SweepContext {
  readonly client: SshDriverClient;
  readonly logger: Logger;
  readonly signal: () => AbortSignal;
}

export async function endCall({ client, logger, signal }: SweepContext): Promise<void> {
  const reason = await sweep(client, signal());
  if (reason !== undefined) {
    logger.warn({ reason }, 'a timed-out ssh command may have left a process running');
  }
}
