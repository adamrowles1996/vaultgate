import { createHash, createPublicKey } from 'node:crypto';

import { z } from 'zod';

import type { AuditSink } from '../audit/event.ts';
import type { Logger } from '../logger.ts';
import type { MintEngine, MintTemplate } from '../mint/types.ts';
import type { DatabaseSync } from 'node:sqlite';

interface MintStartup {
  readonly engine: Pick<MintEngine, 'key'>;
  readonly templates: readonly Pick<MintTemplate, 'callers'>[];
  readonly database: DatabaseSync;
  readonly audit: AuditSink;
  readonly logger: Logger;
}

const countSchema = z.object({ count: z.number().int().nonnegative() });

function announceKey({ engine, templates, logger }: MintStartup): void {
  const callers = new Set(templates.flatMap(({ callers: allowed }) => allowed));
  for (const caller of callers) {
    const reply = engine.key(caller);
    if (reply.status !== 200) continue;
    const spki = createPublicKey(reply.body.publicKeyPem).export({ format: 'der', type: 'spki' });
    const keyFingerprint = createHash('sha256').update(spki).digest('hex');
    logger.info({ keyFingerprint }, 'mint envelope public key ready');
    return;
  }
}

/**
Before accepting requests, publish the public key pin and report any prior interruption.
The operator reconciles the private journal out of band.
*/
export function announceMint(startup: MintStartup): void {
  announceKey(startup);
  const { database, audit, logger } = startup;
  const { count } = countSchema.parse(
    database
      .prepare(
        `SELECT count(*) AS count FROM mint_journal
        WHERE json_extract(record, '$.status.state') IN ('running', 'uncertain')`,
      )
      .get(),
  );
  if (count === 0) return;
  logger.error(
    { reason: 'mint_requires_attention', count },
    'mint requires operator reconciliation',
  );
  audit.record({
    category: 'relay',
    action: 'relay.mint_recovery_pending',
    outcome: 'failure',
    details: { count },
  });
}
