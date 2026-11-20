import { randomUUID } from 'node:crypto';

import { httpOutputSchema, type HttpOperation } from '../actions/connectors/http/operation.ts';

import type { ActionsEngine, CallOutcome } from '../actions/engine.ts';

export interface MintHttpReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type MintHttp = (target: string, operation: HttpOperation) => Promise<MintHttpReply>;

/**
Uses the configured client's live target grants and the existing pinned HTTP connector.
*/
export function createMintHttp(engine: ActionsEngine, clientId: string): MintHttp {
  return async (target, operation) => {
    let outcome: CallOutcome;
    try {
      outcome = await engine.call(
        {
          clientId,
          clientName: 'registered mint adapter',
          tokenPrefix: 'relay-mint',
          scopes: ['actions:http'],
          requestId: randomUUID(),
          ip: 'relay',
        },
        { tool: 'http_request', target, sensitive: true, arguments: { target, ...operation } },
      );
    } catch {
      throw new Error('Mint transport unavailable.');
    }
    if (outcome.kind !== 'ok') throw new Error('Mint transport unavailable.');
    const parsed = httpOutputSchema.safeParse(outcome.result);
    if (!parsed.success || parsed.data.truncated || parsed.data.body_encoding !== undefined) {
      throw new Error('Mint response unavailable.');
    }
    return { status: parsed.data.status, headers: parsed.data.headers, body: parsed.data.body };
  };
}
