/**
 * Relay admission (RELAY-2, RELAY-3, RELAY-9, RELAY-19, RELAY-23): every
 * request is admitted before any route runs. No browser origin, the listen
 * address as its `Host`, a tailnet peer the local Tailscale daemon names, a
 * tag the operator listed, the node's rate limit, its caller token when
 * caller tokens are on, and its registration. Checks run cheapest first and
 * stop at the first failure; whatever fails is refused before the vault is
 * touched.
 */
import { createRateLimiter, type RateLimiter } from '../net/rate-limit.ts';

import { type CallerTokenDependencies, createCallerTokenGate } from './caller-token.ts';
import { failure, type RelayReply } from './responses.ts';
import { admissionProblem, type WhoIs, type TailnetPeer } from './whois.ts';

import type { Caller } from './handlers.ts';
import type { RelayRegistrations } from '../auth/relay-registration.ts';
import type { RelayListen } from '../config/relay.ts';
import type { Context } from 'hono';

export interface AdmissionDependencies extends CallerTokenDependencies {
  readonly registrations: RelayRegistrations;
  readonly listen: RelayListen;
  readonly tags: readonly string[];
  readonly whoIs: WhoIs;
  /**
  The socket's remote address; never a header (RELAY-3).
  */
  readonly peerAddress: (context: Context) => string | undefined;
}

/**
RELAY-9: requests per minute one node may make.
*/
export const RATE_LIMIT_PER_MINUTE = 300;
const MINUTE_MS = 60_000;
const IPV4_MAPPED = /^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i;
const HTTP_DEFAULT_PORT = 80;

export interface Refusal {
  readonly reason: string;
  readonly ip?: string | undefined;
  readonly node?: string;
  readonly reply?: RelayReply;
  readonly retryAfterSeconds?: number;
}

export interface Admitted {
  readonly caller: Caller;
  /**
  The daemon's StableID for the caller's node, for `/caller-token` (RELAY-22).
  */
  readonly nodeId: string | undefined;
}

interface Identified {
  readonly peer: TailnetPeer;
  readonly address: string;
}

/**
The `Host` values that name the listener: the address and port, or the bare address on port 80.
*/
function expectedHosts(listen: RelayListen): ReadonlySet<string> {
  const host = listen.host.includes(':') ? `[${listen.host.toLowerCase()}]` : listen.host;
  const hosts = new Set([`${host}:${String(listen.port)}`]);
  if (listen.port === HTTP_DEFAULT_PORT) {
    hosts.add(host);
  }
  return hosts;
}

function registeredCaller(
  dependencies: AdmissionDependencies,
  peer: TailnetPeer,
  address: string,
): Caller | Refusal {
  const caller = { node: peer.node, ip: address };
  const registered = dependencies.registrations.find(peer.nodeId, dependencies.now());
  if ('registration' in registered) {
    return dependencies.registrations.mode === 'enforce'
      ? { ...caller, registration: registered.registration }
      : caller;
  }
  if (dependencies.registrations.mode === 'enforce') {
    return { reason: registered.problem, ip: address, node: peer.node };
  }
  dependencies.audit.record({
    category: 'relay',
    action: 'relay.registration_would_deny',
    outcome: 'denied',
    ip: address,
    details: { reason: registered.problem, node: peer.node },
  });
  dependencies.logger.warn(
    { reason: registered.problem, node: peer.node },
    'relay registration alert',
  );
  return caller;
}

/**
RELAY-2, RELAY-3: the tailnet node behind the request, or why it is refused.
*/
async function identify(
  dependencies: AdmissionDependencies,
  hosts: ReadonlySet<string>,
  context: Context,
): Promise<Identified | Refusal> {
  const address = dependencies.peerAddress(context)?.replace(IPV4_MAPPED, '');
  if (context.req.header('origin') !== undefined) {
    return { reason: 'origin', ip: address };
  }
  if (!hosts.has((context.req.header('host') ?? '').toLowerCase())) {
    return { reason: 'host', ip: address };
  }
  if (address === undefined) {
    return { reason: 'no_address' };
  }
  const peer = await dependencies.whoIs(address);
  if (peer === undefined) {
    return { reason: 'not_a_peer', ip: address };
  }
  const problem = admissionProblem(peer, dependencies.tags, address);
  return problem === undefined
    ? { peer, address }
    : { reason: problem, ip: address, node: peer.node };
}

export type Admit = (context: Context) => Promise<Admitted | Refusal>;

/**
One admission function per relay app: its own rate limiter and caller-token gate.
*/
export function createAdmission(dependencies: AdmissionDependencies): Admit {
  const hosts = expectedHosts(dependencies.listen);
  const limiter: RateLimiter = createRateLimiter({
    limit: RATE_LIMIT_PER_MINUTE,
    windowMs: MINUTE_MS,
    now: dependencies.now,
  });
  const gate = createCallerTokenGate(dependencies);
  return async (context) => {
    const identified = await identify(dependencies, hosts, context);
    if ('reason' in identified) {
      return identified;
    }
    const { peer, address } = identified;
    const decision = limiter.take(peer.nodeId ?? peer.node);
    if (!decision.allowed) {
      return {
        reason: 'rate_limited',
        ip: address,
        node: peer.node,
        reply: failure(429, 'Too many requests.'),
        retryAfterSeconds: decision.retryAfterSeconds,
      };
    }
    // RELAY-23: after the rate limit, before the registration check.
    const tokenProblem = gate.problem(context, peer, address);
    if (tokenProblem !== undefined) {
      return { reason: tokenProblem, ip: address, node: peer.node };
    }
    const caller = registeredCaller(dependencies, peer, address);
    return 'reason' in caller ? caller : { caller, nodeId: peer.nodeId };
  };
}
