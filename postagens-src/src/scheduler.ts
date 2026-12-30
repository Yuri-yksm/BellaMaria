import { randomUUID } from 'node:crypto';
import { PER_SLOT, slotGroup, type IgStatus, type Photo, type Post, type Store } from './store.ts';
import { UncertainError, type Publisher } from './publisher.ts';
import { localParts, toMs } from './time.ts';
import { addDays, upcoming } from './seasons.ts';

export type Notice = { title: string; body: string; group?: string };

const LATE = 30 * 60_000;
const REMIND = 30 * 60_000;
const DAY = 86_400_000;
const KEEP = 45 * DAY;
/** Avisa quando as fotos ainda não usadas cobrem só estes dias. */
const LOW_DAYS = 3;
/** Na época, o mesmo conjunto de fotos da data descansa estes dias antes de voltar na frente das outras. */
const SEASON_REST = 3;
/** Fotos do mesmo tema e da mesma data especial saem juntas. */
const kind = (p: { season: string; theme: string }) => `${p.season}|${p.theme}`;

export class Scheduler {
  #store: Store;
  #publisher: Publisher;
  #notify: (n: Notice) => Promise<void>;
  #removeImage: (file: string) => void;
  #checkpoint: () => Promise<void>;
  #active = new Set<string>();
  #ticking: Promise<void> | null = null;

  constructor(store: Store, publisher: Publisher, notify: (n: Notice) => Promise<void>, removeImage: (file: string) => void,
    checkpoint: () => Promise<void> = async () => {}) {
    this.#store = store;
    this.#publisher = publisher;
    this.#notify = notify;
    this.#removeImage = removeImage;
    this.#checkpoint = checkpoint;
  }

  tick(now: number): Promise<void> {
    this.#ticking ??= this.#run(now).finally(() => { this.#ticking = null; });
    return this.#ticking;
  }

