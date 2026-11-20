import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';

import { z } from 'zod';

import { createMintEngine } from '../mint/engine.ts';
import { mintRegistrySchema, mintSinkSchema } from '../mint/templates.ts';

import { createAzureMintAdapter } from './azure.ts';
import { createMintHttp } from './http.ts';
import { createMintJournal } from './journal.ts';
import { announceMint } from './observability.ts';
import { createVaultMintAdapter } from './vault.ts';
import { createWindmillMintAdapter } from './windmill.ts';

import type { ActionsEngine } from '../actions/engine.ts';
import type { AuditSink } from '../audit/event.ts';
import type { Logger } from '../logger.ts';
import type {
  CreateOutcome,
  MintAdapter,
  MintEngine,
  MintSink,
  MintTemplate,
} from '../mint/types.ts';
import type { VaultClient } from '../vault/client.ts';
import type { DatabaseSync } from 'node:sqlite';

const registrySchema = z.strictObject({
  clientId: z.string().min(1).max(512).optional(),
  templates: mintRegistrySchema,
});
const MAX_REGISTRY_BYTES = 65_536;
type MintRegistry = z.infer<typeof registrySchema>;

function registryAt(path: string): MintRegistry {
  // A configured FIFO must reach the type check without waiting for a writer.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const isTrustedOwner = stat.uid === 0 || stat.uid === process.getuid?.();
    if (
      !isTrustedOwner ||
      !stat.isFile() ||
      stat.size > MAX_REGISTRY_BYTES ||
      (stat.mode & 0o022) !== 0
    ) {
      throw new Error('Unsafe mint registry.');
    }
    // The validated file can change after fstat. Keep the read bounded as well.
    const bytes = Buffer.alloc(MAX_REGISTRY_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > MAX_REGISTRY_BYTES) throw new Error('Unsafe mint registry.');
    const body: unknown = JSON.parse(bytes.toString('utf8', 0, length));
    return registrySchema.parse(body);
  } finally {
    closeSync(fd);
  }
}

export interface RegisteredMintOptions {
  readonly file: string | undefined;
  readonly enabled: boolean;
  readonly writeOrganizations: readonly string[];
  readonly vault: VaultClient;
  readonly actions: ActionsEngine | undefined;
  readonly database: DatabaseSync;
  readonly observability?: { readonly audit: AuditSink; readonly logger: Logger };
}

interface BoundMintAdapter {
  readonly sink: MintSink;
  create(secret: Buffer): Promise<CreateOutcome>;
  readBack(objectId: string): Promise<Buffer>;
}

function bindRegistry(
  options: RegisteredMintOptions,
  registry: MintRegistry,
): {
  readonly adapter: MintAdapter;
  readonly templates: readonly MintTemplate[];
} {
  const vault = createVaultMintAdapter(options.vault);
  const azure = createAzureMintAdapter();
  const { clientId } = registry;
  const targets = registry.templates.flatMap(({ sinks }) =>
    sinks.flatMap((sink) => (sink.kind === 'windmill' ? [sink.target] : [])),
  );
  const http =
    clientId !== undefined &&
    targets.length > 0 &&
    options.actions?.connectors.includes('http') === true
      ? createMintHttp(options.actions, clientId, targets)
      : undefined;
  const windmill =
    http === undefined ? undefined : { adapter: createWindmillMintAdapter(http), http };

  const bind = (sink: MintSink): BoundMintAdapter => {
    switch (sink.kind) {
      case 'vault': {
        return {
          sink,
          create: (secret) => vault.create(sink, secret),
          readBack: (id) => vault.readBack(sink, id),
        };
      }
      case 'azure': {
        return azure.requireAvailable();
      }
      case 'windmill': {
        if (windmill === undefined) {
          throw new Error('Mint registry requires a configured Windmill client and HTTP actions.');
        }
        return {
          sink: { ...sink, targetPin: windmill.http.targetPin(sink.target) },
          create: (secret) => windmill.adapter.create(sink, secret),
          readBack: (id) => windmill.adapter.readBack(sink, id),
        };
      }
    }
  };
  // Check every sink before enabling the relay. An unavailable later sink
  // must never leave an earlier one committed.
  const templates = registry.templates.map((template) => ({
    ...template,
    sinks: template.sinks.map((sink) => mintSinkSchema.parse(bind(sink).sink)),
  }));
  return {
    templates,
    adapter: {
      create: (sink, secret) => bind(sink).create(secret),
      readBack: (sink, id) => bind(sink).readBack(id),
    },
  };
}

/**
Disabled unless the operator explicitly installs a registry and enables writes.
*/
export function createRegisteredMint(options: RegisteredMintOptions): MintEngine | undefined {
  if (options.file === undefined) return;
  if (!options.enabled) throw new Error('Mint requires enabled writes.');
  let registry: MintRegistry;
  try {
    registry = registryAt(options.file);
  } catch {
    throw new Error('Mint registry unavailable or invalid.');
  }
  const { adapter, templates } = bindRegistry(options, registry);
  const mint = createMintEngine({
    templates,
    writeOrganizations: options.writeOrganizations,
    adapter,
    journal: createMintJournal(options.database),
  });
  if (options.observability !== undefined) {
    announceMint({ ...options.observability, engine: mint, templates, database: options.database });
  }
  return mint;
}
