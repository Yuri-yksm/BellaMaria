import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { SimulatedPublisher } from '../src/publisher.ts';
import { Scheduler } from '../src/scheduler.ts';
import { toMs } from '../src/time.ts';

const D = (n: number) => `2026-12-${String(n).padStart(2, '0')}`;
function setup(n: number) {
  const store = new Store(':memory:');
  const removed: string[] = [], titles: string[] = [];
  const s = new Scheduler(store, new SimulatedPublisher(), async x => { titles.push(x.title); }, f => { removed.push(f); });
  for (let i = 0; i < n; i++) store.addPhoto({ id: `f${i}`, image: `f${i}.jpg`, source: `h${i}`, createdAt: i });
  return { store, s, removed, titles };
}
const photos = (store: Store, day: string) => store.day(day).map(p => p.photoId);

test('cinco horários por dia, cinco fotos diferentes', () => {
  const { store, s } = setup(12);
  assert.deepEqual(store.slots(), ['08:00', '12:00', '15:30', '18:00', '21:00']);
  s.fill(toMs(D(10), '07:00'));
  assert.equal(new Set(photos(store, D(10))).size, 5);
  assert.deepEqual(store.day(D(10)).map(p => p.time), store.slots());
  assert.ok(store.day(D(10)).every(p => p.igStatus === 'scheduled'));
});

test('só repete depois de usar todas, e hoje e amanhã já ficam prontos', () => {
  const { store, s } = setup(10);
  s.fill(toMs(D(10), '07:00'));
  assert.equal(new Set([...photos(store, D(10)), ...photos(store, D(11))]).size, 10);
  s.fill(toMs(D(11), '07:00'));
  assert.equal(new Set(photos(store, D(12))).size, 5);
  assert.deepEqual([...photos(store, D(12))].sort(), [...photos(store, D(10))].sort());
});

test('preenche só horários futuros e não troca o que já existe', () => {
  const { store, s } = setup(12);
  store.addPost({ id: 'm', day: D(10), time: '18:00', kind: 'slot', image: 'm.jpg', createdAt: 0 });
  s.fill(toMs(D(10), '15:30'));
  assert.deepEqual(store.day(D(10)).map(p => [p.time, p.photoId === '']), [['18:00', true], ['21:00', false]]);
  const before = photos(store, D(11));
  s.fill(toMs(D(10), '15:31'));
  assert.deepEqual(photos(store, D(11)), before);
});

test('com poucas fotos não repete no mesmo dia', () => {
  const { store, s } = setup(3);
  s.fill(toMs(D(10), '07:00'));
  assert.equal(store.day(D(10)).length, 3);
  assert.equal(new Set(photos(store, D(10))).size, 3);
});

test('trocar usa outra foto; sem outra, avisa', () => {
  const { store, s } = setup(6);
  s.fill(toMs(D(10), '07:00'));
  const p = store.day(D(10))[0], others = photos(store, D(10));
  assert.equal(s.swap(p.id), true);
  assert.ok(!others.includes(store.post(p.id)!.photoId));
  assert.equal(store.post(p.id)!.image, `${store.post(p.id)!.photoId}.jpg`);
  const few = setup(5);
  few.s.fill(toMs(D(10), '07:00'));
  assert.equal(few.s.swap(few.store.day(D(10))[0].id), false);
});

test('horário excluído fica vazio e não gera lembrete', async () => {
  const { store, s, titles } = setup(12);
  s.fill(toMs(D(10), '07:00'));
  const p = store.day(D(10))[1];
  s.discard(p.id);
  await s.tick(toMs(D(10), '11:45'));
  assert.ok(!store.day(D(10)).some(x => x.time === '12:00'));
  assert.ok(!titles.some(t => t.includes('Falta o post das 12:00')));
});

test('imagem da galeria só é apagada quando ninguém usa mais', async () => {
  const { store, s, removed } = setup(5);
  s.fill(toMs(D(10), '07:00'));
  const first = store.day(D(10))[0];
  await s.tick(first.dueAt);
  s.discard(first.id);
  assert.equal(removed.length, 0);
  const next = store.day(D(10))[0];
  s.removePhoto(next.photoId);
  assert.ok(!store.day(D(10)).some(p => p.photoId === next.photoId));
  assert.ok(removed.includes(next.image));
  assert.equal(store.photos().length, 4);
});

test('mudar horários refaz os posts da galeria, mas mantém os manuais', () => {
  const { store, s } = setup(12);
  store.addPost({ id: 'm', day: D(10), time: '18:00', kind: 'slot', image: 'm.jpg', createdAt: 0 });
  s.fill(toMs(D(10), '07:00'));
  s.setSlots(['08:00', '20:00'], toMs(D(10), '07:00'));
  assert.deepEqual(store.day(D(10)).map(p => p.time), ['08:00', '18:00', '20:00']);
  assert.deepEqual(store.day(D(11)).map(p => p.time), ['08:00', '20:00']);
});

test('foto repetida não entra duas vezes', () => {
  const { store } = setup(1);
  assert.equal(store.addPhoto({ id: 'x', image: 'x.jpg', source: 'h0', createdAt: 9 }), false);
  assert.equal(store.photos().length, 1);
});
