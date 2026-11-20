import { z } from 'zod';

import { templateIdSchema } from './protocol.ts';

import type { MintSink } from './types.ts';

const targetName = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9_-]*$/);
const windmillPath = z
  .string()
  .max(256)
  .regex(/^f\/(?:[\w-]{1,64}\/){1,8}[\w-]{1,64}$/);
const azureResource = z
  .string()
  .max(512)
  .regex(
    /^\/subscriptions\/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\/resourceGroups\/[\w.()-]{0,89}[\w()-]\/providers\/Microsoft\.Web\/(?:sites|staticSites)\/[A-Z0-9-]{1,60}$/i,
  );

const hiddenField = z.strictObject({
  hidden: z
    .string()
    .min(1)
    .max(64)
    .regex(/^\P{Cc}+$/u),
});
const vaultField = z.union([z.enum(['password', 'notes']), hiddenField]);

const sinkSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    id: templateIdSchema,
    kind: z.literal('vault'),
    organizationId: z.uuid(),
    collectionId: z.uuid(),
    name: z
      .string()
      .min(1)
      .max(128)
      .regex(/^\P{Cc}+$/u),
    field: vaultField,
  }),
  z.strictObject({
    id: templateIdSchema,
    kind: z.literal('windmill'),
    target: targetName,
    workspace: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[\w-]+$/),
    path: windmillPath,
  }),
  z.strictObject({
    id: templateIdSchema,
    kind: z.literal('azure'),
    target: targetName,
    resourcePath: azureResource,
    setting: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[\w.]+$/),
  }),
]);

const mintTemplateSchema = z.strictObject({
  id: templateIdSchema,
  callers: z
    .array(
      z
        .string()
        .min(1)
        .max(253)
        .regex(/^[A-Z0-9.-]+$/i),
    )
    .min(1)
    .max(32),
  sinks: z.array(sinkSchema).min(1).max(8),
});

function coordinates(sink: MintSink): string {
  switch (sink.kind) {
    case 'vault': {
      return JSON.stringify([
        sink.kind,
        sink.organizationId.toLowerCase(),
        sink.name.toLowerCase(),
      ]);
    }
    case 'windmill': {
      return JSON.stringify([sink.kind, sink.target, sink.workspace, sink.path]);
    }
    case 'azure': {
      return JSON.stringify([
        sink.kind,
        sink.resourcePath.toLowerCase(),
        sink.setting.toLowerCase(),
      ]);
    }
  }
}

function areDistinct(keys: readonly string[]): boolean {
  return new Set(keys).size === keys.length;
}

/**
One fixed object has one template. All coordinates come from this operator registry.
*/
export const mintRegistrySchema = z
  .array(mintTemplateSchema)
  .max(128)
  .refine((templates) => areDistinct(templates.map(({ id }) => id)), 'Duplicate mint template id')
  .refine(
    (templates) => templates.every(({ sinks }) => areDistinct(sinks.map(({ id }) => id))),
    'Duplicate sink id in mint template',
  )
  .refine(
    (templates) =>
      areDistinct(templates.flatMap(({ sinks }) => sinks.map((sink) => coordinates(sink)))),
    'Duplicate mint destination',
  );
