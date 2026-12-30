import { randomBytes, randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { Scheduler } from './scheduler.ts';
import type { SimulatedPublisher } from './publisher.ts';
import type { Push } from './push.ts';
import type { Files } from './files.ts';
import { jpegSize } from './jpeg.ts';
import { checkPassword, checkTotp, sha256 } from './secure.ts';
import { isDay, isTime, localParts, toMs } from './time.ts';

export const BASE = '/postagens';
export type Request = { method: string; path: string; query: URLSearchParams; headers: Record<string, string | undefined>; ip: string; body: Buffer };
export type Reply = { status: number; headers: Record<string, string>; body: string | Buffer };
export type CoreOptions = {
  store: Store; scheduler: Scheduler; simulator: SimulatedPublisher; push: Push; files: Files;
  passwordHash: string; totpSecret: string | null; secure: boolean; now: () => number;
};

export class HttpError extends Error {
  status: number;
  constructor(status: number, text: string) { super(text); this.status = status; }
}

export const MAX_BODY = 4 * 1024 * 1024;
const MAX_PHOTOS = 2000;
const SESSION = 30 * 86_400_000;
const LOCK = 15 * 60_000;
const TRIES = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Só os serviços de aviso dos navegadores, para ninguém usar o sistema como ponte. */
const PUSH_HOSTS = /^(?:[\w-]+\.)*(?:push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

export const errorReply = (e: unknown): Reply => {
  const known = e instanceof HttpError;
  if (!known) console.error(e instanceof Error ? e.stack : 'Erro desconhecido');
  return json(known ? e.status : 500, { error: known ? e.message : 'Algo deu errado. Tente de novo.' });
};
const json = (status: number, data: unknown, headers = {}): Reply => ({
  status, body: JSON.stringify(data),
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers },
});

export function createCore(o: CoreOptions): (r: Request) => Promise<Reply> {
  const { store, scheduler } = o;
  const cookieName = o.secure ? '__Secure-bm_posts' : 'bm_posts';
  const cookie = (value: string, age: number) =>
    `${cookieName}=${value}; Path=${BASE}; HttpOnly; SameSite=Strict; Max-Age=${age}${o.secure ? '; Secure' : ''}`;

  const session = (r: Request) => {
    const token = new RegExp(`(?:^|;\\s*)${cookieName}=([\\w-]+)`).exec(r.headers.cookie ?? '')?.[1];
    return token ? sha256(token).toString('hex') : null;
  };
  const authed = (r: Request) => { const s = session(r); return !!s && store.hasSession(s, o.now()); };

  function sameOrigin(r: Request) {
    try { return new URL(r.headers.origin ?? '').host === r.headers.host; } catch { return false; }
  }

  async function login(r: Request, body: Record<string, unknown>): Promise<Reply> {
    const now = o.now();
    // O endereço de quem tenta entrar é guardado embaralhado.
    const who = sha256(`login:${r.ip}`).toString('hex').slice(0, 32);
    if (store.tries(who, now) >= TRIES) throw new HttpError(429, 'Muitas tentativas. Espere 15 minutos.');
    const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
    const passOk = checkPassword(password, o.passwordHash);
    let step: number | null = 0;
    if (o.totpSecret) step = checkTotp(o.totpSecret, String(body.code ?? '').replace(/\s/g, ''), now, Number(store.setting('totpStep') ?? 0));
    if (!passOk || step === null) {
      store.addTry(who, now + LOCK);
      // Não diz qual dos dois está errado, para não ajudar quem tenta adivinhar.
      return json(401, { error: o.totpSecret ? 'Senha ou código incorreto.' : 'Senha incorreta.' });
    }
    if (o.totpSecret) store.setSetting('totpStep', String(step));
    store.clearTries(who);
    const token = randomBytes(32).toString('base64url');
    store.addSession(sha256(token).toString('hex'), now + SESSION, now);
    await o.push.send({ title: 'Novo acesso às postagens', body: 'Se não foi você, abra Ajustes e saia de todos os aparelhos.' }).catch(() => 0);
    return json(200, { ok: true }, { 'set-cookie': cookie(token, SESSION / 1000) });
  }

  async function saveArt(base64: unknown): Promise<string> {
    const data = Buffer.from(typeof base64 === 'string' ? base64 : '', 'base64');
    const size = jpegSize(data);
    if (size?.width !== 1080 || size.height !== 1920) throw new HttpError(400, 'A imagem não pôde ser usada. Escolha outra foto.');
    const image = `${randomUUID()}.jpg`;
    await o.files.put(image, data);
    return image;
  }

  async function createPost(b: Record<string, unknown>) {
    const id = b.id;
    if (typeof id !== 'string' || !UUID.test(id)) throw new HttpError(400, 'Post inválido. Recarregue a página.');
    const kind = b.kind === 'now' ? 'now' as const : 'slot' as const;
    const now = o.now();
    let day: string, time: string;
    if (kind === 'now') ({ day, time } = localParts(now));
    else {
      if (!isDay(b.day) || !isTime(b.time)) throw new HttpError(400, 'Dia ou horário inválido.');
      ({ day, time } = b as { day: string; time: string });
    }
    if (!store.post(id)) {
      if (kind === 'slot' && toMs(day, time) <= now) throw new HttpError(400, 'Esse horário já passou. Escolha outro ou publique agora.');
      const image = await saveArt(b.image);
      try {
        store.addPost({ id, day, time, kind, image, createdAt: now });
      } catch (e) {
        await o.files.del(image);
        // Toque duplo: o mesmo post chegou duas vezes, então vale o primeiro.
        if (!store.post(id)) {
          if (String(e).includes('UNIQUE')) throw new HttpError(409, 'Já existe um post nesse horário.');
          throw e;
        }
      }
    }
    if (kind === 'now' && store.post(id)!.igStatus === 'scheduled') await scheduler.publishNow(id);
    return { post: store.post(id) };
  }

  async function route(r: Request, path: string, body: Record<string, unknown>): Promise<unknown> {
    const m = /^\/posts\/([0-9a-f-]{36})(?:\/(publish|sent|swap))?$/.exec(path);
    if (m) {
      const post = store.post(m[1]);
      if (!post) throw new HttpError(404, 'Esse post não existe mais.');
      const action = `${r.method} ${m[2] ?? ''}`;
      if (action === 'DELETE ') {
        if (!scheduler.discard(post.id)) throw new HttpError(409, 'O post está sendo publicado agora.');
        return { ok: true };
      }
      if (action === 'POST publish') await scheduler.publishNow(post.id);
      else if (action === 'POST swap') {
        if (!scheduler.swap(post.id)) throw new HttpError(409, 'Não há outra foto livre para esse dia. Adicione mais fotos.');
      } else if (action === 'POST sent') {
        if (body.channel !== 'whatsapp' && body.channel !== 'facebook') throw new HttpError(400, 'Rede inválida.');
        store.markSent(post.id, body.channel, body.sent === true);
      } else if (action !== 'GET ') throw new HttpError(404, 'Não encontrado.');
      return { post: store.post(post.id) };
    }
    const ph = /^\/photos\/([0-9a-f-]{36})$/.exec(path);
    if (ph && r.method === 'DELETE') {
      scheduler.removePhoto(ph[1]);
      scheduler.fill(o.now());
      return { ok: true };
    }
    switch (`${r.method} ${path}`) {
      case 'GET /photos': return { photos: store.photos(), perDay: store.slots().length };
      case 'POST /photos': {
        if (typeof body.source !== 'string' || !/^[0-9a-f]{64}$/.test(body.source)) throw new HttpError(400, 'Foto inválida. Recarregue a página.');
        const all = store.photos();
        if (all.some(p => p.source === body.source)) return { added: false };
        if (all.length >= MAX_PHOTOS) throw new HttpError(400, `A galeria está cheia (${MAX_PHOTOS} fotos). Exclua algumas.`);
        const image = await saveArt(body.image);
        const added = store.addPhoto({ id: randomUUID(), image, source: body.source, createdAt: o.now() });
        if (!added) await o.files.del(image);
        return { added };
      }
      case 'POST /fill': scheduler.fill(o.now()); return { ok: true };
      case 'GET /day': {
        const now = localParts(o.now());
        const day = r.query.get('day') ?? now.day;
        if (!isDay(day)) throw new HttpError(400, 'Dia inválido.');
        return { day, now, slots: store.slots(), posts: store.day(day), simulate: o.simulator.mode };
      }
      case 'POST /posts': return createPost(body);
      case 'GET /history': return { posts: store.history() };
      case 'GET /slots': return { slots: store.slots() };
      case 'PUT /slots': {
        const s = body.slots;
        if (!Array.isArray(s) || !s.length || s.length > 12 || !s.every(t => isTime(t) && Number(t.slice(3)) % 5 === 0))
          throw new HttpError(400, 'Use de 1 a 12 horários, de 5 em 5 minutos (por exemplo, 15:30).');
        scheduler.setSlots(s, o.now());
        return { slots: store.slots() };
      }
      case 'GET /push/key': return { key: o.push.publicKey };
      case 'POST /push/subscribe': {
        const s = body as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
        if (typeof s.endpoint !== 'string' || s.endpoint.length > 1000 || !allowedPush(s.endpoint) || typeof s.keys?.p256dh !== 'string' || typeof s.keys.auth !== 'string')
          throw new HttpError(400, 'Não foi possível ativar os avisos neste aparelho.');
        store.subscribe(s.endpoint, JSON.stringify({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } }));
        return { ok: true };
      }
      case 'POST /push/test': return { sent: await o.push.send({ title: 'Avisos ativados', body: 'É assim que a loja vai lembrar você.' }) };
      case 'POST /simulate': {
        const mode = body.mode;
        if (mode !== 'ok' && mode !== 'fail' && mode !== 'uncertain') throw new HttpError(400, 'Opção inválida.');
        o.simulator.mode = mode;
        store.setSetting('simulate', mode);
        return { mode };
      }
    }
    throw new HttpError(404, 'Não encontrado.');
  }

  return async r => {
    try {
      const image = /^\/media\/([0-9a-f-]{36}\.jpg)$/.exec(r.path)?.[1];
      if (image) {
        if (!authed(r)) throw new HttpError(401, 'Entre com a senha.');
        const data = await o.files.get(image);
        if (!data) throw new HttpError(404, 'Não encontrado.');
        return { status: 200, body: data, headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' } };
      }
      if (!r.path.startsWith('/api/')) throw new HttpError(404, 'Não encontrado.');
      const path = r.path.slice(4);
      const reading = r.method === 'GET';
      if (!reading && !sameOrigin(r)) throw new HttpError(403, 'Pedido recusado por segurança.');
      const body = reading || (r.method === 'DELETE' && !r.body.length) ? {} : parse(r);
      if (path === '/session' && reading) return json(200, { signedIn: authed(r), code: !!o.totpSecret });
      if (path === '/login' && r.method === 'POST') return await login(r, body);
      if (!authed(r)) throw new HttpError(401, 'Entre com a senha.');
      if (path === '/logout' && r.method === 'POST') {
        if (body.all === true) store.clearSessions(); else store.removeSession(session(r)!);
        return json(200, { ok: true }, { 'set-cookie': cookie('', 0) });
      }
      return json(200, await route(r, path, body));
    } catch (e) { return errorReply(e); }
  };
}

function allowedPush(endpoint: string) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && !u.username && PUSH_HOSTS.test(u.hostname);
  } catch { return false; }
}

function parse(r: Request): Record<string, unknown> {
  if (r.body.length > MAX_BODY) throw new HttpError(413, 'Imagem grande demais.');
  if (r.headers['content-type']?.startsWith('application/json')) {
    try {
      const v = JSON.parse(r.body.toString());
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch { /* cai no erro abaixo */ }
  }
  throw new HttpError(400, 'Pedido inválido.');
}
