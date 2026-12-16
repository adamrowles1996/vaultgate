/**
 * The relay's HTTP surface (RELAY-2, RELAY-3, RELAY-5): its own Hono app on
 * its own listener, sharing nothing with the OAuth, MCP and console routes.
 * Every request is admitted before any route runs (`admission.ts`): no
 * browser origin, the listen address as its `Host`, a tailnet peer the local
 * Tailscale daemon names, a tag the operator listed, the node's rate limit,
 * its caller token and its registration. Whatever fails is refused before
 * the vault is touched, and audited.
 */
import { Hono, type Context } from 'hono';

import { type AdmissionDependencies, createAdmission } from './admission.ts';
import { CALLER_TOKEN_ROUTE, handleCallerTokenMint } from './caller-token.ts';
import {
  type Caller,
  handleItem,
  handleList,
  handleScalar,
  handleStatus,
  handleSync,
  type HandlerDependencies,
  METADATA,
} from './handlers.ts';
import { SCALAR_KINDS, type ScalarKind } from './item-body.ts';
import { handleMcpToken, type IssueMcpToken } from './mcp-token.ts';
import { failure, FORBIDDEN, type RelayReply, UNKNOWN_ROUTE } from './responses.ts';

export interface RelayAppDependencies extends HandlerDependencies, AdmissionDependencies {
  /**
  RELAY-14: present only when `VAULTGATE_RELAY_MCP_CLIENT` is set; otherwise `/mcp/token` is an unknown route.
  */
  readonly issueMcpToken?: IssueMcpToken | undefined;
}

interface RelayEnvironment {
  readonly Variables: { caller: Caller; nodeId: string | undefined };
}

export type RelayApp = Hono<RelayEnvironment>;

function send(context: Context, reply: RelayReply, retryAfterSeconds?: number): Response {
  if (retryAfterSeconds !== undefined) {
    context.header('retry-after', String(retryAfterSeconds));
  }
  return context.json(reply.body, reply.status);
}

function isScalarKind(kind: string): kind is ScalarKind {
  return (SCALAR_KINDS as readonly string[]).includes(kind);
}

/**
RELAY-22: `POST /caller-token` exists only when caller tokens are not `off`.
*/
function addCallerTokenRoute(app: RelayApp, dependencies: RelayAppDependencies): void {
  if (dependencies.callerTokens.mode !== 'off') {
    app.post(CALLER_TOKEN_ROUTE, (context) => {
      context.header('cache-control', 'no-store');
      return send(
        context,
        handleCallerTokenMint(dependencies, context.var.caller, context.var.nodeId),
      );
    });
  }
}

/**
RELAY-14: `POST /mcp/token` exists only when the composition layer passed an issuer.
*/
function addMcpTokenRoute(app: RelayApp, dependencies: RelayAppDependencies): void {
  const { issueMcpToken, audit } = dependencies;
  if (issueMcpToken !== undefined) {
    app.post('/mcp/token', (context) =>
      send(context, handleMcpToken({ audit, issueMcpToken }, context.var.caller)),
    );
  }
}

/**
RELAY-18: the item and list routes again under `/metadata`, answering metadata only.
*/
function addMetadataRoutes(app: RelayApp, dependencies: RelayAppDependencies): void {
  app.get('/metadata/list/object/items', async (context) =>
    send(
      context,
      await handleList(dependencies, context.var.caller, context.req.query('search'), METADATA),
    ),
  );
  app.get('/metadata/object/item/:id', async (context) =>
    send(
      context,
      await handleItem(dependencies, context.var.caller, context.req.param('id'), METADATA),
    ),
  );
}

export function createRelayApp(dependencies: RelayAppDependencies): RelayApp {
  const app = new Hono<RelayEnvironment>();
  const admit = createAdmission(dependencies);

  app.use(async (context, next) => {
    const admitted = await admit(context);
    if ('reason' in admitted) {
      dependencies.audit.record({
        category: 'relay',
        action: 'relay.denied',
        outcome: 'denied',
        ip: admitted.ip,
        details: {
          reason: admitted.reason,
          ...(admitted.node !== undefined && { node: admitted.node }),
        },
      });
      dependencies.logger.warn({ reason: admitted.reason, ip: admitted.ip }, 'relay refused');
      return send(context, admitted.reply ?? FORBIDDEN, admitted.retryAfterSeconds);
    }
    context.set('caller', admitted.caller);
    context.set('nodeId', admitted.nodeId);
    await next();
    return;
  });

  app.get('/status', async (context) =>
    send(context, await handleStatus(dependencies, context.var.caller)),
  );
  app.post('/sync', async (context) =>
    send(context, await handleSync(dependencies, context.var.caller)),
  );
  app.get('/list/object/items', async (context) =>
    send(context, await handleList(dependencies, context.var.caller, context.req.query('search'))),
  );
  app.get('/object/item/:id', async (context) =>
    send(context, await handleItem(dependencies, context.var.caller, context.req.param('id'))),
  );
  addMetadataRoutes(app, dependencies);
  app.get('/object/:kind/:id', async (context) => {
    const kind = context.req.param('kind');
    if (!isScalarKind(kind)) {
      return send(context, UNKNOWN_ROUTE);
    }
    const term = context.req.param('id');
    return send(context, await handleScalar(dependencies, context.var.caller, kind, term));
  });
  addMcpTokenRoute(app, dependencies);
  addCallerTokenRoute(app, dependencies);
  app.notFound((context) => send(context, UNKNOWN_ROUTE));
  app.onError((error, context) => {
    dependencies.logger.error({ err: error }, 'relay request failed');
    return send(context, failure(500, 'Relay error.'));
  });
  return app;
}
