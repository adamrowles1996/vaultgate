import type { MintHttp } from './http.ts';
import type { CreateOutcome, WindmillMintSink } from '../mint/types.ts';

const CIPHER_BLOCK_BYTES = 16;
const REVIEWED_VERSIONS = new Set(['CE v1.855.1', 'EE v1.855.1', 'CE v1.915.0', 'CE v1.921.1']);

function variables(sink: WindmillMintSink): string {
  return `/w/${sink.workspace}/variables`;
}

async function get(http: MintHttp, target: string, path: string): Promise<string | undefined> {
  try {
    const reply = await http(target, { method: 'GET', path });
    return reply.status === 200 ? reply.body : undefined;
  } catch {
    return undefined;
  }
}

async function read(http: MintHttp, target: string, path: string): Promise<unknown> {
  const body = await get(http, target, path);
  if (body === undefined) return undefined;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

function isCiphertext(body: string, value: string, secret: Buffer): boolean {
  if (body === value) return false;
  const bytes = Buffer.from(body, 'base64');
  try {
    return (
      bytes.length > 0 &&
      bytes.length % CIPHER_BLOCK_BYTES === 0 &&
      bytes.toString('base64') === body &&
      !bytes.equals(secret)
    );
  } finally {
    bytes.fill(0);
  }
}

async function encrypt(
  http: MintHttp,
  sink: WindmillMintSink,
  secret: Buffer,
): Promise<string | undefined> {
  const value = secret.toString('utf8');
  try {
    const response = await http(sink.target, {
      method: 'POST',
      path: `${variables(sink)}/encrypt`,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value),
    });
    return response.status === 200 && isCiphertext(response.body, value, secret)
      ? response.body
      : undefined;
  } catch {
    return undefined;
  }
}

export function createWindmillMintAdapter(http: MintHttp): {
  create(sink: WindmillMintSink, secret: Buffer): Promise<CreateOutcome>;
  readBack(sink: WindmillMintSink, objectId: string): Promise<Buffer>;
} {
  return {
    async create(sink, secret) {
      const version = await get(http, sink.target, '/version');
      if (version === undefined || !REVIEWED_VERSIONS.has(version)) return { state: 'refused' };
      const base = variables(sink);
      const exists = await read(http, sink.target, `${base}/exists/${sink.path}`);
      if (exists !== false) return { state: 'refused' };
      const resourceExists = await read(
        http,
        sink.target,
        `/w/${sink.workspace}/resources/exists/${sink.path}`,
      );
      if (resourceExists !== false) return { state: 'refused' };
      const ciphertext = await encrypt(http, sink, secret);
      if (ciphertext === undefined) return { state: 'refused' };
      try {
        // Windmill inserts this ciphertext directly, skipping the external backend write.
        const written = await http(sink.target, {
          method: 'POST',
          path: `${base}/create?already_encrypted=true`,
          body: { path: sink.path, value: ciphertext, is_secret: true, description: '' },
        });
        if (written.status === 201) return { state: 'created', objectId: sink.path };
      } catch {
        // Upstream errors may include the value.
      }
      throw new Error('Mint Windmill write uncertain.');
    },
    async readBack(sink, objectId) {
      if (objectId !== sink.path) throw new Error('Mint Windmill identity mismatch.');
      const value = await read(http, sink.target, `${variables(sink)}/get_value/${sink.path}`);
      if (typeof value !== 'string') throw new Error('Mint Windmill read-back unavailable.');
      return Buffer.from(value, 'utf8');
    },
  };
}
