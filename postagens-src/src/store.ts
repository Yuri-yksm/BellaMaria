import { DatabaseSync } from 'node:sqlite';
import { toMs } from './time.ts';

export type IgStatus = 'scheduled' | 'publishing' | 'published' | 'failed' | 'uncertain' | 'late';
export type NewPost = {
  id: string; day: string; time: string; kind: 'slot' | 'now'; image: string;
  createdAt: number; photoId?: string;
};
export type Photo = { id: string; image: string; source: string; createdAt: number; lastUsed: string };
export type Post = NewPost & {
  photoId: string; dueAt: number; igStatus: IgStatus; igError: string; igRef: string; waSent: boolean; fbSent: boolean;
};
export type Channel = 'whatsapp' | 'facebook';

const TABLES = ['posts', 'photos', 'skipped', 'reminders', 'subscriptions', 'sessions', 'tries', 'settings'];
const DEFAULT_SLOTS = ['08:00', '12:00', '15:30', '18:00', '21:00'];

export class Store {
  #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS posts (
        id TEXT PRIMARY KEY, day TEXT NOT NULL, time TEXT NOT NULL, kind TEXT NOT NULL,
        dueAt INTEGER NOT NULL, image TEXT NOT NULL, createdAt INTEGER NOT NULL, igStatus TEXT NOT NULL DEFAULT 'scheduled',
        igError TEXT NOT NULL DEFAULT '', igRef TEXT NOT NULL DEFAULT '',
        waSent INTEGER NOT NULL DEFAULT 0, fbSent INTEGER NOT NULL DEFAULT 0);
      CREATE UNIQUE INDEX IF NOT EXISTS one_per_slot ON posts(day, time) WHERE kind = 'slot';
      CREATE INDEX IF NOT EXISTS by_due ON posts(igStatus, dueAt);
      CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, image TEXT NOT NULL, source TEXT NOT NULL UNIQUE,
        createdAt INTEGER NOT NULL, lastUsed TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS skipped (day TEXT, time TEXT, PRIMARY KEY(day, time));
      CREATE TABLE IF NOT EXISTS reminders (day TEXT, time TEXT, PRIMARY KEY(day, time));
      CREATE TABLE IF NOT EXISTS subscriptions (endpoint TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tries (who TEXT PRIMARY KEY, n INTEGER NOT NULL, until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('posts') WHERE name = 'photoId'").get())
      this.#db.exec("ALTER TABLE posts ADD COLUMN photoId TEXT NOT NULL DEFAULT ''");
  }

  /** Todo o conteúdo, para guardar fora do programa. */
  dump(): string {
    return JSON.stringify(Object.fromEntries(TABLES.map(t => [t, this.#db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()])));
  }
  static from(dump: string | null): Store {
    const s = new Store(':memory:');
    if (!dump) return s;
    const data = JSON.parse(dump) as Record<string, Record<string, string | number>[]>;
    for (const t of TABLES) for (const row of data[t] ?? []) {
      const cols = Object.keys(row).filter(c => /^\w+$/.test(c));
      s.#db.prepare(`INSERT INTO ${t} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(c => row[c]));
    }
    return s;
  }

  close() { this.#db.close(); }

  setting(key: string): string | null {
    const r = this.#db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return r ? String(r.value) : null;
  }
  setSetting(key: string, value: string) {
    this.#db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
  slots(): string[] { return JSON.parse(this.setting('slots') ?? JSON.stringify(DEFAULT_SLOTS)); }
  setSlots(slots: string[]) { this.setSetting('slots', JSON.stringify([...new Set(slots)].sort())); }

  addPost(p: NewPost) {
    this.#db.prepare(`INSERT INTO posts (id, day, time, kind, dueAt, image, createdAt, photoId)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(p.id, p.day, p.time, p.kind, toMs(p.day, p.time), p.image, p.createdAt, p.photoId ?? '');
  }
  #post(r: Record<string, unknown>): Post {
    return { ...r, waSent: !!r.waSent, fbSent: !!r.fbSent } as Post;
  }
  post(id: string): Post | null {
    const r = this.#db.prepare('SELECT * FROM posts WHERE id = ?').get(id);
    return r ? this.#post(r) : null;
  }
  day(day: string): Post[] {
    return this.#db.prepare('SELECT * FROM posts WHERE day = ? ORDER BY time, createdAt').all(day).map(r => this.#post(r));
  }
  history(): Post[] {
    return this.#db.prepare("SELECT * FROM posts WHERE igStatus <> 'scheduled' ORDER BY dueAt DESC, createdAt DESC").all().map(r => this.#post(r));
  }
  withStatus(status: IgStatus, dueBy: number): Post[] {
    return this.#db.prepare('SELECT * FROM posts WHERE igStatus = ? AND dueAt <= ? ORDER BY dueAt').all(status, dueBy).map(r => this.#post(r));
  }

  /** Reserva o post para publicação. Só um chamador consegue. */
  claim(id: string, from: IgStatus[]): boolean {
    const marks = from.map(() => '?').join(',');
    return this.#db.prepare(`UPDATE posts SET igStatus = 'publishing', igError = '' WHERE id = ? AND igStatus IN (${marks})`)
      .run(id, ...from).changes === 1;
  }
  setIg(id: string, status: IgStatus, detail = '') {
    const col = status === 'published' ? 'igRef' : 'igError';
    this.#db.prepare(`UPDATE posts SET igStatus = ?, ${col} = ? WHERE id = ?`).run(status, detail, id);
  }
  markSent(id: string, channel: Channel, sent: boolean) {
    const col = channel === 'whatsapp' ? 'waSent' : 'fbSent';
    this.#db.prepare(`UPDATE posts SET ${col} = ? WHERE id = ?`).run(sent ? 1 : 0, id);
  }
  /** Não apaga durante a publicação. */
  remove(id: string): boolean {
    return this.#db.prepare("DELETE FROM posts WHERE id = ? AND igStatus <> 'publishing'").run(id).changes === 1;
  }
  purge(before: number): string[] {
    const day = new Date(before).toISOString().slice(0, 10);
    this.#db.prepare('DELETE FROM reminders WHERE day < ?').run(day);
    this.#db.prepare('DELETE FROM skipped WHERE day < ?').run(day);
    return this.#db.prepare("DELETE FROM posts WHERE dueAt < ? AND igStatus <> 'publishing' RETURNING image").all(before).map(r => String(r.image));
  }

  /** false se a mesma foto já estava na galeria. */
  addPhoto(p: Omit<Photo, 'lastUsed'>): boolean {
    return this.#db.prepare('INSERT INTO photos (id, image, source, createdAt) VALUES (?, ?, ?, ?) ON CONFLICT(source) DO NOTHING')
      .run(p.id, p.image, p.source, p.createdAt).changes === 1;
  }
  photos(): Photo[] {
    return this.#db.prepare('SELECT * FROM photos ORDER BY createdAt DESC, id').all() as Photo[];
  }
  removePhoto(id: string) { this.#db.prepare('DELETE FROM photos WHERE id = ?').run(id); }
  /** A foto parada há mais tempo e ainda fora desse dia; empates são sorteados. */
  pickPhoto(day: string): Photo | null {
    const r = this.#db.prepare(`SELECT * FROM photos WHERE id NOT IN (SELECT photoId FROM posts WHERE day = ?)
      ORDER BY lastUsed, random() LIMIT 1`).get(day);
    if (!r) return null;
    this.#db.prepare('UPDATE photos SET lastUsed = max(lastUsed, ?) WHERE id = ?').run(day, r.id);
    return r as Photo;
  }
  scheduledWith(photoId: string): Post[] {
    return this.#db.prepare("SELECT * FROM posts WHERE photoId = ? AND igStatus = 'scheduled'").all(photoId).map(r => this.#post(r));
  }
  autoScheduled(): Post[] {
    return this.#db.prepare("SELECT * FROM posts WHERE photoId <> '' AND igStatus = 'scheduled'").all().map(r => this.#post(r));
  }
  swapPhoto(id: string, photo: Photo): boolean {
    return this.#db.prepare("UPDATE posts SET image = ?, photoId = ? WHERE id = ? AND igStatus = 'scheduled'").run(photo.image, photo.id, id).changes === 1;
  }
  imageInUse(image: string): boolean {
    return !!this.#db.prepare('SELECT 1 FROM posts WHERE image = ? UNION ALL SELECT 1 FROM photos WHERE image = ?').get(image, image);
  }
  skip(day: string, time: string) { this.#db.prepare('INSERT OR IGNORE INTO skipped VALUES (?, ?)').run(day, time); }
  isSkipped(day: string, time: string): boolean {
    return !!this.#db.prepare('SELECT 1 FROM skipped WHERE day = ? AND time = ?').get(day, time);
  }

  /** true só na primeira vez. */
  firstReminder(day: string, time: string): boolean {
    return this.#db.prepare('INSERT OR IGNORE INTO reminders VALUES (?, ?)').run(day, time).changes === 1;
  }

  subscriptions(): string[] {
    return this.#db.prepare('SELECT data FROM subscriptions').all().map(r => String(r.data));
  }
  subscribe(endpoint: string, data: string) {
    this.#db.prepare('INSERT INTO subscriptions VALUES (?, ?) ON CONFLICT(endpoint) DO UPDATE SET data = excluded.data').run(endpoint, data);
  }
  unsubscribe(endpoint: string) { this.#db.prepare('DELETE FROM subscriptions WHERE endpoint = ?').run(endpoint); }

  addSession(hash: string, expires: number, now: number) {
    this.#db.prepare('DELETE FROM sessions WHERE expires < ?').run(now);
    this.#db.prepare('INSERT INTO sessions VALUES (?, ?)').run(hash, expires);
  }
  hasSession(hash: string, now: number): boolean {
    return !!this.#db.prepare('SELECT 1 FROM sessions WHERE hash = ? AND expires > ?').get(hash, now);
  }
  removeSession(hash: string) { this.#db.prepare('DELETE FROM sessions WHERE hash = ?').run(hash); }
  clearSessions() { this.#db.exec('DELETE FROM sessions'); }

  tries(who: string, now: number): number {
    this.#db.prepare('DELETE FROM tries WHERE until < ?').run(now);
    return Number(this.#db.prepare('SELECT n FROM tries WHERE who = ?').get(who)?.n ?? 0);
  }
  addTry(who: string, until: number) {
    this.#db.prepare('INSERT INTO tries VALUES (?, 1, ?) ON CONFLICT(who) DO UPDATE SET n = n + 1, until = excluded.until').run(who, until);
  }
  clearTries(who: string) { this.#db.prepare('DELETE FROM tries WHERE who = ?').run(who); }
}
