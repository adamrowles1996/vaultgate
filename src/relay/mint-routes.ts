/**
The relay admission checks run before these optional write routes.
*/
import { bodyLimit } from 'hono/body-limit';

import { MAX_MINT_BODY_BYTES } from '../mint/protocol.ts';

import type { Caller } from './handlers.ts';
import type { RelayApp, RelayEnvironment, RelayMint } from './types.ts';
import type { AuditSink, AuditOutcome } from '../audit/event.ts';
import type { Logger } from '../logger.ts';
import type { MintEngine, MintReply, MintStatus } from '../mint/types.ts';
import type { Context } from 'hono';

function mintOutcome(reply: MintReply<MintStatus>): AuditOutcome {
  if (reply.status !== 200) return reply.status >= 500 ? 'failure' : 'denied';
  return reply.body.state === 'complete' ? 'ok' : 'failure';
}

interface Dependencies {
  readonly mint: MintEngine;
  readonly audit: AuditSink;
  readonly logger: Logger;
}

function recordMint(
  dependencies: Dependencies,
  caller: Caller,
  reply: MintReply<MintStatus>,
  action: string,
): void {
  const outcome = mintOutcome(reply);
  dependencies.audit.record({
    category: 'relay',
    action,
    outcome,
    ip: caller.ip,
    details: {
      node: caller.node,
      ...(caller.stableId !== undefined && { stableId: caller.stableId }),
      status: reply.status,
      ...(reply.status === 200 && {
        template: reply.body.template,
        request: reply.body.idempotencyKey,
        state: reply.body.state,
      }),
    },
  });
  if (outcome === 'failure') {
    dependencies.logger.error(
      { status: reply.status, reason: 'mint_requires_attention' },
      'mint requires operator reconciliation',
    );
  }
}

function addReadRoutes(app: RelayApp, dependencies: Dependencies): void {
  app.get('/mint/key', (context) => {
    const reply = dependencies.mint.key(context.var.mintCaller);
    context.header('cache-control', 'no-store');
    return context.json(reply.body, reply.status);
  });
  app.get('/mint/status/:template/:key', (context) => {
    const reply = dependencies.mint.status(
      context.var.mintCaller,
      context.req.param('template'),
      context.req.param('key'),
    );
    if (reply.status === 200 && reply.body.state === 'uncertain') {
      recordMint(dependencies, context.var.caller, reply, 'relay.mint_recovered');
    }
    context.header('cache-control', 'no-store');
    return context.json(reply.body, reply.status);
  });
}

function addWriteRoute(app: RelayApp, dependencies: Dependencies): void {
  app.post('/mint', async (context) => {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json({ code: 'invalid_request' }, 400);
    }
    const reply = await dependencies.mint.submit(context.var.mintCaller, body);
    recordMint(dependencies, context.var.caller, reply, 'relay.mint');
    context.header('cache-control', 'no-store');
    return context.json(reply.body, reply.status);
  });
}

export function addMintRoutes(
  app: RelayApp,
  mint: RelayMint,
  audit: AuditSink,
  logger: Logger,
): void {
  if (mint === undefined) return;
  if (mint === 'unavailable') {
    const refuse = (context: Context<RelayEnvironment>) => {
      context.header('cache-control', 'no-store');
      return context.json({ code: 'mint_unavailable' }, 503);
    };
    app.all('/mint', refuse);
    app.all('/mint/*', refuse);
    return;
  }
  app.use('/mint/*', async (context, next) => {
    if (context.var.caller.stableId === undefined) {
      return context.json({ code: 'forbidden' }, 403);
    }
    context.set('mintCaller', context.var.caller.stableId);
    await next();
    return;
  });
  app.use(
    '/mint',
    bodyLimit({
      maxSize: MAX_MINT_BODY_BYTES,
      onError: (context) => context.json({ code: 'invalid_request' }, 413),
    }),
  );
  const dependencies = { mint, audit, logger };
  addReadRoutes(app, dependencies);
  addWriteRoute(app, dependencies);
}
