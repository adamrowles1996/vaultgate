import type { Caller } from './handlers.ts';
import type { Hono } from 'hono';

export interface RelayEnvironment {
  readonly Variables: { caller: Caller; mintCaller: string };
}

export type RelayApp = Hono<RelayEnvironment>;
