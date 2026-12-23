import type { RegistrationAuditIdentity } from '../auth/relay-audit-registration.ts';
import type { RelayRegistration } from '../auth/relay-registration.ts';
import type { MintEngine } from '../mint/types.ts';
import type { Hono } from 'hono';

export interface Caller {
  // Log-only metadata; never scope or token authority.
  readonly auditRegistration?: RegistrationAuditIdentity;
  /**
  RELAY-19: present only after a trusted registration has been checked.
  */
  readonly registration?: RelayRegistration;
  /**
  The node's MagicDNS name (RELAY-3).
  */
  readonly node: string;
  readonly stableId?: string | undefined;
  readonly ip: string;
}

export interface RelayEnvironment {
  readonly Variables: { caller: Caller; mintCaller: string };
}

export type RelayApp = Hono<RelayEnvironment>;

export type RelayMint = MintEngine | 'unavailable' | undefined;
