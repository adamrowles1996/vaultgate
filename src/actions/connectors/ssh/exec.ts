/**
 * One command on an open connection, under a limit (ACT-28, ACT-59). When the
 * limit passes the outcome is `timeout` whatever the command does next, and
 * it is not given until `atLimit` has finished with the command, so the
 * connection stays open for as long as that takes and no longer.
 */
import { ActionError } from '../../errors.ts';

import { collectChannel } from './channel.ts';
import { EXEC_OPTIONS, type SshDriverChannel, type SshDriverClient } from './driver.ts';

import type { SshCommand, SshResult } from './session.ts';

export interface ExecLimit {
  readonly signal: AbortSignal;
  /**
  Never rejects. The channel is `undefined` when the server had not opened it yet.
  */
  readonly atLimit: (channel: SshDriverChannel | undefined) => Promise<void>;
}

export async function execute(
  client: SshDriverClient,
  request: SshCommand,
  { signal, atLimit }: ExecLimit,
): Promise<SshResult> {
  const isOver = (): boolean => signal.aborted;
  if (isOver()) {
    throw new ActionError('timeout');
  }
  const limit = new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(new ActionError('timeout'));
    });
  });
  let opened: SshDriverChannel | undefined;
  const command = new Promise<SshResult>((resolve, reject) => {
    client.exec(request.command, EXEC_OPTIONS, (error, channel) => {
      if (error !== undefined) {
        reject(new ActionError('upstream_error', { message: error.message }));
        return;
      }
      // A channel that opens after the limit gets no input: `atLimit` is already ending its command.
      if (isOver()) {
        return;
      }
      opened = channel;
      // Listened to in this same turn: a short command's exit may be in the packet after this one.
      resolve(collectChannel(channel, request));
    });
  });
  try {
    return await Promise.race([command, limit]);
  } catch (error) {
    if (isOver()) {
      await atLimit(opened);
    }
    throw error;
  }
}
