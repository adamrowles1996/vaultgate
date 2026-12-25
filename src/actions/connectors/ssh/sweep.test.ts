import { describe, expect, it } from 'vitest';

import { HOST_KEYS } from '../../../test-support/fake-ssh-client.ts';
import {
  answerChannel,
  FakeSsh2Client,
  type ChannelAnswer,
} from '../../../test-support/fake-ssh2.ts';
import { captureLogger } from '../../../test-support/logging.ts';

import { openSshSession } from './client.ts';
import {
  SWEEP_CLEAN,
  SWEEP_COMMAND,
  SWEEP_SCRIPT,
  SWEEP_SESSION,
  SWEEP_STARTED,
} from './sweep-script.ts';
import { sweepSignal } from './sweep.ts';

const COMMAND = 'systemctl status nginx';

async function started(client = new FakeSsh2Client()) {
  const limit = new AbortController();
  const cleanup = new AbortController();
  const { logger, lines } = captureLogger();
  const opening = openSshSession(
    () => client,
    {
      host: 'build.example.com',
      address: '93.184.216.34',
      port: 22,
      username: 'vaultgate',
      hostKey: HOST_KEYS.pinned,
      auth: { kind: 'password', password: 'PASSWORD' },
      connectTimeoutMs: 30_000,
      signal: limit.signal,
      logger,
    },
    () => cleanup.signal,
  );
  client.ready();
  const session = await opening;
  const exec = () => session.exec({ command: COMMAND, stdin: 'input', captureBytes: 1024 });
  return { client, limit, cleanup, exec, logged: lines };
}

/**
Lets the sweep open its channel, which it does a few promise turns after the limit.
*/
function turn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
A call stopped at its limit whose sweep the server answers as given.
*/
async function sweptWith(answer: ChannelAnswer) {
  const call = await started();
  const result = call.exec();
  call.limit.abort();
  await turn();
  answerChannel(call.client.sweepChannel, answer);
  await expect(result).rejects.toMatchObject({ code: 'timeout' });
  return call;
}

