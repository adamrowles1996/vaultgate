// cspell:ignore cmdline nohup setsid
// Drives the real `ssh` connector against a real OpenSSH server and checks what
// a call leaves behind (ACT-134). scripts/test-ssh-limit.sh sets the server and
// the accounts up and runs this as root on the same machine, so the processes
// can be read straight from /proc.
// Usage: node scripts/ssh-limit-check.mjs <port> <private key file> <host key file> <login>...
// A login is a name and what it can do: `name`, `name:root` (any command through sudo),
// `name:sleep` (only `sleep` through sudo) or `name:slow` (at least that, and its sweep is slow).
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

import { loadSshDriver, openSshSession } from '../src/actions/connectors/ssh/client.ts';
import { createSshConnector } from '../src/actions/connectors/ssh/index.ts';

const [port, keyFile, hostKeyFile, ...logins] = process.argv.slice(2);
const NEVER = new AbortController().signal;
const SETTLE_MS = 15_000;
const GRACE_MS = 3000; // What is still there after this was left behind.

const driver = await loadSshDriver();
const connector = createSshConnector({ allowAnyCommand: true });
const privateKey = readFileSync(keyFile);
const warnings = [];
const tally = { failures: 0, lastMark: 700_000 + (process.pid % 1000) * 100 };

/**
Where a step that should never start would leave its trace.
*/
const traceOf = (mark) => `/tmp/ssh-limit-check-${mark}`;

/**
Every call sleeps for a number of seconds nothing else on the machine uses, which is how its processes are found.
*/
function newMark() {
  tally.lastMark += 1;
  return String(tally.lastMark);
}

function running(mark) {
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .flatMap((pid) => {
      try {
        const words = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
        const state = readFileSync(`/proc/${pid}/stat`, 'utf8')
          .replace(/^.*\) /su, '')
          .slice(0, 1);
        return words[0].endsWith('sleep') && words[1] === mark ? [`${pid}(${state})`] : [];
      } catch {
        return []; // It ended while it was being read.
      }
    });
}

async function until(isDone, withinMs = SETTLE_MS) {
  const deadline = Date.now() + withinMs;
  while (!isDone() && Date.now() < deadline) {
    await sleep(50);
  }
  return isDone();
}

function call(username, command, { stdin, signal = NEVER, over = connector } = {}) {
  const policy = { any_command: true, timeout_ms: 60_000 };
  const context = {
    destination: {
      host: 'localhost',
      port: Number(port),
      username,
      host_key: readFileSync(hostKeyFile, 'utf8').trim(),
    },
    credential: { auth: 'key', key_field: 'key' },
    policy,
    common: policy,
    injected: { value: () => privateKey },
    pinned: [{ host: 'localhost', tls: true, address: '127.0.0.1' }],
    signal,
    outputLimit: { maxBytes: 262_144, guardBytes: 0 },
    logger: {
      warn(detail, message) {
        warnings.push(`${username}: ${message}: ${detail.reason}`);
      },
    },
  };
  return over.run(context, { command, stdin });
}

function check(name, isRight, detail = '') {
  console.log(
    `${isRight ? 'ok  ' : 'FAIL'} ${name}${isRight || detail === '' ? '' : `: ${detail}`}`,
  );
  tally.failures += isRight ? 0 : 1;
}

/**
Ends a call's time once its `count` processes are there, and checks that none is afterwards.
*/
async function endsAtLimit(login, { name, count, command, stdin }) {
  const mark = newMark();
  const limit = new AbortController();
  const pending = call(login, command(mark), { signal: limit.signal, stdin: stdin?.(mark) });
  await until(() => running(mark).length >= count);
  const before = running(mark).length;
  limit.abort();
  const outcome = await pending;
  await until(() => running(mark).length === 0, GRACE_MS);
  const left = running(mark);
  const code = outcome.ok ? 'ok' : outcome.error.code;
  const hasNextStep = existsSync(traceOf(mark));
  rmSync(traceOf(mark), { force: true });
  check(
    `${login}: at the limit, ${name}`,
    before === count && code === 'timeout' && left.length === 0 && !hasNextStep,
    `${before} of ${count} started, outcome ${code}, left [${left}], next step ${hasNextStep}`,
  );
}

const TREE = {
  name: 'a child, a grandchild and a child that ignores TERM end',
  count: 3,
  command: (mark) =>
    `sleep ${mark} & sh -c 'trap "" TERM; sleep ${mark}; :' & sh -c 'sh -c "sleep ${mark}; :"; :'; :`,
};

const AT_LIMIT = [
  TREE,
  {
    name: 'a script on stdin ends',
    count: 1,
    command: () => 'bash -l -s',
    stdin: (mark) => `sleep ${mark}\necho next\n`,
  },
  {
    name: 'a child in a session of its own ends',
    count: 2,
    command: (mark) => `setsid -f sleep ${mark} >/dev/null 2>&1 </dev/null; sleep ${mark}; :`,
  },
  {
    name: 'a child whose parent has already exited ends',
    count: 1,
    command: (mark) => `sleep ${mark} & exit 0`,
  },
  {
    name: 'the step after the running one never starts',
    count: 1,
    command: (mark) => `sleep ${mark}; : >${traceOf(mark)}`,
  },
  {
    name: 'nor does one several shells up',
    count: 1,
    command: (mark) =>
      `sh -c 'sh -c "sleep ${mark}; : >${traceOf(mark)}"; : >${traceOf(mark)}'; : >${traceOf(mark)}`,
  },
];

