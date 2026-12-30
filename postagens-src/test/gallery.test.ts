import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store, slotGroup } from '../src/store.ts';
import { SimulatedPublisher } from '../src/publisher.ts';
import { Scheduler } from '../src/scheduler.ts';
import { toMs } from '../src/time.ts';
import { BUILT_IN, dateIn, upcoming } from '../src/seasons.ts';

const D = (n: number) => `2026-12-${String(n).padStart(2, '0')}`;
const MORNING = toMs(D(10), '07:00');
function setup(n: number) {
  const store = new Store(':memory:');
  const removed: string[] = [], titles: string[] = [];
  const s = new Scheduler(store, new SimulatedPublisher(), async x => { titles.push(x.title); }, f => { removed.push(f); });
  for (let i = 0; i < n; i++) store.addPhoto({ id: `f${i}`, image: `f${i}.jpg`, source: `h${i}`, createdAt: i });
  return { store, s, removed, titles };
}
const photos = (store: Store, day: string) => store.day(day).map(p => p.photoId);
const perSlot = (store: Store, day: string) => store.slots().map(t => store.group(slotGroup(day, t)).length);
const manual = { id: 'm', grp: slotGroup(D(10), '18:00'), pos: 0, day: D(10), time: '18:00', kind: 'slot' as const, image: 'm.jpg', createdAt: 0 };

test('cinco horários, cinco fotos em cada, 25 diferentes no dia', () => {
  const { store, s } = setup(60);
  s.fill(MORNING);
  assert.deepEqual(perSlot(store, D(10)), [5, 5, 5, 5, 5]);
  assert.equal(new Set(photos(store, D(10))).size, 25);
});

test('só repete depois de usar todas, e hoje e amanhã já ficam prontos', () => {
  const { store, s } = setup(50);
  s.fill(MORNING);
  assert.equal(new Set([...photos(store, D(10)), ...photos(store, D(11))]).size, 50);
  s.fill(toMs(D(11), '07:00'));
  assert.deepEqual([...photos(store, D(12))].sort(), [...photos(store, D(10))].sort());
});

test('com poucas fotos, divide entre os horários e completa quando chegam mais', () => {
  const { store, s } = setup(12);
  s.fill(MORNING);
  assert.deepEqual(perSlot(store, D(10)), [3, 3, 2, 2, 2]);
  assert.equal(new Set(photos(store, D(10))).size, 12);
  for (let i = 0; i < 20; i++) store.addPhoto({ id: `n${i}`, image: `n${i}.jpg`, source: `n${i}`, createdAt: 99 });
  s.fill(MORNING);
  assert.deepEqual(perSlot(store, D(10)), [5, 5, 5, 5, 5]);
  assert.equal(new Set(photos(store, D(10))).size, 25);
});

test('preenche só horários futuros e não troca o que já existe', () => {
  const { store, s } = setup(60);
  store.addPost(manual);
  s.fill(toMs(D(10), '15:30'));
  assert.deepEqual(perSlot(store, D(10)), [0, 0, 0, 1, 5]);
  assert.equal(store.post('m')!.photoId, '');
  const before = photos(store, D(11));
  s.fill(toMs(D(10), '15:31'));
  assert.deepEqual(photos(store, D(11)), before);
});

test('trocar usa outra foto; sem outra, avisa', () => {
  const { store, s } = setup(26);
  s.fill(MORNING);
  const p = store.day(D(10))[0], others = photos(store, D(10));
  assert.equal(s.swap(p.id), true);
  assert.ok(!others.includes(store.post(p.id)!.photoId));
  const few = setup(25);
  few.s.fill(MORNING);
  assert.equal(few.s.swap(few.store.day(D(10))[0].id), false);
});

test('horário excluído fica vazio e não gera lembrete', async () => {
  const { store, s, titles } = setup(60);
  s.fill(MORNING);
  assert.equal(s.discard(slotGroup(D(10), '12:00')), true);
  await s.tick(toMs(D(10), '11:45'));
  assert.equal(store.group(slotGroup(D(10), '12:00')).length, 0);
  assert.ok(!titles.some(t => t.includes('Falta o post das 12:00')));
});

