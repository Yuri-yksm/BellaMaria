import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { RemoteState, type Redis } from '../src/remote.ts';
import { createHosted } from '../src/hosted.ts';
import { base32, checkClock, checkPassword, checkTotp, hashPassword, open, seal, sha256, totp } from '../src/secure.ts';
import { toMs } from '../src/time.ts';

const SITE = 'https://loja.example';
const KEY = randomBytes(32), SECRET = base32(randomBytes(20)), HASH = hashPassword('uma senha longa');

function fakeRedis() {
  const db = new Map<string, string>();
  const redis: Redis = async c => {
    const a = c.map(String);
    if (a[0] === 'GET') return db.get(a[1]) ?? null;
    if (a[0] === 'SET') { if (db.has(a[1])) return null; db.set(a[1], a[2]); return 'OK'; }
    if (a[2] === '2') { if (db.get(a[3]) !== a[5]) return 0; db.set(a[4], a[6]); return 1; }
    if (db.get(a[3]) === a[4]) db.delete(a[3]);
    return 1;
  };
  return { db, redis };
}
function setup() {
  const { db, redis } = fakeRedis();
  const disk = new Map<string, Buffer>();
  const c = { now: toMs('2026-12-30', '07:00') };
  const app = createHosted({
    state: new RemoteState(redis, KEY, 3000), site: SITE, passwordHash: HASH, totpSecret: SECRET, clockKeys: ['atual', 'proxima'], now: () => c.now,
    files: { put: async (n, d) => { disk.set(n, d); }, get: async n => disk.get(n) ?? null, del: async n => { disk.delete(n); } },
  });
  let cookie = '';
  const call = async (method: string, rota: string, body?: unknown) => app(new Request(`${SITE}/api/postagens?rota=${rota}`, {
    method, headers: { host: 'loja.example', origin: SITE, 'content-type': 'application/json', 'x-real-ip': '1.1.1.1', cookie }, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const login = async () => {
    const r = await call('POST', '/api/login', { password: 'uma senha longa', code: totp(SECRET, Math.floor(c.now / 30_000)) });
    cookie = r.headers.get('set-cookie')?.split(';')[0] ?? '';
    return r;
  };
  const clock = (over = {}, key = 'atual', body = '') => {
    const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const s = c.now / 1000;
    const t = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ iss: 'Upstash', sub: `${SITE}/postagens/api/clock`, exp: s + 300, nbf: s - 1, body: sha256(body).toString('base64url'), ...over })}`;
    return app(new Request(`${SITE}/api/postagens?rota=/api/clock`, { method: 'POST', headers: { 'upstash-signature': `${t}.${createHmac('sha256', key).update(t).digest('base64url')}` } }));
  };
  return { db, disk, c, call, login, clock };
}
const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 7, 128, 4, 56, 1, 1, 0x11, 0]), randomBytes(8), Buffer.from([0xff, 0xd9])]).toString('base64');

test('código de 6 números segue o padrão (RFC 6238)', () => {
  const s = base32(Buffer.from('12345678901234567890'));
  assert.equal(totp(s, Math.floor(59 / 30)), '287082');
  assert.equal(totp(s, Math.floor(1111111109 / 30)), '081804');
  assert.equal(checkTotp(s, '287082', 59_000, 0), 1);
  assert.equal(checkTotp(s, '287082', 59_000, 1), null);
  assert.equal(checkTotp(s, '287082', 200_000, 0), null);
});

test('senha e cifra', () => {
  assert.equal(checkPassword('uma senha longa', HASH), true);
  assert.equal(checkPassword('uma senha long', HASH), false);
  const box = seal(KEY, 'a', Buffer.from('foto'));
  assert.equal(open(KEY, 'a', box).toString(), 'foto');
  assert.throws(() => open(KEY, 'b', box));
  assert.throws(() => open(randomBytes(32), 'a', box));
  box[30] ^= 1;
  assert.throws(() => open(KEY, 'a', box));
});

test('do envio das fotos à publicação pelo relógio, um pedido de cada vez', async () => {
  const t = setup();
  const cookieFlags = (await t.login()).headers.get('set-cookie')!;
  assert.match(cookieFlags, /^__Secure-/); assert.match(cookieFlags, /; Secure/);
  // Envios ao mesmo tempo não se atropelam.
  const added = await Promise.all(Array.from({ length: 6 }, (_, i) => t.call('POST', '/api/photos', { image: jpeg(), source: String(i).repeat(64) })));
  for (const r of added) assert.deepEqual(await r.json(), { added: true });
  await t.call('POST', '/api/fill', {});
  const day = await (await t.call('GET', '/api/day')).json() as any;
  assert.equal(new Set(day.posts.map((p: any) => p.photoId)).size, 6);
  const img = await t.call('GET', `/media/${day.posts[0].image}`);
  assert.equal(img.headers.get('content-type'), 'image/jpeg');

  t.c.now = toMs('2026-12-30', '08:00');
  assert.equal((await t.clock()).status, 200);
  assert.equal((await t.clock({}, 'proxima')).status, 200);
  const after = await (await t.call('GET', '/api/day')).json() as any;
  assert.deepEqual(after.posts.map((p: any) => p.igStatus), ['published', 'published', 'scheduled', 'scheduled', 'scheduled', 'scheduled']);
  assert.equal(t.db.has('posts:lock'), false);
  assert.ok([...t.db.keys()].every(k => k.startsWith('posts:')));
  // Quem abrir o banco não lê nada.
  assert.ok(!Buffer.from(t.db.get('posts:state')!, 'base64').toString('latin1').includes('published'));
});

test('relógio falso é recusado', async () => {
  const t = setup();
  for (const r of [t.clock({}, 'chave errada'), t.clock({ iss: 'Outro' }), t.clock({ sub: 'https://outro.example' }), t.clock({ exp: 1 }), t.clock({ body: 'x' })])
    assert.equal((await r).status, 401);
  assert.equal((await t.call('POST', '/api/clock', {})).status, 401);
  assert.equal(checkClock('a.b.c', Buffer.alloc(0), SITE, [''], 0), false);
  assert.equal(t.db.size, 0);
});

test('sem entrar, nada abre; tentativas erradas ficam registradas entre pedidos', async () => {
  const t = setup();
  for (const [m, p] of [['GET', '/api/photos'], ['GET', '/api/push/key'], ['POST', '/api/fill'], ['GET', `/media/${randomUUID()}.jpg`]])
    assert.equal((await t.call(m, p, m === 'POST' ? {} : undefined)).status, 401, p);
  for (let i = 0; i < 5; i++) assert.equal((await t.call('POST', '/api/login', { password: 'x', code: '1' })).status, 401);
  assert.equal((await t.login()).status, 429);
});

test('queda antes de gravar o resultado não publica de novo sozinha', async () => {
  const { redis } = fakeRedis();
  const state = new RemoteState(redis, KEY, 500);
  await assert.rejects(state.edit(async (_d, save) => { await save('{"meio":1}'); throw new Error('caiu'); }));
  assert.equal(await state.load(), '{"meio":1}');
  await state.edit(async (d, save) => { assert.equal(d, '{"meio":1}'); await save('{}'); });
});
