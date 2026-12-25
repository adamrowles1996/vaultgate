/**
 * One exec channel (ACT-28): the standard input written and closed, the two
 * output streams collected separately up to the capture limit (ACT-52) and
 * the exit status remembered when the server sends one.
 */
import { Capture } from '../capture.ts';

import { channelFailure } from './failures.ts';

import type { SshDriverChannel } from './driver.ts';
import type { SshCommand, SshResult } from './session.ts';

export function collectChannel(channel: SshDriverChannel, request: SshCommand): Promise<SshResult> {
  return new Promise<SshResult>((resolve, reject) => {
    const stdout = new Capture(request.captureBytes);
    const stderr = new Capture(request.captureBytes);
    let exitCode: number | null = null;
    channel.on('data', (chunk) => {
      stdout.add(chunk);
    });
    channel.stderr.on('data', (chunk) => {
      stderr.add(chunk);
    });
    channel.on('exit', (code) => {
      exitCode = typeof code === 'number' ? code : null;
    });
    channel.on('error', (error) => {
      reject(channelFailure(error));
    });
    channel.on('close', () => {
      resolve({
        exitCode,
        stdout: stdout.bytes,
        stderr: stderr.bytes,
        truncated: stdout.isTruncated || stderr.isTruncated,
      });
    });
    channel.end(request.stdin ?? '');
  });
}
