import { describe, expect, it } from 'vitest';

import { safeAddress } from './addresses.ts';
import { isSecretLookingValue } from './secret-values.ts';

/**
Made-up segments of the shapes that links carry: hex, a UUID, base64url and letters alone.
*/
const HEX = '9f8a7b6c5d';
const UUID = '0f6b2d3c-0000-4000-8000-000000000001';
const BASE64URL = 'Ab_cd-Ef_gh-Ij1kl-Mn_op-Qr';
const LETTERS = 'abcdefghijkl'.repeat(2);

describe('a secret in the path of an address', () => {
  it.each([
    `https://app.example.com/reset/${HEX}`,
    `https://app.example.com/reset/${HEX}?next=1`,
    `https://app.example.com/account/reset-password/${UUID}`,
    `https://app.example.com/token/${BASE64URL}`,
    `https://app.example.com/token/${LETTERS}`,
    `https://app.example.com/invite/${HEX}/accept`,
    `https://app.example.com/v1/apiKey/${HEX}`,
    `https://hooks.example.com/webhooks/${UUID}`,
    `app.example.com/verify/${HEX}`,
    `see https://app.example.com/magic/${HEX}, valid for a day`,
    `https://app.example.com/reset/token/${HEX}`,
    `https://app.example.com//reset/${HEX}`,
    `https://app.example.com/reset//${HEX}`,
    `https://app.example.com/2fa-reset/${HEX}`,
    `https://app.example.com/_reset/${HEX}`,
  ])('MCP-18 treats %j as secret-looking', (value) => {
    expect(isSecretLookingValue(value)).toBe(true);
    expect(safeAddress(value)).toBeUndefined();
  });

  it.each([
    'reset',
    'invite',
    'invitation',
    'activate',
    'activation',
    'verify',
    'verification',
    'confirm',
    'confirmation',
    'magic',
    'otp',
    'hook',
    'hooks',
    'webhook',
    'webhooks',
  ])('MCP-18 takes %j as the name of a secret segment', (label) => {
    expect(isSecretLookingValue(`https://app.example.com/${label}/${HEX}`)).toBe(true);
  });

  it.each([
    'https://app.example.com/token/refresh',
    'https://app.example.com/auth/oauth2callback',
    'https://app.example.com/reset/password',
    'https://app.example.com/password/forgotten-password',
    'https://app.example.com/keys/2026-12-26',
    `https://app.example.com/items/${UUID}`,
    `https://auth.example.com/${UUID}`,
    `https://token.example.com/tenants/${UUID}`,
    `https://token.example.com/${UUID}`,
    `//token.example.com/${UUID}`,
    'f/ops/token/refresh_tokens_v2',
    '/reset/',
  ])('MCP-18 leaves %j readable', (value) => {
    expect(isSecretLookingValue(value)).toBe(false);
  });
});

describe('a secret behind percent codes', () => {
  it.each([
    'https://app.example.com/?q=password%3Dmade-up-14',
    'https://app.example.com/?q=password%253Dmade-up-14',
    'https://app.example.com/?q=password%25253Dmade-up-14',
    'https://app.example.com/?q=%0Akey%3Dmade-up-14',
    `https://app.example.com/?q=%0Aghp_${'aB3'.repeat(12)}`,
    `https://app.example.com/?q=%E2%80%9Cghp_${'aB3'.repeat(12)}`,
    'https://svc:made%0Aup-14@db.example.com',
    'https://app.example.com/?next=https%3A%2F%2Fsvc%3Amade-up-14%40db.example.com',
    `https://app.example.com/?next=%2Freset%2F${HEX}`,
    'https://app.example.com/password%3dmade-up-14',
    'https://app.example.com/?bad=%zz&q=password%3Dmade-up-14',
  ])('MCP-18 treats %j as secret-looking', (value) => {
    expect(isSecretLookingValue(value)).toBe(true);
  });

  it('MCP-23 keeps the safe part of an address whose encoded secret is in its query', () => {
    expect(safeAddress('https://app.example.com/find?q=password%3Dmade-up-14')).toBe(
      'https://app.example.com/find',
    );
  });

  it.each([
    'https://app.example.com/a%20b?next=%2Fhome',
    'https://app.example.com/?next=https%3A%2F%2Fapp.example.com%2Fhome',
    '100%25 of it',
    'https://app.example.com/%zz',
    '%25252525252525',
  ])('MCP-18 leaves %j readable', (value) => {
    expect(isSecretLookingValue(value)).toBe(false);
  });
});

describe('a login after any text and two slashes', () => {
  it.each(['x//svc:made-up-15@app.example.com', 'https//svc:made-up-15@app.example.com/x'])(
    'MCP-18 MCP-23 withholds %j',
    (value) => {
      expect(isSecretLookingValue(value)).toBe(true);
      expect(safeAddress(value)).toBeUndefined();
    },
  );
});

describe('the time these checks take', () => {
  it('MCP-18 scans a long adversarial value in linear time', () => {
    const values = [
      '/reset/'.repeat(1170),
      `/${'a'.repeat(8000)}`,
      '/a'.repeat(4096),
      `/reset/${'a1'.repeat(4000)}`,
      `/reset/${'aaaaaaa-'.repeat(1000)}`,
      '/reset/aaaaaaa1'.repeat(546),
      '%25'.repeat(2730),
      `%${'25'.repeat(4000)}`,
      '%2F%2F%61%3A'.repeat(680),
      '%0A%2F%2Fa%3A'.repeat(630),
      '/reset//'.repeat(1024),
      'x//a:b'.repeat(1365),
    ];
    const started = performance.now();
    for (const value of values) {
      isSecretLookingValue(value);
    }
    expect(performance.now() - started).toBeLessThan(500);
  });
});
