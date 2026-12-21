import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDirectory } from './directories.ts';
import { publishSnapshot } from './publish.ts';

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof fs>();
  return {
    ...actual,
    fstatSync: vi.fn(actual.fstatSync),
    fsyncSync: vi.fn(actual.fsyncSync),
    renameSync: vi.fn(actual.renameSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    unlinkSync: vi.fn(actual.unlinkSync),
  };
});
const native = await vi.importActual<typeof fs>('node:fs');
const text = JSON.stringify({
  version: 1,
  registrations: [{ nodeId: 'nStableID', sessionId: 'host:run', expiresAt: 1000, access: 'full' }],
});
const state = { directory: '', staging: '', destination: '' };
const input = () => join(state.staging, 'registrations.json');
const output = () => join(state.destination, 'registrations.json');
const invalidInput = [
  {
    name: 'missing',
    setup: () => {
      fs.unlinkSync(input());
    },
  },
  {
    name: 'malformed',
    setup: () => {
      fs.writeFileSync(input(), '{private-credential');
    },
  },
  {
    name: 'oversize',
    setup: () => {
      fs.writeFileSync(input(), ' '.repeat(1024 * 1024 + 1));
    },
  },
  {
    name: 'symlink',
    setup: () => {
      fs.unlinkSync(input());
      fs.symlinkSync('/etc/passwd', input());
    },
  },
  {
    name: 'directory',
    setup: () => {
      fs.unlinkSync(input());
      fs.mkdirSync(input());
    },
  },
  {
    name: 'mode',
    setup: () => {
      fs.chmodSync(input(), 0o666);
    },
  },
  {
    name: 'hard link',
    setup: () => {
      fs.linkSync(input(), join(state.staging, 'other'));
    },
  },
];
const ioFailures = [
  {
    name: 'write',
    setup: () =>
      vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
        throw new Error('write');
      }),
  },
  {
    name: 'rename',
    setup: () =>
      vi.mocked(fs.renameSync).mockImplementationOnce(() => {
        throw new Error('rename');
      }),
  },
  {
    name: 'sync',
    setup: () =>
      vi
        .mocked(fs.fsyncSync)
        .mockImplementationOnce(native.fsyncSync)
        .mockImplementationOnce(() => {
          throw new Error('sync');
        }),
  },
];

describe('root publication filesystem boundary', () => {
  beforeEach(() => {
    vi.mocked(fs.fsyncSync).mockImplementation(native.fsyncSync).mockClear();
    vi.mocked(fs.writeFileSync).mockImplementation(native.writeFileSync);
    vi.mocked(fs.renameSync).mockImplementation(native.renameSync);
    vi.mocked(fs.unlinkSync).mockImplementation(native.unlinkSync);
    state.directory = fs.mkdtempSync(join(tmpdir(), 'relay-publish-'));
    state.staging = join(state.directory, 'stage');
    state.destination = join(state.directory, 'public');
    fs.mkdirSync(state.staging, { mode: 0o700 });
    fs.mkdirSync(state.destination, { mode: 0o750 });
    fs.writeFileSync(input(), text, { mode: 0o600 });
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    // Real kernel IO; map deployment ownership onto this unprivileged test tree.
    vi.mocked(fs.fstatSync).mockImplementation((fd: number) => {
      const info = native.fstatSync(fd);
      const path = fs.readlinkSync(`/proc/self/fd/${fd}`);
      const isStaging = path === state.staging || path.startsWith(`${state.staging}/`);
      const isFixture =
        isStaging || path === state.destination || path.startsWith(`${state.destination}/`);
      return Object.assign(info, {
        uid: isStaging ? 1001 : 0,
        gid: process.getgid?.(),
        mode: isFixture ? info.mode : info.mode & ~0o022,
      });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(state.directory, { recursive: true, force: true });
  });

  it('atomically replaces with 0640 output and syncs file and directory', () => {
    fs.writeFileSync(output(), 'old', { mode: 0o640 });
    const old = fs.statSync(output()).ino;
    publishSnapshot(state);
    expect(fs.readFileSync(output(), 'utf8')).toBe(text);
    expect(fs.statSync(output()).mode & 0o777).toBe(0o640);
    expect(fs.statSync(output()).ino).not.toBe(old);
    expect(fs.fsyncSync).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(state.destination)).toStrictEqual(['registrations.json']);
  });

  it.each(invalidInput)('withdraws attribution for $name input', ({ setup }) => {
    fs.writeFileSync(output(), text, { mode: 0o640 });
    setup();
    expect(() => {
      publishSnapshot(state);
    }).toThrow('Relay snapshot publication failed.');
    expect(fs.readdirSync(state.destination)).toStrictEqual([]);
  });

  it('rejects a symlinked staging directory and unsafe public modes', () => {
    fs.renameSync(state.staging, `${state.staging}-real`);
    fs.symlinkSync(`${state.staging}-real`, state.staging);
    expect(() => {
      publishSnapshot(state);
    }).toThrow();
    fs.chmodSync(state.destination, 0o777);
    expect(() => {
      publishSnapshot(state);
    }).toThrow();
  });

  it.each(ioFailures)('withdraws and cleans temporary files after $name failure', ({ setup }) => {
    setup();
    expect(() => {
      publishSnapshot(state);
    }).toThrow('Relay snapshot publication failed.');
    expect(fs.readdirSync(state.destination)).toStrictEqual([]);
  });

  it('refuses execution as a non-root registrar', () => {
    vi.spyOn(process, 'getuid').mockReturnValue(1001);
    expect(() => {
      publishSnapshot();
    }).toThrow();
    expect(fs.readdirSync(state.destination)).toStrictEqual([]);
  });

  it.each(['relative', '/var/../stage', '/var/./stage', '/var//stage', '/var/'])(
    'rejects unsafe directory spelling %s',
    (path) => {
      expect(() => openDirectory(path, 'staging')).toThrow('Invalid publisher directory.');
    },
  );

  it('reports an unsuccessful withdrawal instead of claiming publication succeeded', () => {
    fs.unlinkSync(input());
    vi.mocked(fs.unlinkSync).mockImplementationOnce(() => {
      throw new Error('withdrawal failed');
    });
    expect(() => {
      publishSnapshot(state);
    }).toThrow('withdrawal failed');
    expect(fs.readdirSync(state.destination)).toStrictEqual([]);
  });
});
