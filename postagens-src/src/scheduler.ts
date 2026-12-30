import { randomUUID } from 'node:crypto';
import type { IgStatus, Post, Store } from './store.ts';
import { UncertainError, type Publisher } from './publisher.ts';
import { localParts, toMs } from './time.ts';

export type Notice = { title: string; body: string; postId?: string };

const LATE = 30 * 60_000;
const REMIND = 30 * 60_000;
const DAY = 86_400_000;
const KEEP = 90 * DAY;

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

  /** Escolhe fotos da galeria para os horários vazios de hoje e de amanhã. */
  fill(now: number) {
    for (const day of [localParts(now).day, localParts(now + DAY).day]) {
      const taken = this.#taken(day);
      for (const time of this.#store.slots()) {
        if (toMs(day, time) <= now || taken.has(time) || this.#store.isSkipped(day, time)) continue;
        const photo = this.#store.pickPhoto(day);
        if (!photo) break;
        this.#store.addPost({ id: randomUUID(), day, time, kind: 'slot', image: photo.image, photoId: photo.id, createdAt: now });
      }
    }
  }

  /** Muda os horários e refaz o que a galeria já tinha preenchido fora deles. */
  setSlots(slots: string[], now: number) {
    this.#store.setSlots(slots);
    const keep = new Set(slots);
    for (const p of this.#store.autoScheduled()) if (p.dueAt > now && !keep.has(p.time)) this.#store.remove(p.id);
    this.fill(now);
  }

  /** false quando não há outra foto disponível. */
  swap(id: string): boolean {
    const post = this.#store.post(id);
    if (post?.igStatus !== 'scheduled') return false;
    const photo = this.#store.pickPhoto(post.day);
    if (!photo || !this.#store.swapPhoto(id, photo)) return false;
    this.#drop(post.image);
    return true;
  }

  /** Exclui um post. O horário fica vazio, porque foi escolha da pessoa. */
  discard(id: string): boolean {
    const post = this.#store.post(id);
    if (!post || !this.#store.remove(id)) return false;
    if (post.kind === 'slot') this.#store.skip(post.day, post.time);
    this.#drop(post.image);
    return true;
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
    // Ficou "publicando" sem ninguém cuidando: o sistema caiu no meio.
    for (const p of this.#store.withStatus('publishing', Number.MAX_SAFE_INTEGER)) {
      if (this.#active.has(p.id)) continue;
      const ref = await this.#publisher.find(p).catch(() => null);
      if (ref) this.#store.setIg(p.id, 'published', ref);
      else this.#store.setIg(p.id, 'uncertain', 'O sistema foi interrompido durante a publicação.');
      await this.#announce(p.id);
    }
    for (const p of this.#store.withStatus('scheduled', now)) {
      if (now - p.dueAt > LATE) this.#store.setIg(p.id, 'late');
      else if (this.#store.claim(p.id, ['scheduled'])) await this.#send(p, false);
      else continue;
      await this.#announce(p.id);
    }
    this.fill(now);
    await this.#remind(now);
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

  async #announce(id: string) {
    const p = this.#store.post(id);
    if (!p) return;
    const [title, body] = {
      published: ['faltam WhatsApp e Facebook', 'O Instagram já foi. Toque para enviar os outros.'],
      failed: ['o Instagram falhou', 'Toque para reenviar. WhatsApp e Facebook também faltam.'],
      uncertain: ['confira o Instagram', 'Não deu para confirmar se o story saiu. Toque para ver.'],
      late: ['passou do horário', 'Ainda quer publicar? Toque para decidir.'],
      scheduled: ['programado', ''],
      publishing: ['publicando', ''],
    }[p.igStatus];
    await this.#safeNotify({ title: `Post das ${p.time}: ${title}`, body, postId: id });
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

  async #safeNotify(n: Notice) {
    try { await this.#notify(n); } catch (e) { console.error('Aviso não enviado:', message(e)); }
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
