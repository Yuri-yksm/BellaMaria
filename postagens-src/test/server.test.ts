import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.ts';
import { SimulatedPublisher } from '../src/publisher.ts';
import { Scheduler } from '../src/scheduler.ts';
import { createApp } from '../src/server.ts';
import { DiskFiles } from '../src/files.ts';
import { hashPassword, totp } from '../src/secure.ts';
import { toMs } from '../src/time.ts';

// Cabeçalho JPEG mínimo com as dimensões pedidas.
function jpeg(w: number, h: number) {
  return Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0, 0xff, 0xd9]).toString('base64');
}
const GOOD = jpeg(1080, 1920);
const media = mkdtempSync(join(tmpdir(), 'loja-'));
const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
let clock = toMs('2026-12-30', '10:00');
const code = () => totp(SECRET, Math.floor(clock / 30_000));
const store = new Store(':memory:');
const pub = new SimulatedPublisher();
let server: Server, base = '', cookie = '';

before(async () => {
  const scheduler = new Scheduler(store, pub, async () => {}, f => rmSync(join(media, f), { force: true }));
  server = createApp({
    store, scheduler, simulator: pub, files: new DiskFiles(media), passwordHash: hashPassword('segredo'), totpSecret: SECRET, secure: false,
    now: () => clock,
    push: { publicKey: 'k', send: async () => 0 },
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/postagens`;
});
after(() => { server.close(); server.closeAllConnections(); store.close(); rmSync(media, { recursive: true }); });

const call = (method: string, path: string, body?: unknown, auth = true) => fetch(base + path, {
  method, headers: { 'content-type': 'application/json', origin: new URL(base).origin, ...(auth ? { cookie } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const draft = (over = {}) => ({ id: randomUUID(), kind: 'slot', day: '2026-12-30', time: '12:00', image: GOOD, ...over });

test('exige senha', async () => {
  assert.equal((await call('GET', '/api/day?day=2026-12-30', undefined, false)).status, 401);
  assert.equal((await call('POST', '/api/login', { password: 'errada', code: code() })).status, 401);
  assert.equal((await call('POST', '/api/login', { password: 'segredo' })).status, 401);
  assert.equal((await call('POST', '/api/login', { password: 'segredo', code: '000000' })).status, 401);
  const ok = await call('POST', '/api/login', { password: 'segredo', code: code() });
  assert.equal(ok.status, 200);
  const set = ok.headers.get('set-cookie')!;
  assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Strict/); assert.match(set, /Path=\/postagens/);
  // O mesmo código não vale duas vezes.
  assert.equal((await call('POST', '/api/login', { password: 'segredo', code: code() })).status, 401);
  cookie = set.split(';')[0];
});

test('programa, mostra no dia e recusa horário ocupado', async () => {
  const r = await call('POST', '/api/posts', draft());
  assert.equal(r.status, 200);
  const { group } = await r.json() as any;
  const { posts: [post] } = await (await call('GET', `/api/groups/${group}`)).json() as any;
  assert.equal(post.igStatus, 'scheduled');
  const day = await (await call('GET', '/api/day?day=2026-12-30')).json() as any;
  assert.deepEqual(day.slots, ['08:00', '12:00', '15:30', '18:00', '21:00']);
  assert.equal(day.posts.length, 1);
  for (let i = 0; i < 4; i++) assert.equal((await call('POST', '/api/posts', draft())).status, 200);
  assert.equal((await call('POST', '/api/posts', draft())).status, 409);
  assert.equal(readdirSync(media).length, 5);
  assert.equal((await call('GET', `/media/${post.image}`, undefined, false)).status, 401);
  const img = await call('GET', `/media/${post.image}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/jpeg');
});

test('recusa imagem inválida, horário passado e dados errados', async () => {
  for (const bad of [
    { image: Buffer.from('<html>').toString('base64') }, { image: jpeg(800, 600) }, { image: '' },
    { time: '09:00' }, { time: '25:00' }, { day: '2026-02-31' }, { id: '../x' },
  ]) {
    const r = await call('POST', '/api/posts', draft({ time: '18:00', ...bad }));
    assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 60));
    assert.ok((await r.json() as any).error);
  }
  assert.equal((await call('POST', '/api/posts', undefined)).status, 400);
  assert.equal((await call('POST', '/api/posts', null)).status, 400);
});

