import { describe, expect, it, vi } from 'vitest';

import { fileRegistrations } from '../auth/relay-registration.ts';
import { PEER, RELAY_HOST, RELAY_ID, relayHarness } from '../test-support/relay-fixtures.ts';

import type { Caller } from './handlers.ts';

const AI = '11111111-1111-4111-8111-111111111111';
const RECORD = {
  nodeId: PEER.nodeId,
  sessionId: `${AI}/session_native123`,
  expiresAt: Date.parse('2026-10-14T13:00:00Z'),
  collections: [],
  items: [],
  mcpScopes: [],
};
const document = (records: unknown[]) => JSON.stringify({ version: 1, registrations: records });
const cases = [
  { name: 'registered scoped', text: document([RECORD]), valid: true },
  {
    name: 'registered full',
    text: document([
      {
        nodeId: RECORD.nodeId,
        sessionId: RECORD.sessionId,
        expiresAt: RECORD.expiresAt,
        access: 'full',
      },
    ]),
    valid: true,
  },
  { name: 'unregistered', text: document([]), valid: false },
  { name: 'malformed', text: '{', valid: false },
  { name: 'expired', text: document([{ ...RECORD, expiresAt: 1 }]), valid: false },
  { name: 'wrong node', text: document([{ ...RECORD, nodeId: 'n-other' }]), valid: false },
  { name: 'absent', text: undefined, valid: false },
  { name: 'unreadable', text: 'unreadable', valid: false },
];

describe('log-only audit identity', () => {
  it.each(cases)(
    'RELAY-19 rc.41 response bytes are unchanged for $name',
    async ({ text, valid }) => {
      const registrations = fileRegistrations(
        'log-only',
        text === undefined ? undefined : '/anchor',
        () => {
          if (text === 'unreadable') throw new Error('private file contents must never be logged');
          return text ?? '';
        },
      );
      const issue = vi.fn((_caller: Caller) => ({
        clientId: 'fixture',
        tokenId: 'prefix',
        token: { fixture: true },
      }));
      const candidate = relayHarness({ registrations, issueMcpToken: issue });
      // rc.41 log-only always passed node+ip only to the route/issuer.
      const baseline = relayHarness({
        registrations: { mode: 'log-only', find: () => ({ problem: 'unregistered' }) },
        issueMcpToken: () => ({ clientId: 'fixture', tokenId: 'prefix', token: { fixture: true } }),
      });
      const routes = [
        '/status',
        `/object/password/${RELAY_ID.note}`,
        `/object/item/${RELAY_ID.database}`,
        '/list/object/items?search=Reporting',
        `/metadata/object/item/${RELAY_ID.database}`,
        '/mcp/token',
      ];
      for (const route of routes) {
        const options = {
          method: route === '/mcp/token' ? 'POST' : 'GET',
          headers: {
            host: RELAY_HOST,
            'x-node-id': 'forged-node',
            'x-session-id': 'forged-session',
            'x-ai-session': 'forged-ai',
          },
        };
        const url =
          route +
          (route.includes('?') ? '&' : '?') +
          'sessionId=forged-session&aiSession=forged-ai';
        const expected = await baseline.app.request(url, options);
        const actual = await candidate.app.request(url, options);
        expect(actual.status).toBe(expected.status);
        expect(await actual.text()).toBe(await expected.text());
      }
      expect(issue).toHaveBeenCalledOnce();
      expect(issue.mock.calls[0]?.[0]).not.toHaveProperty('registration');
      expect(issue.mock.calls[0]?.[0]).not.toHaveProperty('auditRegistration');
      const reads = candidate.audit.events.filter(
        (event) => event.action !== 'relay.registration_would_deny',
      );
      expect(reads.length).toBe(routes.length);
      for (const event of reads) {
        expect(
          ['nodeId', 'sessionId', 'aiSession'].map((key) => event.details?.[key]),
        ).toStrictEqual(
          valid ? [RECORD.nodeId, RECORD.sessionId, AI] : [undefined, undefined, undefined],
        );
      }
      expect(
        candidate.audit.events.some((event) => event.action === 'relay.registration_would_deny'),
      ).toBe(!valid);
      expect(candidate.logged()).not.toContain('private file contents');
    },
  );
});