test('imagem da galeria só é apagada quando ninguém usa mais', async () => {
  const { store, s, removed } = setup(25);
  s.fill(MORNING);
  await s.tick(toMs(D(10), '08:00'));
  s.discard(slotGroup(D(10), '08:00'));
  assert.equal(removed.length, 0);
  const next = store.group(slotGroup(D(10), '12:00'))[0];
  // Tira também de amanhã, onde a mesma foto pode estar programada.
  s.removePhoto(next.photoId);
  assert.ok(!store.day(D(10)).some(p => p.photoId === next.photoId));
  assert.ok(removed.includes(next.image));
  assert.equal(store.photos().length, 24);
});

test('mudar horários refaz os posts da galeria, mas mantém os manuais', () => {
  const { store, s } = setup(60);
  store.addPost(manual);
  s.fill(MORNING);
  s.setSlots(['08:00', '20:00'], MORNING);
  assert.deepEqual([...new Set(store.day(D(10)).map(p => p.time))], ['08:00', '18:00', '20:00']);
  assert.equal(store.group(manual.grp).length, 1);
  assert.deepEqual(perSlot(store, D(11)), [5, 5]);
});

test('foto repetida não entra duas vezes', () => {
  const { store } = setup(1);
  assert.equal(store.addPhoto({ id: 'x', image: 'x.jpg', source: 'h0', createdAt: 9 }), false);
  assert.equal(store.photos().length, 1);
});

test('guardar e recuperar os dados mantém tudo', () => {
  const { store, s } = setup(30);
  s.fill(MORNING);
  assert.equal(Store.from(store.dump()).dump(), store.dump());
});

/** Galeria com temas: { Chocolates: 10, Luvas: 5 } */
function themed(sizes: Record<string, number>) {
  const t = setup(0);
  for (const [theme, n] of Object.entries(sizes)) for (let i = 0; i < n; i++)
    t.store.addPhoto({ id: `${theme}${i}`, image: `${theme}${i}.jpg`, source: `${theme}${i}`, createdAt: 0, theme });
  return t;
}
const themesBySlot = (store: Store, day: string) => store.slots().map(t => [...new Set(store.group(slotGroup(day, t)).map(p => p.theme))]);

test('cada horário tem um tema só, e o dia varia os temas', () => {
  const { store, s } = themed({ Chocolates: 20, Roupas: 20, 'Roupas de bebê': 20, Luvas: 20, Perfumes: 20 });
  s.fill(MORNING);
  for (const day of [D(10), D(11)]) {
    assert.deepEqual(perSlot(store, day), [5, 5, 5, 5, 5]);
    assert.ok(themesBySlot(store, day).every(x => x.length === 1));
    assert.equal(new Set(themesBySlot(store, day).flat()).size, 5);
  }
});

test('não mistura temas para completar cinco, e prefere temas completos', () => {
  const { store, s } = themed({ Chocolates: 23, Luvas: 3 });
  s.fill(MORNING);
  const slots = themesBySlot(store, D(10)).flat();
  assert.equal(slots.filter(x => x === 'Chocolates').length, 4);
  assert.equal(slots.filter(x => x === 'Luvas').length, 1);
  assert.deepEqual([...perSlot(store, D(10))].sort(), [3, 5, 5, 5, 5]);
});

test('um mês abastecido de uma vez não repete foto', async () => {
  const { store, s, titles } = themed({ Chocolates: 250, Roupas: 200, 'Roupas de bebê': 150, Luvas: 100, Variadas: 50 });
  const seen = new Set<string>();
  for (let d = 0; d < 30; d++) {
    const now = MORNING + d * 86_400_000;
    await s.tick(now);
    const today = photos(store, new Date(now).toISOString().slice(0, 10));
    assert.equal(today.length, 25);
    for (const id of today) { assert.ok(!seen.has(id), `dia ${d}: ${id}`); seen.add(id); }
  }
  assert.equal(seen.size, 750);
  assert.equal(titles.filter(t => t.includes('acabando')).length, 1);
});