test('publicar agora: envio repetido gera um só story por foto', async () => {
  const group = randomUUID(), d = draft({ kind: 'now', group }), e = draft({ kind: 'now', group });
  for (const r of await Promise.all([d, d, e].map(x => call('POST', '/api/posts', x)))) assert.equal(r.status, 200);
  await Promise.all([1, 2].map(() => call('POST', `/api/groups/${group}/publish`, {})));
  assert.equal(pub.count, 2);
  await call('POST', `/api/groups/${group}/sent`, { channel: 'facebook', sent: true });
  const { posts } = await (await call('GET', `/api/groups/${group}`)).json() as any;
  assert.equal(posts.length, 2);
  for (const p of posts) assert.deepEqual([p.igStatus, p.time, p.fbSent, p.waSent], ['published', '10:00', true, false]);
  assert.equal((await call('POST', '/api/posts', draft({ kind: 'now' }))).status, 400);
});

test('excluir remove também as imagens e libera o horário', async () => {
  const before = readdirSync(media).length;
  const { group } = await (await call('POST', '/api/posts', draft({ time: '21:00' }))).json() as any;
  assert.equal((await call('DELETE', `/api/groups/${group}`)).status, 200);
  assert.equal(readdirSync(media).length, before);
  assert.equal((await call('GET', `/api/groups/${group}`)).status, 404);
  assert.equal((await call('POST', '/api/posts', draft({ time: '21:00' }))).status, 200);
});

test('edita horários e recusa inválidos', async () => {
  assert.equal((await call('PUT', '/api/slots', { slots: ['21:00', '08:00', '15:30'] })).status, 200);
  assert.deepEqual(store.slots(), ['08:00', '15:30', '21:00']);
  for (const slots of [['8h'], ['08:03'], [], 'x', [null]]) assert.equal((await call('PUT', '/api/slots', { slots })).status, 400);
});

test('galeria: adiciona, ignora repetida, preenche o dia e exclui', async () => {
  await call('PUT', '/api/slots', { slots: ['11:00', '13:00'] });
  const add = (n: string, image = GOOD) => call('POST', '/api/photos', { image, source: n.repeat(64) });
  for (const n of ['a', 'b', 'c']) assert.deepEqual(await (await add(n)).json(), { added: true });
  const files = readdirSync(media).length;
  assert.deepEqual(await (await add('a')).json(), { added: false });
  assert.equal(readdirSync(media).length, files);
  assert.equal((await add('d', jpeg(10, 10))).status, 400);
  assert.equal((await add('z')).status, 400);
  await call('POST', '/api/fill', {});
  const day = await (await call('GET', '/api/day?day=2026-12-30')).json() as any;
  const auto = day.posts.filter((p: any) => p.photoId);
  assert.equal(auto.length, 3);
  assert.equal(new Set(auto.map((p: any) => p.photoId)).size, 3);
  assert.equal((await add('e')).status, 200);
  assert.equal((await call('POST', `/api/posts/${auto[0].id}/swap`, {})).status, 200);
  const { photos } = await (await call('GET', '/api/photos')).json() as any;
  assert.equal((await call('POST', '/api/photos/edit', { ids: [photos[0].id], remove: true })).status, 200);
  assert.equal(store.photos().length, 3);
  assert.equal((await call('POST', '/api/photos/edit', { ids: [photos[1].id], theme: ' Luvas ' })).status, 200);
  assert.equal(store.photos().find(p => p.id === photos[1].id)!.theme, 'Luvas');
  assert.equal((await call('POST', '/api/photos/edit', { ids: ['x'], theme: 'a' })).status, 400);
  const id = photos[1].id;
  const find = () => store.photos().find(p => p.id === id)!;
  assert.equal((await call('POST', '/api/photos/edit', { ids: [id], sold: true })).status, 200);
  assert.equal(find().sold, 1);
  assert.equal((await call('POST', '/api/photos/edit', { ids: [id], sold: false })).status, 200);
  assert.equal((await call('POST', '/api/seasons', { name: 'Festa', date: '02-30' })).status, 400);
  const made = await (await call('POST', '/api/seasons', { name: 'Festa junina', date: '06-24' })).json() as any;
  assert.equal((await call('POST', '/api/seasons', { name: 'festa junina', date: '06-24' })).status, 409);
  assert.equal((await call('POST', '/api/photos/edit', { ids: [id], season: made.id })).status, 200);
  assert.equal(find().season, made.id);
  assert.equal((await call('POST', '/api/seasons/remove', { id: made.id })).status, 409);
  assert.equal((await call('POST', '/api/photos/edit', { ids: [id], season: '' })).status, 200);
  assert.equal((await call('POST', '/api/seasons/remove', { id: made.id })).status, 200);
  assert.equal((await call('POST', '/api/photos/edit', { ids: [id], season: 'nada' })).status, 400);
  assert.equal((await call('POST', '/api/seasons', { id: 'natal', lead: 20 })).status, 200);
  assert.equal(store.seasons().find(s => s.id === 'natal')!.lead, 20);
  assert.equal((await call('POST', '/api/seasons/remove', { id: 'natal' })).status, 400);
  assert.equal((await call('POST', '/api/photos/edit', { ids: [photos[1].id], theme: 'a'.repeat(31) })).status, 400);
  assert.equal((await call('GET', '/api/photos', undefined, false)).status, 401);
});

