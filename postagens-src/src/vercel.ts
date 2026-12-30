import { del, get, put } from '@vercel/blob';
import { createHosted } from './hosted.ts';
import { RemoteState, upstash } from './remote.ts';
import { open, readKey, seal } from './secure.ts';
import type { Files } from './files.ts';

/** Fotos em área privada e, além disso, cifradas. */
class BlobFiles implements Files {
  #key: Buffer;
  constructor(key: Buffer) { this.#key = key; }
  async put(name: string, data: Buffer) {
    await put(`postagens/${name}`, seal(this.#key, name, data), { access: 'private', addRandomSuffix: false, contentType: 'application/octet-stream' });
  }
  async get(name: string) {
    const r = await get(`postagens/${name}`, { access: 'private' });
    if (!r?.stream) return null;
    return open(this.#key, name, Buffer.from(await new Response(r.stream).arrayBuffer()));
  }
  async del(name: string) { await del(`postagens/${name}`); }
}

let handler: ((r: Request) => Promise<Response>) | null = null;
function setup() {
  const need = (...names: string[]) => {
    for (const n of names) if (process.env[n]) return process.env[n];
    throw new Error(`Falta configurar ${names[0]}.`);
  };
  const key = readKey(need('POSTS_KEY'));
  return createHosted({
    state: new RemoteState(upstash(need('KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL'), need('KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN')), key),
    files: new BlobFiles(key),
    site: 'https://bella-maria.vercel.app',
    passwordHash: need('POSTS_PASSWORD_HASH'), totpSecret: need('POSTS_TOTP_SECRET'),
    clockKeys: [need('QSTASH_CURRENT_SIGNING_KEY'), process.env.QSTASH_NEXT_SIGNING_KEY ?? ''],
    now: Date.now,
  });
}

async function handle(request: Request): Promise<Response> {
  try { handler ??= setup(); } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    return Response.json({ error: 'O sistema ainda não foi configurado.' }, { status: 503 });
  }
  return handler(request);
}
export { handle as GET, handle as POST, handle as PUT, handle as DELETE };
