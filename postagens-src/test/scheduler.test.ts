import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store, slotGroup, type NewPost } from '../src/store.ts';
import { SimulatedPublisher } from '../src/publisher.ts';
import { Scheduler, type Notice } from '../src/scheduler.ts';
import { localParts, toMs } from '../src/time.ts';

const MIN = 60_000, DAY = 86_400_000;
const NOON = toMs('2026-12-30', '12:00');

function setup() {
  const store = new Store(':memory:');
  const pub = new SimulatedPublisher();
  const notices: Notice[] = [];
  const removed: string[] = [];
  const s = new Scheduler(store, pub, async n => { notices.push(n); }, f => { removed.push(f); });
  return { store, pub, notices, removed, s };
}
const post = (over: Partial<NewPost> = {}): NewPost => ({
  id: 'p1', day: '2026-12-30', time: '12:00', kind: 'slot', image: 'a.jpg',
  createdAt: NOON - DAY, pos: 0, grp: slotGroup(over.day ?? '2026-12-30', over.time ?? '12:00'), ...over,
});

test('horário de Brasília', () => {
  assert.equal(NOON, Date.UTC(2026, 11, 30, 15, 0));
  assert.deepEqual(localParts(Date.UTC(2026, 11, 31, 2, 30)), { day: '2026-12-30', time: '23:30' });
});

test('horários iniciais', () => {
  assert.deepEqual(setup().store.slots(), ['08:00', '12:00', '15:30', '18:00', '21:00']);
});

test('publica uma única vez, só no horário, e avisa', async () => {
  const { store, pub, notices, s } = setup();
  store.addPost(post());
  await s.tick(NOON - 1);
  assert.equal(pub.count, 0);
  await Promise.all([s.tick(NOON), s.tick(NOON)]);
  await s.tick(NOON + MIN);
  assert.equal(pub.count, 1);
  assert.equal(store.post('p1')!.igStatus, 'published');
  const mine = notices.filter(n => n.group === slotGroup('2026-12-30', '12:00'));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].title, 'Post das 12:00: faltam WhatsApp e Facebook');
});

test('falha avisa, não bloqueia os outros envios e pode ser reenviada', async () => {
  const { store, pub, notices, s } = setup();
  store.addPost(post());
  pub.mode = 'fail';
  await s.tick(NOON);
  assert.equal(store.post('p1')!.igStatus, 'failed');
  assert.match(notices.find(n => n.group === slotGroup('2026-12-30', '12:00'))!.title, /Instagram falhou/);
  store.markSent(slotGroup('2026-12-30', '12:00'), 'whatsapp', true);
  assert.equal(store.post('p1')!.waSent, true);
  pub.mode = 'ok';
  await Promise.all([s.publishNow('p1'), s.publishNow('p1')]);
  assert.equal(store.post('p1')!.igStatus, 'published');
  assert.equal(pub.count, 1);
});

test('cinco fotos no horário geram um único aviso; falha em uma não repete as outras', async () => {
  const { store, pub, notices, s } = setup();
  for (let i = 0; i < 5; i++) store.addPost(post({ id: `p${i}`, pos: i }));
  const real = pub.publish.bind(pub);
  pub.publish = async p => { if (p.pos === 2) throw new Error('caiu'); return real(p); };
  await s.tick(NOON);
  assert.equal(pub.count, 4);
  const mine = notices.filter(n => n.group);
  assert.equal(mine.length, 1);
  assert.match(mine[0].title, /Instagram falhou/);
  pub.publish = real;
  await s.publishGroup(slotGroup('2026-12-30', '12:00'));
  assert.equal(pub.count, 5);
  assert.ok(store.group(slotGroup('2026-12-30', '12:00')).every(p => p.igStatus === 'published'));
});

test('atraso de 30 min publica; de 31 min pergunta antes', async () => {
  const a = setup();
  a.store.addPost(post());
  await a.s.tick(NOON + 30 * MIN);
  assert.equal(a.store.post('p1')!.igStatus, 'published');
  const b = setup();
  b.store.addPost(post());
  await b.s.tick(NOON + 31 * MIN);
  await b.s.tick(NOON + 32 * MIN);
  assert.equal(b.store.post('p1')!.igStatus, 'late');
  assert.equal(b.pub.count, 0);
  assert.equal(b.notices.filter(n => n.group === slotGroup('2026-12-30', '12:00')).length, 1);
});

test('queda no meio: se já saiu, não repete', async () => {
  const { store, pub, s } = setup();
  store.addPost(post());
  await pub.publish(store.post('p1')!);
  store.claim('p1', ['scheduled']);
  await s.tick(NOON);
  assert.equal(store.post('p1')!.igStatus, 'published');
  assert.equal(pub.count, 1);
});

test('queda no meio sem confirmação: fica incerto e não repete sozinho', async () => {
  const { store, pub, s } = setup();
  store.addPost(post());
  store.claim('p1', ['scheduled']);
  await s.tick(NOON);
  await s.tick(NOON + MIN);
  assert.equal(store.post('p1')!.igStatus, 'uncertain');
  assert.equal(pub.count, 0);
});

test('resultado incerto não repete; ao reenviar, confere antes', async () => {
  const { store, pub, s } = setup();
  store.addPost(post());
  pub.mode = 'uncertain';
  await s.tick(NOON);
  await s.tick(NOON + MIN);
  assert.equal(store.post('p1')!.igStatus, 'uncertain');
  assert.equal(pub.count, 1);
  pub.mode = 'ok';
  await s.publishNow('p1');
  assert.equal(store.post('p1')!.igStatus, 'published');
  assert.equal(pub.count, 1);
});

test('aviso com defeito não derruba a publicação', async () => {
  const { store, pub } = setup();
  const s = new Scheduler(store, pub, async () => { throw new Error('push'); }, () => {});
  store.addPost(post());
  await s.tick(NOON);
  assert.equal(store.post('p1')!.igStatus, 'published');
});

test('lembra uma vez, 30 min antes, só se o horário estiver vazio', async () => {
  const { store, notices, s } = setup();
  await s.tick(NOON - 31 * MIN);
  assert.equal(notices.length, 0);
  await s.tick(NOON - 30 * MIN);
  await s.tick(NOON - 29 * MIN);
  assert.equal(notices.length, 1);
  assert.match(notices[0].title, /12:00/);
  store.addPost(post({ id: 'p2', time: '18:00' }));
  await s.tick(toMs('2026-12-30', '17:45'));
  assert.equal(notices.length, 1);
});

test('apaga posts e imagens depois de 45 dias', async () => {
  const { store, removed, s } = setup();
  store.addPost(post());
  await s.tick(NOON);
  await s.tick(NOON + 44 * DAY);
  assert.ok(store.post('p1'));
  await s.tick(NOON + 46 * DAY);
  assert.equal(store.post('p1'), null);
  assert.deepEqual(removed, ['a.jpg']);
});

test('recusa duas fotos no mesmo lugar', () => {
  const { store } = setup();
  store.addPost(post());
  assert.throws(() => store.addPost(post({ id: 'p2' })), /UNIQUE/);
});