test('não entrega arquivos de fora da pasta pública', async () => {
  for (const p of ['/..%2fvercel.json', '/%2e%2e/vercel.json', '/media/..%2f..%2fvercel.json', '/nada.js', '/%'])
    assert.equal((await call('GET', p)).status, 404, p);
});

test('trava depois de muitas senhas erradas', async () => {
  let last = 0;
  for (let i = 0; i < 7; i++) last = (await call('POST', '/api/login', { password: 'x' }, false)).status;
  assert.equal(last, 429);
});

test('recusa pedidos vindos de outro site', async () => {
  for (const origin of ['https://malicioso.example', 'null', '']) {
    const r = await fetch(base + '/api/slots', { method: 'PUT', headers: { 'content-type': 'application/json', cookie, ...(origin && { origin }) }, body: JSON.stringify({ slots: ['10:00'] }) });
    assert.equal(r.status, 403, origin);
  }
});

test('aviso só vai para serviços de navegador', async () => {
  const keys = { p256dh: 'a', auth: 'b' };
  for (const endpoint of ['http://web.push.apple.com/x', 'https://127.0.0.1/x', 'https://push.apple.com.evil.example/x', 'https://fcm.googleapis.com:8080/x'])
    assert.equal((await call('POST', '/api/push/subscribe', { endpoint, keys })).status, 400, endpoint);
  assert.equal((await call('POST', '/api/push/subscribe', { endpoint: 'https://web.push.apple.com/x', keys })).status, 200);
});

test('páginas saem com as proteções do navegador', async () => {
  const r = await fetch(base + '/');
  assert.match(r.headers.get('content-security-policy')!, /default-src 'self'/);
  assert.match(r.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
});

test('sair de todos os aparelhos e vencimento do acesso', async () => {
  clock += 60_000;
  // O bloqueio por tentativas ainda vale mesmo com a senha certa.
  assert.equal((await call('POST', '/api/login', { password: 'segredo', code: code() })).status, 429);
  clock += 16 * 60_000;
  const ok = await call('POST', '/api/login', { password: 'segredo', code: code() });
  assert.equal(ok.status, 200);
  const other = ok.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await call('POST', '/api/logout', { all: true })).status, 200);
  for (const c of [cookie, other]) assert.equal((await fetch(base + '/api/photos', { headers: { cookie: c } })).status, 401);
  clock += 60_000;
  const again = await call('POST', '/api/login', { password: 'segredo', code: code() });
  cookie = again.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await call('GET', '/api/photos')).status, 200);
  clock += 31 * 86_400_000;
  assert.equal((await call('GET', '/api/photos')).status, 401);
});