describe('a call that passes its limit', () => {
  it('ACT-59 ACT-134 answers timeout once the sweep says nothing is left, and logs nothing', async () => {
    const { client, logged } = await sweptWith({ stdout: `${SWEEP_CLEAN}\n`, exitCode: 0 });
    expect(client.execs.map(({ command }) => command)).toStrictEqual([COMMAND, SWEEP_COMMAND]);
    expect(client.sweepChannel.written).toStrictEqual([SWEEP_SCRIPT]);
    expect(logged()).toStrictEqual([]);
  });

  it('ACT-134 takes a sweep that ended its own login session as complete', async () => {
    const { logged } = await sweptWith({ stdout: `${SWEEP_SESSION}\n`, signalled: true });
    expect(logged()).toStrictEqual([]);
  });

  it('ACT-134 waits for the sweep even when the command ends first, so the connection stays open for it', async () => {
    const { client, limit, exec } = await started();
    let isSettled = false;
    const result = exec();
    const watch = async (): Promise<void> => {
      await Promise.allSettled([result]);
      isSettled = true;
    };
    const watched = watch();
    limit.abort();
    answerChannel(client.channel, { signalled: true });
    await turn();
    expect(isSettled).toBe(false);
    answerChannel(client.sweepChannel, { stdout: SWEEP_CLEAN, exitCode: 0 });
    await watched;
    await expect(result).rejects.toMatchObject({ code: 'timeout' });
  });

  it.each([
    [
      'names what it could not end',
      'vaultgate: left running: 41 42',
      'vaultgate: left running: 41 42',
    ],
    [
      'could not end the login session either',
      `${SWEEP_SESSION}\nvaultgate: left running: 41`,
      'vaultgate: left running: 41',
    ],
    [
      'was answered by a forced command',
      'backup of customer-db done',
      'the server did not run the sweep',
    ],
    ['was answered with nothing', '', 'the server did not run the sweep'],
  ])('ACT-134 warns the operator when the sweep %s', async (_name, stdout, reason) => {
    const { logged } = await sweptWith({ stdout, exitCode: 0 });
    expect(logged()).toMatchObject([{ reason }]);
  });

  it('ACT-134 warns when the server refuses a second channel', async () => {
    const { client, limit, exec, logged } = await started();
    client.sweepError = new Error('open failed');
    const result = exec();
    limit.abort();
    await expect(result).rejects.toMatchObject({ code: 'timeout' });
    expect(logged()).toMatchObject([{ reason: 'open failed' }]);
  });

  it('ACT-134 warns when the connection is already gone and the library throws', async () => {
    const { client, limit, exec, logged } = await started();
    const result = exec();
    client.exec = () => {
      throw new Error('Not connected');
    };
    limit.abort();
    await expect(result).rejects.toMatchObject({ code: 'timeout' });
    expect(logged()).toMatchObject([{ reason: 'Not connected' }]);
  });

  it('ACT-134 leaves a sweep that passes its own limit to finish by itself, and says so', async () => {
    const { client, limit, cleanup, exec, logged } = await started();
    const result = exec();
    limit.abort();
    await turn();
    client.sweepChannel.write(`${SWEEP_STARTED}\n`);
    cleanup.abort();
    await expect(result).rejects.toMatchObject({ code: 'timeout' });
    expect(logged()).toMatchObject([
      { reason: 'the sweep has not finished and goes on by itself' },
    ]);
  });

  it('ACT-134 warns when the server started something else instead and that hangs', async () => {
    const { client, limit, cleanup, exec, logged } = await started();
    const result = exec();
    limit.abort();
    await turn();
    client.sweepChannel.write('a forced command, still going');
    cleanup.abort();
    await expect(result).rejects.toMatchObject({ code: 'timeout' });
    expect(logged()).toMatchObject([{ reason: 'timeout' }]);
  });

  it('ACT-134 never sends STOP, so nothing can be left frozen however the sweep ends', () => {
    expect(SWEEP_SCRIPT).not.toMatch(/kill[^\n]*STOP/u);
  });

  it('ACT-134 sweeps a command the server had not confirmed yet, and gives it no input afterwards', async () => {
    const { client, limit, cleanup, exec } = await started();
    client.isHolding = true;
    const result = exec();
    limit.abort();
    await turn();
    cleanup.abort();
    await expect(result).rejects.toMatchObject({ code: 'timeout' });
    client.openHeld();
    expect(client.execs.map(({ command }) => command)).toStrictEqual([COMMAND, SWEEP_COMMAND]);
    expect(client.channel.written).toStrictEqual([]);
  });

  it('ACT-59 never starts the command when the limit passed while the connection was opening', async () => {
    const { client, limit, exec } = await started();
    limit.abort();
    await expect(exec()).rejects.toMatchObject({ code: 'timeout' });
    expect(client.execs).toStrictEqual([]);
  });

  it('ACT-134 gives the sweep a limit of its own that has not passed', () => {
    expect(sweepSignal().aborted).toBe(false);
  });
});

describe('a call that ends inside its limit', () => {
  it('ACT-28 ACT-134 opens no second channel and sends the command as it was given', async () => {
    const { client, limit, exec, logged } = await started();
    const result = exec();
    answerChannel(client.channel, { stdout: 'out', stderr: 'err', exitCode: 7 });
    expect(await result).toStrictEqual({
      exitCode: 7,
      stdout: Buffer.from('out'),
      stderr: Buffer.from('err'),
      truncated: false,
    });
    limit.abort();
    expect(client.execs.map(({ command }) => command)).toStrictEqual([COMMAND]);
    expect(client.channel.written).toStrictEqual(['input']);
    expect(logged()).toStrictEqual([]);
  });

  it('ACT-74 passes a broken channel through as upstream_error and sweeps nothing later', async () => {
    const { client, limit, exec } = await started();
    const result = exec();
    client.channel.fail(new Error('broken pipe'));
    await expect(result).rejects.toMatchObject({ code: 'upstream_error' });
    limit.abort();
    expect(client.execs).toHaveLength(1);
  });
});
