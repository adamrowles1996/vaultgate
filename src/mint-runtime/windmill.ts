import type { MintHttp } from './http.ts';
import type { CreateOutcome, WindmillMintSink } from '../mint/types.ts';

function variables(sink: WindmillMintSink): string {
  return `/w/${sink.workspace}/variables`;
}

async function read(http: MintHttp, target: string, path: string): Promise<unknown> {
  try {
    const reply = await http(target, { method: 'GET', path });
    return reply.status === 200 ? (JSON.parse(reply.body) as unknown) : undefined;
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
      const value = secret.toString('utf8');
      // Windmill interprets these prefixes as references or encrypted drafts.
      if (value.startsWith('$external:') || value.startsWith('$encrypted:'))
        return { state: 'refused' };
      const base = variables(sink);
      const exists = await read(http, sink.target, `${base}/exists/${sink.path}`);
      if (exists !== false) return { state: 'refused' };
      try {
        const written = await http(sink.target, {
          method: 'POST',
          path: `${base}/create`,
          body: { path: sink.path, value, is_secret: true, description: '' },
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
