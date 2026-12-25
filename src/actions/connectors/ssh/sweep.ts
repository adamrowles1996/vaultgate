/**
 * Ending a call that passed its limit (ACT-134). `KILL` on the channel reaches
 * the one process the server started for it: not its children, and not a
 * `sudo` command, which the login may not signal. So a second channel on the
 * same connection runs the fixed script of `sweep-script.ts`, which ends
 * everything the call started. Where that cannot be done (the server refuses a
 * second channel, or has no POSIX shell) the channel's `KILL` is still sent,
 * and the operator's log says that something may be left.
 */
import { ActionError } from '../../errors.ts';

import { execute } from './exec.ts';
import { messageOf } from './failures.ts';
import { SWEEP_CLEAN, SWEEP_COMMAND, SWEEP_SCRIPT, SWEEP_SESSION } from './sweep-script.ts';

import type { SshDriverChannel, SshDriverClient } from './driver.ts';
import type { SshCommand, SshResult } from './session.ts';
import type { Logger } from '../../../logger.ts';

/**
The sweep starts when the call has no time left, so it has a short limit of its own, as WinRM's clean-up does (ACT-90).
*/
const SWEEP_TIMEOUT_MS = 10_000;

export function sweepSignal(): AbortSignal {
  return AbortSignal.timeout(SWEEP_TIMEOUT_MS);
}

const SWEEP: SshCommand = { command: SWEEP_COMMAND, stdin: SWEEP_SCRIPT, captureBytes: 4096 };

function kill(channel: SshDriverChannel | undefined): void {
  try {
    channel?.signal('KILL');
  } catch {
    // The channel was already gone; the call ends as `timeout` either way.
  }
}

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
Why the sweep never ran: the library's own words when the server refused the channel, else the code.
*/
function reasonOf(error: unknown): string {
  if (error instanceof ActionError) {
    const message = error.detail?.['message'];
    return typeof message === 'string' ? message : error.code;
  }
  return messageOf(error);
}

async function sweep(client: SshDriverClient, signal: AbortSignal): Promise<string | undefined> {
  try {
    const atLimit = (channel: SshDriverChannel | undefined): Promise<void> => {
      kill(channel);
      return Promise.resolve();
    };
    return leftBy(await execute(client, SWEEP, { signal, atLimit }));
  } catch (error) {
    return reasonOf(error);
  }
}

export interface SweepContext {
  readonly client: SshDriverClient;
  readonly logger: Logger;
  readonly signal: () => AbortSignal;
}

export async function endCall(
  { client, logger, signal }: SweepContext,
  channel: SshDriverChannel | undefined,
): Promise<void> {
  const reason = await sweep(client, signal());
  if (reason === undefined) {
    return;
  }
  kill(channel);
  logger.warn({ reason }, 'a timed-out ssh command may have left a process running');
}