test('abastecer tema por tema mistura os temas do dia, sem gastar fotos que não saíram', () => {
  const { store, s } = themed({ Chocolates: 60 });
  s.replan(MORNING);
  for (let i = 0; i < 60; i++) store.addPhoto({ id: `r${i}`, image: `r${i}.jpg`, source: `r${i}`, createdAt: 1, theme: 'Roupas' });
  s.replan(MORNING);
  assert.deepEqual([...new Set(themesBySlot(store, D(10)).flat())].sort(), ['Chocolates', 'Roupas']);
  assert.equal(store.photos().filter(p => p.lastUsed).length, 50);
});

test('mudar o tema refaz os horários futuros; trocar respeita o tema', () => {
  const { store, s } = themed({ '': 30 });
  s.fill(MORNING);
  s.setTheme(Array.from({ length: 10 }, (_, i) => `${i}`), 'Luvas', MORNING);
  assert.ok(themesBySlot(store, D(10)).every(x => x.length === 1));
  assert.ok(themesBySlot(store, D(10)).flat().includes('Luvas'));
  s.setTheme(['0'], 'LUVÁS', MORNING);
  assert.equal(store.photos().find(p => p.id === '0')!.theme, 'Luvas');
  const p = store.day(D(10)).find(x => x.theme === 'Luvas')!;
  s.swap(p.id);
  assert.equal(store.photos().find(x => x.id === store.post(p.id)!.photoId)!.theme, 'Luvas');
});

test('datas que mudam todo ano', () => {
  const on = (id: string, y: number) => dateIn(BUILT_IN.find(s => s.id === id)!, y);
  assert.deepEqual([on('pascoa', 2026), on('pascoa', 2027), on('pascoa', 2028)], ['2026-04-05', '2027-03-28', '2028-04-16']);
  assert.deepEqual([on('maes', 2026), on('maes', 2027), on('pais', 2026), on('pais', 2027)], ['2026-05-10', '2027-05-09', '2026-08-09', '2027-08-08']);
  const natal = BUILT_IN.find(s => s.id === 'natal')!;
  assert.equal(upcoming(natal, '2026-12-25').active, true);
  assert.deepEqual(upcoming(natal, '2026-12-26'), { date: '2027-12-25', from: '2027-11-25', active: false });
});

test('foto de data especial só sai na época, na frente, e volta no ano seguinte', async () => {
  const { store, s } = themed({ Chocolates: 300 });
  for (let i = 0; i < 5; i++) store.addPhoto({ id: `n${i}`, image: `n${i}.jpg`, source: `n${i}`, createdAt: 0, theme: 'Chocolates', season: 'natal' });
  const days: string[] = [];
  const start = toMs('2026-11-20', '07:00');
  for (let d = 0; d < 400; d++) {
    const day = new Date(start + d * 86_400_000).toISOString().slice(0, 10);
    await s.tick(start + d * 86_400_000);
    const xmas = store.day(day).filter(p => p.season === 'natal');
    if (!xmas.length) continue;
    days.push(day);
    // Saem juntas, sem se misturar com o chocolate comum.
    assert.equal(xmas.length, 5);
    assert.equal(new Set(xmas.map(p => p.grp)).size, 1);
  }
  assert.ok(days.every(d => d.slice(5) >= '11-25' && d.slice(5) <= '12-25'), days.join());
  assert.equal(days[0], '2026-11-25');
  assert.ok(days.includes('2027-11-25'));
  // Com só 5 fotos, não repete todo dia.
  assert.equal(days[1], '2026-11-28');
});

test('vendido sai dos próximos posts, dá lugar a outra do tema e pode voltar', () => {
  const { store, s } = themed({ Luvas: 60 });
  s.fill(MORNING);
  const p = store.day(D(10))[0];
  s.setSold([p.photoId], true, MORNING);
  assert.ok(![...photos(store, D(10)), ...photos(store, D(11))].includes(p.photoId));
  assert.deepEqual(perSlot(store, D(10)), [5, 5, 5, 5, 5]);
  s.replan(MORNING);
  assert.ok(![...photos(store, D(10)), ...photos(store, D(11))].includes(p.photoId));
  s.setSold([p.photoId], false, MORNING);
  assert.equal(store.photos().find(x => x.id === p.photoId)!.sold, 0);
});
