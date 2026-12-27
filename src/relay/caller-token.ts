/**
 * Caller tokens (RELAY-30 to RELAY-32): an extra factor, bound to a node's
 * StableID, that lets the agent on a node keep the relay while another local
 * user on the same node (a test runner executing untrusted code) is kept
 * out. `POST /caller-token` hands the node's first asker its token once;
 * every other request is checked against it after the rate limit and before
 * the registration check. Mode `off` is the relay as it was: the header is
 * ignored, the store never read and the route unknown. A node the operator
 * lists (RELAY-33) must always present its token, in either other mode.
 */
import { failure, FORBIDDEN, type RelayReply, success } from './responses.ts';

import type { Caller } from './handlers.ts';
import type { TailnetPeer } from './whois.ts';
import type { AuditSink } from '../audit/event.ts';
import type { MintProblem, RelayCallerTokens } from '../auth/relay-caller-tokens.ts';
import type { Logger } from '../logger.ts';
import type { Context } from 'hono';

export const CALLER_TOKEN_HEADER = 'x-vaultgate-caller-token';
export const CALLER_TOKEN_ROUTE = '/caller-token';

/**
How many unbound StableIDs are remembered so each is audited once, not on every request.
*/
const MAX_NOTED_UNBOUND = 10_000;

export const ALREADY_ISSUED = failure(409, 'Caller token already issued.');
export const STORE_UNAVAILABLE = failure(503, 'Caller token store is unavailable.');

export interface CallerTokenDependencies {
  readonly callerTokens: RelayCallerTokens;
  readonly audit: AuditSink;
  readonly logger: Logger;
  readonly now: () => number;
}

export interface CallerTokenGate {
  /**
  RELAY-31: the refusal reason, or `undefined` to admit the request.
  */
  readonly problem: (context: Context, peer: TailnetPeer, address: string) => string | undefined;
}

function isMintRequest(context: Context): boolean {
  return context.req.method === 'POST' && context.req.path === CALLER_TOKEN_ROUTE;
}

export function createCallerTokenGate(dependencies: CallerTokenDependencies): CallerTokenGate {
  const { callerTokens, audit, logger } = dependencies;
  const notedUnbound = new Set<string>();

  function noteUnbound(peer: TailnetPeer, address: string): void {
    logger.debug({ node: peer.node }, 'relay caller token unbound');
    const key = peer.nodeId ?? peer.node;
    if (notedUnbound.has(key)) {
      return;
    }
    if (notedUnbound.size >= MAX_NOTED_UNBOUND) {
      notedUnbound.clear();
    }
    notedUnbound.add(key);
    audit.record({
      category: 'relay',
      action: 'relay.caller_token_unbound',
      outcome: 'ok',
      ip: address,
      details: { node: peer.node },
    });
  }

  return {
    problem(context, peer, address) {
      if (callerTokens.mode === 'off') {
        return;
      }
      const isRequired = peer.nodeId !== undefined && callerTokens.required.has(peer.nodeId);
      if (isMintRequest(context)) {
        // RELAY-33: a listed node's token is replaced by the operator, never over the network.
        return isRequired ? 'caller_token_mint_closed' : undefined;
      }
      const presented = context.req.header(CALLER_TOKEN_HEADER);
      const verdict = callerTokens.check(peer.nodeId, presented, dependencies.now());
      if (verdict === 'match') {
        return;
      }
      if (isRequired) {
        return verdict === 'unbound' ? 'caller_token_required' : verdict;
      }
      // RELAY-32: a future `require` mode would refuse every unbound node here; today none does.
      if (verdict === 'unbound') {
        noteUnbound(peer, address);
        return;
      }
      if (callerTokens.mode === 'enforce') {
        return verdict;
      }
      audit.record({
        category: 'relay',
        action: 'relay.caller_token_would_deny',
        outcome: 'denied',
        ip: address,
        details: { reason: verdict, node: peer.node },
      });
      logger.warn({ reason: verdict, node: peer.node }, 'relay caller token alert');
      return;
    },
  };
}

const PROBLEM_REPLY: Readonly<Record<MintProblem, RelayReply>> = {
  already_minted: ALREADY_ISSUED,
  store_busy: STORE_UNAVAILABLE,
  store_full: STORE_UNAVAILABLE,
  store_unavailable: STORE_UNAVAILABLE,
};

/**
RELAY-30: mint the node's token once; the answer carries it, the audit event only its hash prefix.
*/
export function handleCallerTokenMint(
  dependencies: CallerTokenDependencies,
  caller: Caller,
  nodeId: string | undefined,
): RelayReply {
  const record = (outcome: 'ok' | 'failure', reason?: string, tokenPrefix?: string): void => {
    dependencies.audit.record({
      category: 'relay',
      action: 'relay.caller_token',
      outcome,
      tokenPrefix,
      ip: caller.ip,
      details: {
        node: caller.node,
        ...(nodeId !== undefined && { nodeId }),
        ...(reason !== undefined && { reason }),
      },
    });
  };
  if (nodeId === undefined) {
    record('failure', 'no_node_id');
    return FORBIDDEN;
  }
  const minted = dependencies.callerTokens.mint(nodeId, caller.node, dependencies.now());
  if ('problem' in minted) {
    record('failure', minted.problem);
    return PROBLEM_REPLY[minted.problem];
  }
  record('ok', undefined, minted.tokenId);
  return success({ object: 'caller_token', token: minted.token, nodeId });
}
