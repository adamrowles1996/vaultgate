import { describe, expect, it } from 'vitest';

import { addressLabel, hasLogin, safeAddress, shownAddresses } from './addresses.ts';

const TOKEN = ['ghp', '0a1b2c3d4e'.repeat(4)].join('_');

describe('an address drawn on a page', () => {
  it.each([
    ['https://db.example.com:1444/x?tab=1#top', 'https://db.example.com:1444/x?tab=1#top'],
    ['db.example.com:1433', 'db.example.com:1433'],
    ['production', 'production'],
    ['https://svc:made-up@app.example.com/login?next=1#x', 'https://app.example.com/login'],
    ['https://svc@app.example.com', 'https://app.example.com/'],
    ['https://app.example.com/hook?code=made-up', 'https://app.example.com/hook'],
    ['postgresql://svc:made-up@db.example.com:5432/app', 'db.example.com:5432'],
    ['ssh://svc@db.example.com', 'db.example.com'],
    ['//files.example.com/share', '//files.example.com/share'],
    ['//svc:made-up@app.example.com/x', 'app.example.com'],
    [' //svc@app.example.com:8443/x', 'app.example.com:8443'],
    ['https://app.example.com/cb#access_token=made-up', 'https://app.example.com/cb'],
  ])('ACT-2 offers %j as %j', (held, offered) => {
    expect(safeAddress(held)).toBe(offered);
  });

  it.each([
    [TOKEN],
    [`https://app.example.com/hook/${TOKEN}`],
    [`https://${TOKEN}:x@app.example.com/hook/${TOKEN}`],
    ['svc:made-up@db.example.com:5432'],
    ['Server=db.example.com;Password=made-up;'],
  ])('ACT-2 offers nothing of an address whose secret cannot be cut away', (held) => {
    expect(safeAddress(held)).toBeUndefined();
  });

  it('ACT-5 knows a URL with a login in it from every other text', () => {
    expect(hasLogin('https://svc:made-up@app.example.com')).toBe(true);
    expect(hasLogin('https://:made-up@app.example.com')).toBe(true);
    expect(hasLogin('ssh://svc@app.example.com')).toBe(true);
    expect(hasLogin('//svc:made-up@app.example.com')).toBe(true);
    expect(hasLogin('//app.example.com')).toBe(false);
    expect(hasLogin('https://app.example.com')).toBe(false);
    expect(hasLogin('ops@example.com')).toBe(false);
  });

  it('ACT-5 names an address by its host, or as written only when it can hold no login', () => {
    expect(addressLabel('https://svc:made-up@db.example.com/admin')).toBe('db.example.com');
    expect(addressLabel('db.example.com:1433')).toBe('db.example.com:1433');
    expect(addressLabel('not a url')).toBe('not a url');
    expect(addressLabel('svc:made-up@db.example.com')).toBe('address hidden');
    expect(addressLabel('https//svc:made-up@db.example.com')).toBe('address hidden');
    expect(addressLabel(TOKEN)).toBe('address hidden');
    expect(addressLabel('//svc:made-up@db.example.com/x')).toBe('db.example.com');
  });
});

describe('a login’s addresses in metadata', () => {
  it('MCP-23 gives each address whole or as its safe part, and names those it did not give whole', () => {
    expect(
      shownAddresses([
        'https://app.example.com/login?next=1',
        'https://svc:made-up@app.example.com/login?next=1',
        TOKEN,
        String.raw`^https://.*\.example\.com$`,
      ]),
    ).toStrictEqual({
      shown: [
        'https://app.example.com/login?next=1',
        'https://app.example.com/login',
        String.raw`^https://.*\.example\.com$`,
      ],
      withheld: ['login.uri.2', 'login.uri.3'],
    });
    expect(shownAddresses([])).toStrictEqual({ shown: [], withheld: [] });
  });
});
