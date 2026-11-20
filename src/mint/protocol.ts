import { z } from 'zod';

export const MAX_SECRET_BYTES = 4096;
export const MAX_MINT_BODY_BYTES = 8192;

const base64url = /^[\w-]+$/;
export const templateIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const idempotencyKeySchema = z.string().regex(/^[\w-]{16,128}$/);

const encoded = (length: number): z.ZodString => z.string().length(length).regex(base64url);

const sealedSchema = z.strictObject({
  kid: encoded(43),
  wrappedKey: encoded(512),
  iv: encoded(16),
  ciphertext: z.string().min(2).max(5462).regex(base64url),
  tag: encoded(22),
});

const address = { template: templateIdSchema, idempotencyKey: idempotencyKeySchema };

export const mintRequestSchema = z.discriminatedUnion('mode', [
  z.strictObject({ ...address, mode: z.literal('generate') }),
  z.strictObject({ ...address, mode: z.literal('sealed'), sealed: sealedSchema }),
]);

export type MintRequest = z.infer<typeof mintRequestSchema>;
export type SealedRequest = Extract<MintRequest, { mode: 'sealed' }>;

export interface MintPublicKey {
  readonly kid: string;
  readonly publicKeyPem: string;
}

export function mintAssociatedData(request: SealedRequest): Buffer {
  return Buffer.from(
    `vaultgate-mint-v1\n${request.template}\n${request.idempotencyKey}\n${request.sealed.kid}`,
    'utf8',
  );
}
