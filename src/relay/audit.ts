/**
 * The one shape of the relay's audit events (RELAY-8): who asked, from where,
 * and what came of it; never a value.
 */
import type { AuditDetails, AuditOutcome, AuditSink } from '../audit/event.ts';
import type { RelayRegistration } from '../auth/relay-registration.ts';
import type { VaultError } from '../vault/client.ts';

export interface Caller {
  /**
  RELAY-19: present only after a trusted registration has been checked.
  */
  readonly registration?: RelayRegistration;
  /**
  The node's MagicDNS name (RELAY-3).
  */
  readonly node: string;
  readonly ip: string;
}

interface Recorded {
  readonly outcome: AuditOutcome;
  readonly itemId?: string;
  readonly field?: string;
  readonly details?: AuditDetails;
}

export function record(
  dependencies: { readonly audit: AuditSink },
  caller: Caller,
  action: string,
  event: Recorded,
): void {
  dependencies.audit.record({
    category: 'relay',
    action: `relay.${action}`,
    outcome: event.outcome,
    itemId: event.itemId,
    field: event.field,
    ip: caller.ip,
    details: {
      node: caller.node,
      ...(caller.registration !== undefined && {
        nodeId: caller.registration.nodeId,
        sessionId: caller.registration.sessionId,
      }),
      ...event.details,
    },
  });
}

export function failed(error: VaultError): AuditOutcome {
  return `error:${error.code}`;
}
