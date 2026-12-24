import { randomUUID } from 'node:crypto';

import { httpOutputSchema, type HttpOperation } from '../actions/connectors/http/operation.ts';
import { httpDestinationSchema } from '../actions/connectors/http/schemas.ts';

import type { TargetPin } from '../actions/engine-resolve.ts';
import type { ActionsEngine, CallOutcome } from '../actions/engine.ts';

export interface MintHttpReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type MintHttp = (target: string, operation: HttpOperation) => Promise<MintHttpReply>;

type RegisteredTargetPin = TargetPin & { readonly baseUrl: string };
type RegisteredMintHttp = MintHttp & {
  readonly targetPin: (name: string) => RegisteredTargetPin;
};

const HTTP_SCOPES = ['actions:http'] as const;

function registeredTargets(
  engine: ActionsEngine,
  clientId: string,
  names: readonly string[],
): ReadonlyMap<string, RegisteredTargetPin> {
  const available = engine.listTargets({ clientId, scopes: HTTP_SCOPES });
  const eligible = new Set(
    available
      .filter(
        ({ connector, operations }) =>
          connector === 'http' && operations.includes('read') && operations.includes('write'),
      )
      .map(({ name }) => name),
  );
  const targets = new Map<string, RegisteredTargetPin>();
  for (const name of names) {
    const row = engine.targets.repo.findByName(name);
    if (row === undefined || !eligible.has(name)) {
      throw new Error('Mint HTTP target is unavailable or lacks an active write grant.');
    }
    const destination = httpDestinationSchema.safeParse(row.destination);
    if (!destination.success || new URL(destination.data.base_url).protocol !== 'https:') {
      throw new Error('Mint HTTP target requires a valid HTTPS destination.');
    }
    targets.set(
      name,
      Object.freeze({ id: row.id, revision: row.revision, baseUrl: destination.data.base_url }),
    );
  }
  return targets;
}

/**
Uses the configured client's live target grants and the existing pinned HTTP connector.
*/
export function createMintHttp(
  engine: ActionsEngine,
  clientId: string,
  targets: readonly string[],
): RegisteredMintHttp {
  const pins = registeredTargets(engine, clientId, targets);
  const targetPin = (name: string): RegisteredTargetPin => {
    const pin = pins.get(name);
    if (pin === undefined) throw new Error('Mint transport unavailable.');
    return pin;
  };
  const request: MintHttp = async (target, operation) => {
    const { id, revision } = targetPin(target);
    let outcome: CallOutcome;
    try {
      outcome = await engine.call(
        {
          clientId,
          clientName: 'registered mint adapter',
          tokenPrefix: 'relay-mint',
          scopes: HTTP_SCOPES,
          requestId: randomUUID(),
          ip: 'relay',
        },
        {
          tool: 'http_request',
          target,
          targetPin: { id, revision },
          sensitive: true,
          arguments: { target, ...operation },
        },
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
  return Object.assign(request, { targetPin });
}