  /** Publica agora ou reenvia. Uma chamada repetida não duplica. */
  async publishNow(id: string): Promise<void> {
    const before = this.#store.post(id)?.igStatus;
    if (!before || !this.#store.claim(id, ['scheduled', 'failed', 'uncertain', 'late'])) return;
    await this.#send(this.#store.post(id)!, before === 'failed' || before === 'uncertain');
  }

  /** Publica ou reenvia tudo o que falta de um horário. */
  async publishGroup(grp: string): Promise<void> {
    for (const p of this.#store.group(grp)) if (p.igStatus !== 'published' && p.igStatus !== 'publishing') await this.publishNow(p.id);
  }

  /** Preenche hoje e amanhã com fotos da galeria, cada horário com um tema só. */
  fill(now: number) {
    for (const day of [localParts(now).day, localParts(now + DAY).day]) this.#fillDay(day, now);
  }

  #fillDay(day: string, now: number) {
    const free = this.#free(day);
    const plan = this.#store.slots()
      .filter(time => toMs(day, time) > now && !this.#store.isSkipped(day, time))
      .map(time => ({ time, grp: slotGroup(day, time), posts: this.#store.group(slotGroup(day, time)) }))
      // Horário montado à mão fica como a pessoa deixou.
      .filter(s => s.posts.every(p => p.photoId))
      .map(s => ({ time: s.time, grp: s.grp, places: new Set(s.posts.map(p => p.pos)), kind: s.posts[0] ? kind(s.posts[0]) : undefined as string | undefined }));

    const chooseKind = (): string | undefined => {
      const themes = new Map<string, Photo[]>();
      for (const p of free) themes.set(kind(p), [...(themes.get(kind(p)) ?? []), p]);
      const options = [...themes].map(([key, photos]) => {
        const same = plan.filter(s => s.kind === key);
        const promised = same.reduce((n, s) => n + PER_SLOT - s.places.size, 0);
        const left = photos.slice(promised, promised + PER_SLOT);
        const last = left.at(-1)?.lastUsed ?? '';
        const first = !!photos[0].season && !!left.length && !same.length && last <= addDays(day, -SEASON_REST);
        return { key, first, count: left.length, last, today: same.length, r: Math.random() };
      });
      // Na época, a data especial vem na frente. Depois, quem completa as 5; depois o tema parado há mais tempo; depois o que menos saiu no dia.
      options.sort((a, b) => +b.first - +a.first || b.count - a.count || a.last.localeCompare(b.last) || a.today - b.today || a.r - b.r);
      return options[0]?.key;
    };

    // Uma foto por horário a cada volta: com poucas fotos, mais horários recebem alguma.
    for (let pos = 0; pos < PER_SLOT; pos++) for (const s of plan) {
      if (s.places.has(pos)) continue;
      s.kind ??= chooseKind();
      const i = free.findIndex(p => kind(p) === s.kind);
      if (i < 0) continue;
      const [photo] = free.splice(i, 1);
      this.#store.addPost({ id: randomUUID(), grp: s.grp, pos, day, time: s.time, kind: 'slot', image: photo.image, photoId: photo.id, theme: photo.theme, season: photo.season, createdAt: now });
      this.#store.markUsed(photo.id, day);
      s.places.add(pos);
    }
  }

  /** Refaz os próximos horários, como quando chegam fotos novas. Não mexe no que foi montado à mão. */
  replan(now: number) {
    const old = this.#store.autoScheduled().filter(p => p.dueAt > now);
    for (const p of old) this.#store.remove(p.id);
    for (const p of old) this.#store.releasePhoto(p.photoId);
    this.fill(now);
  }

  setSlots(slots: string[], now: number) {
    this.#store.setSlots(slots);
    this.replan(now);
  }

  /** false quando não há outra foto disponível. */
  swap(id: string): boolean {
    const post = this.#store.post(id);
    if (post?.igStatus !== 'scheduled') return false;
    const photo = this.#free(post.day).find(p => kind(p) === kind(post));
    if (!photo || !this.#store.swapPhoto(id, photo)) return false;
    this.#store.markUsed(photo.id, post.day);
    this.#store.releasePhoto(post.photoId);
    this.#drop(post.image);
    return true;
  }

  /** Exclui o post inteiro. O horário fica vazio, porque foi escolha da pessoa. */
  discard(grp: string): boolean {
    const posts = this.#store.group(grp);
    if (!posts.length || posts.some(p => p.igStatus === 'publishing')) return false;
    if (posts[0].kind === 'slot') this.#store.skip(posts[0].day, posts[0].time);
    for (const p of posts) this.#store.remove(p.id);
    for (const p of posts) if (p.igStatus === 'scheduled' || p.igStatus === 'late') this.#store.releasePhoto(p.photoId);
    for (const p of posts) this.#drop(p.image);
    return true;
  }

  setTheme(ids: string[], theme: string, now: number) {
    const name = this.#store.themeName(theme);
    for (const id of ids) this.#store.setTheme(id, name);
    this.replan(now);
  }

  /** "O ano todo" é season vazio. */
  setSeason(ids: string[], season: string, now: number) {
    for (const id of ids) this.#store.setSeason(id, season);
    this.replan(now);
  }

  /** Vendido sai dos próximos posts, mas fica guardado: pode voltar ao estoque. */
  setSold(ids: string[], sold: boolean, now: number) {
    for (const id of ids) {
      this.#store.setSold(id, sold);
      if (!sold) continue;
      for (const p of this.#store.scheduledWith(id)) this.#store.remove(p.id);
      this.#store.releasePhoto(id);
    }
    this.fill(now);
  }

  /** Fotos ainda fora desse dia, das paradas há mais tempo para as mais recentes; empates são sorteados. */
  #free(day: string): Photo[] {
    const used = new Set(this.#store.day(day).map(p => p.photoId));
    const open = new Set(['', ...this.#store.seasons().filter(s => upcoming(s, day).active).map(s => s.id)]);
    return this.#store.photos().filter(p => !p.sold && open.has(p.season) && !used.has(p.id)).map(p => ({ p, r: Math.random() }))
      .sort((a, b) => a.p.lastUsed.localeCompare(b.p.lastUsed) || a.r - b.r).map(x => x.p);
  }

  /** Tira a foto da galeria e dos posts ainda não publicados. */
  removePhoto(id: string) {
    const photo = this.#store.photos().find(p => p.id === id);
    if (!photo) return;
    for (const p of this.#store.scheduledWith(id)) this.#store.remove(p.id);
    this.#store.removePhoto(id);
    this.#drop(photo.image);
  }

  #drop(image: string) { if (!this.#store.imageInUse(image)) this.#removeImage(image); }
  #taken(day: string) { return new Set(this.#store.day(day).filter(p => p.kind === 'slot').map(p => p.time)); }

  async #run(now: number) {
    const changed = new Set<string>();
    // Ficou "publicando" sem ninguém cuidando: o sistema caiu no meio.
    for (const p of this.#store.withStatus('publishing', Number.MAX_SAFE_INTEGER)) {
      if (this.#active.has(p.id)) continue;
      const ref = await this.#publisher.find(p).catch(() => null);
      if (ref) this.#store.setIg(p.id, 'published', ref);
      else this.#store.setIg(p.id, 'uncertain', 'O sistema foi interrompido durante a publicação.');
      changed.add(p.grp);
    }
    for (const p of this.#store.withStatus('scheduled', now)) {
      if (now - p.dueAt > LATE) this.#store.setIg(p.id, 'late');
      else if (this.#store.claim(p.id, ['scheduled'])) await this.#send(p, false);
      else continue;
      changed.add(p.grp);
    }
    // Um aviso por horário, e não um por foto.
    for (const grp of changed) await this.#announce(grp);
    this.fill(now);
    await this.#remind(now);
    await this.#warnLow();
    for (const file of this.#store.purge(now - KEEP)) this.#drop(file);
  }

  async #send(post: Post, checkFirst: boolean) {
    this.#active.add(post.id);
    // Guarda "publicando" antes de chamar a rede: se cair no meio, ninguém repete às cegas.
    await this.#checkpoint();
    const { status, detail } = await this.#attempt(post, checkFirst);
    this.#store.setIg(post.id, status, detail);
    this.#active.delete(post.id);
  }

  async #attempt(post: Post, checkFirst: boolean): Promise<{ status: IgStatus; detail: string }> {
    if (checkFirst) {
      try {
        const ref = await this.#publisher.find(post);
        if (ref) return { status: 'published', detail: ref };
      } catch (e) {
        return { status: 'uncertain', detail: message(e) };
      }
    }
    try {
      return { status: 'published', detail: await this.#publisher.publish(post) };
    } catch (e) {
      if (!(e instanceof UncertainError)) return { status: 'failed', detail: message(e) };
      const ref = await this.#publisher.find(post).catch(() => null);
      return ref ? { status: 'published', detail: ref } : { status: 'uncertain', detail: message(e) };
    }
  }

  async #announce(grp: string) {
    const posts = this.#store.group(grp);
    if (!posts.length) return;
    const worst = (['failed', 'uncertain', 'late', 'published'] as const).find(s => posts.some(p => p.igStatus === s)) ?? 'published';
    const [title, body] = {
      published: ['faltam WhatsApp e Facebook', 'O Instagram já foi. Toque para enviar as fotos aos outros.'],
      failed: ['o Instagram falhou', 'Toque para reenviar. WhatsApp e Facebook também faltam.'],
      uncertain: ['confira o Instagram', 'Não deu para confirmar se todos os stories saíram. Toque para ver.'],
      late: ['passou do horário', 'Ainda quer publicar? Toque para decidir.'],
    }[worst];
    await this.#safeNotify({ title: `Post das ${posts[0].time}: ${title}`, body, group: grp });
  }

  async #remind(now: number) {
    // Amanhã também entra na conta, por causa de horários logo depois da meia-noite.
    for (const day of new Set([localParts(now).day, localParts(now + REMIND).day])) {
      const taken = this.#taken(day);
      for (const time of this.#store.slots()) {
        const wait = toMs(day, time) - now;
        if (wait <= 0 || wait > REMIND || taken.has(time) || this.#store.isSkipped(day, time) || !this.#store.firstReminder(day, time)) continue;
        await this.#safeNotify({ title: `Falta o post das ${time}`, body: 'Faltam fotos na galeria. Toque para resolver.' });
      }
    }
  }

  async #warnLow() {
    const fresh = this.#store.photos().filter(p => !p.lastUsed && !p.sold && !p.season).length;
    const low = fresh <= this.#store.slots().length * PER_SLOT * LOW_DAYS;
    const armed = this.#store.setting('lowArmed') === '1';
    if (low === armed) this.#store.setSetting('lowArmed', low ? '0' : '1');
    if (low && armed) await this.#safeNotify({ title: 'As fotos novas estão acabando', body: 'Hora de abastecer a galeria. Sem fotos novas, as antigas voltam a sair.', group: 'fotos' });
  }

  async #safeNotify(n: Notice) {
    try { await this.#notify(n); } catch (e) { console.error('Aviso não enviado:', message(e)); }
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
