import { isUtf8 } from 'node:buffer';
import {
  createDecipheriv,
  createHmac,
  generateKeyPairSync,
  privateDecrypt,
  randomBytes,
} from 'node:crypto';

import { MAX_SECRET_BYTES, mintAssociatedData } from './protocol.ts';

import type { MintPublicKey, SealedRequest } from './protocol.ts';
import type { KeyObject } from 'node:crypto';

const ENVELOPE_MODULUS_BITS = 3072;
const AES_KEY_BYTES = 32;
const AUTH_TAG_BYTES = 16;
const NONCE_BYTES = 12;
const NUL = 0;

interface EnvelopeKey {
  describe(caller: string): MintPublicKey;
  open(caller: string, request: SealedRequest): Buffer | undefined;
}

function decodeCanonical(value: string, maximumBytes: number): Buffer {
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length > maximumBytes || decoded.toString('base64url') !== value) {
    throw new Error('Invalid seal encoding.');
  }
  return decoded;
}

function decryptContent(input: SealedRequest, key: Buffer): Buffer {
  const nonce = decodeCanonical(input.sealed.iv, NONCE_BYTES);
  const tag = decodeCanonical(input.sealed.tag, AUTH_TAG_BYTES);
  const body = decodeCanonical(input.sealed.ciphertext, MAX_SECRET_BYTES);
  const cipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: AUTH_TAG_BYTES });
  cipher.setAAD(mintAssociatedData(input));
  cipher.setAuthTag(tag);
  const value = cipher.update(body);
  try {
    cipher.final();
    if (value.length === 0 || value.includes(NUL) || !isUtf8(value)) {
      throw new Error('Invalid secret encoding.');
    }
    return value;
  } catch (error) {
    value.fill(NUL);
    throw error;
  }
}

function decryptSeal(privateKey: KeyObject, input: SealedRequest): Buffer | undefined {
  try {
    const wrapped = decodeCanonical(input.sealed.wrappedKey, ENVELOPE_MODULUS_BITS / 8);
    // privateDecrypt defaults to OAEP. Set the hash explicitly so MGF1 also uses SHA-256.
    const key = privateDecrypt({ key: privateKey, oaepHash: 'sha256' }, wrapped);
    try {
      return key.length === AES_KEY_BYTES ? decryptContent(input, key) : undefined;
    } finally {
      key.fill(NUL);
    }
  } catch {
    // Every rejected envelope has the same response. Never pass errors from crypto upstream.
    return undefined;
  }
}

/**
One ephemeral key pair for the listener. The key id binds a seal to its authenticated caller.
*/
export function createEnvelopeKey(): EnvelopeKey {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: ENVELOPE_MODULUS_BITS,
    publicKeyEncoding: { format: 'pem', type: 'spki' },
  });
  const bindingKey = randomBytes(AES_KEY_BYTES);
  const idFor = (caller: string): string =>
    createHmac('sha256', bindingKey).update(caller, 'utf8').digest('base64url');
  return {
    describe: (caller) => ({ kid: idFor(caller), publicKeyPem: publicKey }),
    open: (caller, request) =>
      request.sealed.kid === idFor(caller) ? decryptSeal(privateKey, request) : undefined,
  };
}