const ROOT_AT_LIMIT = [
  {
    name: 'a root shell ends without going on to its next step',
    count: 1,
    command: (mark) => `sudo -n sh -c 'sleep ${mark}; : >${traceOf(mark)}'; : >${traceOf(mark)}`,
  },
  {
    name: 'a root child that ignores TERM and has a child ends',
    count: 2,
    command: (mark) => `sudo -n sh -c 'trap "" TERM; sleep ${mark} & sleep ${mark}; :'`,
  },
];

const SUDO_AT_LIMIT = [
  { name: 'a sudo command ends', count: 1, command: (mark) => `sudo -n sleep ${mark}` },
  {
    name: 'a sudo command under a shell ends',
    count: 2,
    command: (mark) => `sudo -n sleep ${mark} & sleep ${mark}; :`,
  },
];

const INPUT = 'line one\n$HOME `x` "q" \u{1F511}\n'.repeat(500);

const INSIDE_LIMIT = [
  {
    name: 'output, error output and exit code are unchanged',
    command: 'printf out; printf err >&2; exit 7',
    expected: [7, 'out', 'err'],
  },
  {
    name: 'stdin arrives unchanged and is closed',
    command: 'cat',
    stdin: INPUT,
    expected: [0, INPUT, ''],
  },
  { name: 'a script on stdin runs', command: 'bash -l -s', stdin: 'exit 3', expected: [3, '', ''] },
  { name: 'a killed command has no exit code', command: 'kill -9 $$', expected: [null, '', ''] },
];

async function answers(login, { name, command, stdin, expected }) {
  const outcome = await call(login, command, { stdin });
  const seen = outcome.ok
    ? [
        outcome.value.result.exit_code,
        outcome.value.captured.stdout.toString('utf8'),
        outcome.value.captured.stderr.toString('utf8'),
      ]
    : [outcome.error.code];
  const isSame = JSON.stringify(seen) === JSON.stringify(expected);
  check(`${login}: inside the limit, ${name}`, isSame, JSON.stringify(seen));
}

/**
A job a finished call left on purpose, and a call still inside its limit, both outlive another call's limit.
*/
async function survivors(login) {
  const job = newMark();
  const other = newMark();
  await answers(login, {
    name: 'a call that starts a nohup job finishes',
    command: `nohup sleep ${job} >/dev/null 2>&1 </dev/null & echo started`,
    expected: [0, 'started\n', ''],
  });
  const limit = new AbortController();
  const beside = call(login, `sleep ${other}`, { signal: limit.signal });
  await until(() => running(other).length === 1);
  await endsAtLimit(login, TREE);
  check(`${login}: the nohup job of the finished call survives`, running(job).length === 1);
  check(`${login}: another call of the same login is untouched`, running(other).length === 1);
  limit.abort();
  await beside;
  for (const pid of running(job)) {
    process.kill(Number(pid.split('(', 1)[0]), 'SIGKILL');
  }
}

/**
 * The sweep's own limit passes while it is still at work, so the connection closes under it.
 * It has to finish by itself, and leave nothing behind, running or stopped (`T` in the list).
 */
async function outlivesItsConnection(login) {
  const mark = newMark();
  const count = TREE.count + 2;
  // The kernel wakes a stopped child that loses its parent, but not one in a session of its own.
  const detached = `setsid sh -c 'sleep ${mark}; :'`;
  const command = `sudo -n sleep ${mark} & ${detached} & ${TREE.command(mark)}`;
  const limit = new AbortController();
  const sweepLimit = new AbortController();
  const over = createSshConnector({ allowAnyCommand: true }, (connection) =>
    openSshSession(driver, connection, () => sweepLimit.signal),
  );
  const pending = call(login, command, { signal: limit.signal, over });
  await until(() => running(mark).length >= count);
  const before = running(mark).length;
  limit.abort();
  const read = (name) => readFileSync(`/home/${login}/${name}`, 'utf8');
  await until(() => read('calls') === read('hangs-after'));
  sweepLimit.abort();
  const outcome = await pending;
  const code = outcome.ok ? 'ok' : outcome.error.code;
  const isUnfinished = warnings.some(
    (warning) => warning.startsWith(`${login}: `) && warning.endsWith('goes on by itself'),
  );
  check(
    `${login}: the connection closed before the sweep was done`,
    before === count && code === 'timeout' && isUnfinished,
    `${before} of ${count} started, outcome ${code}, warnings [${warnings}]`,
  );
  await until(() => running(mark).length === 0);
  const left = running(mark);
  check(`${login}: the sweep finished all the same`, left.length === 0, `left [${left}]`);
}

async function checkLogin(argument) {
  const [login, can] = argument.split(':', 2);
  if (can === 'slow') {
    await outlivesItsConnection(login);
    return;
  }
  for (const inside of INSIDE_LIMIT) {
    await answers(login, inside);
  }
  const stopped = [
    ...AT_LIMIT,
    ...(can === 'root' || can === 'sleep' ? SUDO_AT_LIMIT : []),
    ...(can === 'root' ? ROOT_AT_LIMIT : []),
  ];
  for (const atLimit of stopped) {
    await endsAtLimit(login, atLimit);
  }
  await survivors(login);
}

// The logins share nothing, so they are checked side by side.
await Promise.all(logins.map((argument) => checkLogin(argument)));
const slow = new Set(
  logins.filter((login) => login.endsWith(':slow')).map((login) => login.slice(0, -5)),
);
const unexpected = warnings.filter((warning) => !slow.has(warning.split(':', 1)[0]));
check('no other sweep reported anything left', unexpected.length === 0, unexpected.join('; '));
process.exit(tally.failures > 0 ? 1 : 0);
