import { randomBytes, randomUUID } from 'node:crypto';
import { PER_SLOT, slotGroup, type Post, type Store } from './store.ts';
import { BUILT_IN, upcoming } from './seasons.ts';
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

  /** Recebe uma foto por vez, porque a hospedagem limita o tamanho de cada pedido. */
  async function createPost(b: Record<string, unknown>) {
    const { id, group } = b;
    if (typeof id !== 'string' || !UUID.test(id)) throw new HttpError(400, 'Post inválido. Recarregue a página.');
    const kind = b.kind === 'now' ? 'now' as const : 'slot' as const;
    const now = o.now();
    let day: string, time: string, grp: string;
    if (kind === 'now') {
      if (typeof group !== 'string' || !UUID.test(group)) throw new HttpError(400, 'Post inválido. Recarregue a página.');
      const first = store.group(group)[0];
      ({ day, time } = first ?? localParts(now));
      grp = group;
    } else {
      if (!isDay(b.day) || !isTime(b.time)) throw new HttpError(400, 'Dia ou horário inválido.');
      ({ day, time } = b as { day: string; time: string });
      grp = slotGroup(day, time);
    }
    // Toque duplo ou reenvio: a mesma foto não entra duas vezes.
    if (!store.post(id)) {
      if (kind === 'slot' && toMs(day, time) <= now) throw new HttpError(400, 'Esse horário já passou. Escolha outro ou publique agora.');
      const free = () => {
        const used = new Set(store.group(grp).map(p => p.pos));
        const pos = Array.from({ length: PER_SLOT }, (_, i) => i).find(i => !used.has(i));
        if (pos === undefined) throw new HttpError(409, `Esse horário já tem ${PER_SLOT} fotos.`);
        return pos;
      };
      free();
      const image = await saveArt(b.image);
      try {
        if (!store.post(id)) store.addPost({ id, grp, pos: free(), day, time, kind, image, createdAt: now });
        else await o.files.del(image);
      } catch (e) {
        await o.files.del(image);
        throw e;
      }
    }
    return { group: grp };
  }

  /** Posts como as telas precisam: com o nome da data e com o que já foi vendido. */
  function shown(posts: Post[]) {
    const sold = new Set(store.photos().filter(p => p.sold).map(p => p.id));
    const names = new Map(store.seasons().map(s => [s.id, s.name]));
    return posts.map(p => ({ ...p, sold: sold.has(p.photoId), season: names.get(p.season) ?? '' }));
  }
  function seasons() {
    const today = localParts(o.now()).day;
    return store.seasons().map(s => ({ ...s, ...upcoming(s, today), custom: !BUILT_IN.some(b => b.id === s.id) }));
  }
  function seasonOf(v: unknown): string {
    if (v === undefined || v === '') return '';
    if (!store.seasons().some(s => s.id === v)) throw new HttpError(400, 'Essa data não existe mais. Recarregue a página.');
    return v as string;
  }
  function saveSeason(b: Record<string, unknown>) {
    const lead = Number(b.lead ?? 15);
    if (!Number.isInteger(lead) || lead < 1 || lead > 120) throw new HttpError(400, 'Comece de 1 a 120 dias antes.');
    if (b.id !== undefined) {
      const old = store.seasons().find(s => s.id === b.id);
      if (!old) throw new HttpError(404, 'Essa data não existe mais.');
      store.saveSeason({ ...old, lead });
      scheduler.replan(o.now());
      return { id: old.id };
    }
    const name = typeof b.name === 'string' ? b.name.replace(/\s+/g, ' ').trim() : '';
    if (!name || name.length > 30) throw new HttpError(400, 'Dê um nome de até 30 letras para a data.');
    if (typeof b.date !== 'string' || !/^\d{2}-\d{2}$/.test(b.date) || !isDay(`2027-${b.date}`)) throw new HttpError(400, 'Escolha o dia e o mês.');
    const all = store.seasons();
    const same = all.find(s => s.name.toLowerCase() === name.toLowerCase());
    if (same) throw new HttpError(409, `"${same.name}" já está na lista.`);
    if (all.length >= 40) throw new HttpError(400, 'Há datas demais. Remova alguma.');
    const id = randomUUID();
    store.saveSeason({ id, name, date: b.date, lead });
    return { id };
  }

  async function route(r: Request, path: string, body: Record<string, unknown>): Promise<unknown> {
    const sw = /^\/posts\/([0-9a-f-]{36})\/swap$/.exec(path);
    if (sw && r.method === 'POST') {
      const post = store.post(sw[1]);
      if (!post) throw new HttpError(404, 'Essa foto não está mais no post.');
      if (!scheduler.swap(post.id)) throw new HttpError(409, 'Não há outra foto livre desse tema para esse dia.');
      return { posts: shown(store.group(post.grp)) };
    }
    const m = /^\/groups\/([\w-]{1,40})(?:\/(publish|sent))?$/.exec(path);
    if (m) {
      const posts = store.group(m[1]);
      if (!posts.length) throw new HttpError(404, 'Esse post não existe mais.');
      const action = `${r.method} ${m[2] ?? ''}`;
      if (action === 'DELETE ') {
        if (!scheduler.discard(m[1])) throw new HttpError(409, 'O post está sendo publicado agora.');
        return { ok: true };
      }
      if (action === 'POST publish') await scheduler.publishGroup(m[1]);
      else if (action === 'POST sent') {
        if (body.channel !== 'whatsapp' && body.channel !== 'facebook') throw new HttpError(400, 'Rede inválida.');
        store.markSent(m[1], body.channel, body.sent === true);
      } else if (action !== 'GET ') throw new HttpError(404, 'Não encontrado.');
      return { posts: shown(store.group(m[1])) };
    }
    switch (`${r.method} ${path}`) {
      case 'GET /photos': return { photos: store.photos(), perDay: store.slots().length * PER_SLOT, seasons: seasons() };
      case 'POST /photos': {
        if (typeof body.source !== 'string' || !/^[0-9a-f]{64}$/.test(body.source)) throw new HttpError(400, 'Foto inválida. Recarregue a página.');
        const all = store.photos();
        const season = seasonOf(body.season), theme = store.themeName(themeOf(body.theme));
        const same = all.find(p => p.source === body.source);
        // Enviar de novo uma foto vendida significa que o produto voltou.
        if (same?.sold) {
          store.setTheme(same.id, theme);
          store.setSeason(same.id, season);
          store.setSold(same.id, false);
          return { added: true };
        }
        if (same) return { added: false };
        if (all.length >= MAX_PHOTOS) throw new HttpError(400, `A galeria está cheia (${MAX_PHOTOS} fotos). Exclua algumas.`);
        const image = await saveArt(body.image);
        const added = store.addPhoto({ id: randomUUID(), image, source: body.source, createdAt: o.now(), theme, season });
        if (!added) await o.files.del(image);
        return { added };
      }
      case 'POST /photos/edit': {
        const ids = body.ids;
        if (!Array.isArray(ids) || !ids.length || ids.length > MAX_PHOTOS || !ids.every(i => typeof i === 'string' && UUID.test(i))) throw new HttpError(400, 'Escolha pelo menos uma foto.');
        if (body.remove === true) for (const id of ids) scheduler.removePhoto(id);
        else if (typeof body.sold === 'boolean') scheduler.setSold(ids, body.sold, o.now());
        else if (body.season !== undefined) scheduler.setSeason(ids, seasonOf(body.season), o.now());
        else scheduler.setTheme(ids, themeOf(body.theme), o.now());
        scheduler.fill(o.now());
        return { ok: true };
      }
      case 'GET /seasons': return { seasons: seasons() };
      case 'POST /seasons': return saveSeason(body);
      case 'POST /seasons/remove': {
        if (BUILT_IN.some(b => b.id === body.id)) throw new HttpError(400, 'Essa data faz parte do sistema.');
        // Sem a data, essas fotos sairiam o ano todo.
        if (store.photos().some(p => p.season === body.id)) throw new HttpError(409, 'Há fotos guardadas nessa data. Mude ou exclua essas fotos antes.');
        store.removeSeason(String(body.id));
        return { ok: true };
      }
      case 'POST /fill': scheduler.replan(o.now()); return { ok: true };
      case 'GET /day': {
        const now = localParts(o.now());
        const day = r.query.get('day') ?? now.day;
        if (!isDay(day)) throw new HttpError(400, 'Dia inválido.');
        return { day, now, slots: store.slots(), posts: shown(store.day(day)), perSlot: PER_SLOT, simulate: o.simulator.mode };
      }
      case 'POST /posts': return createPost(body);
      case 'GET /history': return { posts: shown(store.history()) };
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
        return { status: 200, body: data, headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=604800, immutable', 'x-content-type-options': 'nosniff' } };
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

function themeOf(v: unknown): string {
  if (v === undefined || v === '') return '';
  if (typeof v !== 'string' || v.trim().length > 30) throw new HttpError(400, 'O nome do tema pode ter até 30 letras.');
  return v;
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
