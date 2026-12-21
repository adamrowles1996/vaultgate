import * as fs from 'node:fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { auditFileRegistrations, registrationAuditIdentity } from './relay-audit-registration.ts';

vi.mock('node:fs', async (original) => ({
  ...(await original<typeof fs>()),
  closeSync: vi.fn(),
  fstatSync: vi.fn(),
  lstatSync: vi.fn(),
  openSync: vi.fn(),
  readSync: vi.fn(),
}));

const RECORD = {
  nodeId: 'n-own',
  sessionId: 'host-static',
  expiresAt: 2000,
  access: 'full' as const,
};
const state = { text: '' };
const warn = vi.fn();
const regular = () => ({ uid: 0, mode: 0o640, size: state.text.length, isFile: () => true });
const anchor = '/operator/registrations.json';
const cases = [
  { name: 'unset', path: undefined, setup: () => vi.mocked(fs.openSync).mockClear() },
  { name: 'relative', path: 'relative', setup: () => vi.mocked(fs.openSync).mockClear() },
  {
    name: 'traversal',
    path: '/operator/../registrations.json',
    setup: () => vi.mocked(fs.openSync).mockClear(),
  },
  {
    name: 'unreadable',
    path: anchor,
    setup: () =>
      vi.mocked(fs.openSync).mockImplementation(() => {
        throw new Error('secret');
      }),
  },
  {
    name: 'malformed',
    path: anchor,
    setup: () => {
      state.text = '{';
    },
  },
  {
    name: 'non-root',
    path: anchor,
    setup: () => vi.mocked(fs.fstatSync).mockReturnValue({ ...regular(), uid: 999 } as fs.Stats),
  },
  {
    name: 'group-writable',
    path: anchor,
    setup: () => vi.mocked(fs.fstatSync).mockReturnValue({ ...regular(), mode: 0o660 } as fs.Stats),
  },
  {
    name: 'other-writable',
    path: anchor,
    setup: () => vi.mocked(fs.fstatSync).mockReturnValue({ ...regular(), mode: 0o642 } as fs.Stats),
  },
  {
    name: 'directory',
    path: anchor,
    setup: () =>
      vi.mocked(fs.fstatSync).mockReturnValue({ ...regular(), isFile: () => false } as fs.Stats),
  },
  {
    name: 'oversize',
    path: anchor,
    setup: () =>
      vi.mocked(fs.fstatSync).mockReturnValue({ ...regular(), size: 1024 * 1024 + 1 } as fs.Stats),
  },
  {
    name: 'unsafe-parent',
    path: anchor,
    setup: () =>
      vi
        .mocked(fs.lstatSync)
        .mockReturnValue({ uid: 0, mode: 0o777, isDirectory: () => true } as fs.Stats),
  },
  {
    name: 'symlink-parent',
    path: anchor,
    setup: () =>
      vi
        .mocked(fs.lstatSync)
        .mockReturnValue({ uid: 0, mode: 0o750, isDirectory: () => false } as fs.Stats),
  },
  {
    name: 'root-service',
    path: anchor,
    setup: () => vi.spyOn(process, 'getuid').mockReturnValue(0),
  },
];

describe('log-only operator audit anchor', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(process, 'getuid').mockReturnValue(999);
    state.text = JSON.stringify({ version: 1, registrations: [RECORD] });
    vi.mocked(fs.openSync).mockReturnValue(42);
    vi.mocked(fs.fstatSync).mockReturnValue(regular() as fs.Stats);
    vi.mocked(fs.lstatSync).mockReturnValue({
      uid: 0,
      mode: 0o750,
      isDirectory: () => true,
    } as fs.Stats);
    vi.mocked(fs.readSync).mockImplementation((_fd, buffer) =>
      Buffer.from(state.text).copy(buffer as Buffer),
    );
  });

  it('RELAY-19 reads only the protected descriptor and sees replacements without restart', () => {
    const source = auditFileRegistrations(anchor, warn);
    expect(warn).not.toHaveBeenCalled();
    expect(source.find('n-own', 1000)).toStrictEqual({ registration: RECORD });
    expect(fs.openSync).toHaveBeenCalledWith(
      anchor,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    expect(fs.closeSync).toHaveBeenCalledWith(42);
    state.text = '{';
    expect(source.find('n-own', 1000)).toStrictEqual({ problem: 'registry_unavailable' });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(cases)(
    'RELAY-19 $name gives one redacted startup warning and no registration',
    ({ path, setup }) => {
      setup();
      const source = auditFileRegistrations(path, warn);
      expect(warn).toHaveBeenCalledExactlyOnceWith();
      expect(source.mode).toBe('log-only');
      expect(source.find('n-own', 1000)).toStrictEqual({ problem: 'registry_unavailable' });
      expect(source.find('n-own', 1000)).toStrictEqual({ problem: 'registry_unavailable' });
      expect(warn).toHaveBeenCalledOnce();
    },
  );

  it('RELAY-19 never invents AI attribution for host ids or invalid composite ids', () => {
    for (const sessionId of [
      'host-static',
      'not-a-uuid/native',
      '11111111-1111-4111-8111-111111111111/',
      '11111111-1111-4111-8111-111111111111/native/extra',
    ]) {
      expect(registrationAuditIdentity({ ...RECORD, sessionId })).toStrictEqual({
        nodeId: RECORD.nodeId,
        sessionId,
      });
    }
  });
});
