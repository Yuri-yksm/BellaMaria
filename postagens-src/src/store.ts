import { DatabaseSync } from 'node:sqlite';
import { toMs } from './time.ts';
import { BUILT_IN, type Season } from './seasons.ts';

export type IgStatus = 'scheduled' | 'publishing' | 'published' | 'failed' | 'uncertain' | 'late';
/** Cada linha é um story. Os stories do mesmo horário têm o mesmo `grp`. */
export type NewPost = {
  id: string; grp: string; pos: number; day: string; time: string; kind: 'slot' | 'now'; image: string;
  createdAt: number; photoId?: string; theme?: string; season?: string;
};
export type Photo = { id: string; image: string; source: string; createdAt: number; lastUsed: string; theme: string; season: string; sold: number };
export type Post = NewPost & {
  photoId: string; theme: string; season: string; dueAt: number; igStatus: IgStatus; igError: string; igRef: string; waSent: boolean; fbSent: boolean;
};
export type Channel = 'whatsapp' | 'facebook';

/** Fotos em cada horário. */
export const PER_SLOT = 5;
export const slotGroup = (day: string, time: string) => `h-${day}-${time.replace(':', '')}`;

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
    if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('posts') WHERE name = 'grp'").get())
      this.#db.exec("ALTER TABLE posts ADD COLUMN grp TEXT NOT NULL DEFAULT ''; ALTER TABLE posts ADD COLUMN pos INTEGER NOT NULL DEFAULT 0; UPDATE posts SET grp = id;");
    for (const t of ['posts', 'photos'])
      if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('${t}') WHERE name = 'theme'`).get())
        this.#db.exec(`ALTER TABLE ${t} ADD COLUMN theme TEXT NOT NULL DEFAULT ''`);
    for (const [t, col, type] of [['posts', 'season', "TEXT NOT NULL DEFAULT ''"], ['photos', 'season', "TEXT NOT NULL DEFAULT ''"], ['photos', 'sold', 'INTEGER NOT NULL DEFAULT 0']])
      if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('${t}') WHERE name = '${col}'`).get())
        this.#db.exec(`ALTER TABLE ${t} ADD COLUMN ${col} ${type}`);
    this.#db.exec('DROP INDEX IF EXISTS one_per_slot; CREATE UNIQUE INDEX IF NOT EXISTS one_per_place ON posts(grp, pos);');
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
    this.#db.prepare(`INSERT INTO posts (id, day, time, kind, dueAt, image, createdAt, photoId, grp, pos, theme, season)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(p.id, p.day, p.time, p.kind, toMs(p.day, p.time), p.image, p.createdAt, p.photoId ?? '', p.grp, p.pos, p.theme ?? '', p.season ?? '');
  }
  #post(r: Record<string, unknown>): Post {
    return { ...r, waSent: !!r.waSent, fbSent: !!r.fbSent } as Post;
  }
  post(id: string): Post | null {
    const r = this.#db.prepare('SELECT * FROM posts WHERE id = ?').get(id);
    return r ? this.#post(r) : null;
  }
  day(day: string): Post[] {
    return this.#db.prepare('SELECT * FROM posts WHERE day = ? ORDER BY time, grp, pos').all(day).map(r => this.#post(r));
  }
  group(grp: string): Post[] {
    return this.#db.prepare('SELECT * FROM posts WHERE grp = ? ORDER BY pos').all(grp).map(r => this.#post(r));
  }
  history(): Post[] {
    return this.#db.prepare("SELECT * FROM posts WHERE igStatus <> 'scheduled' ORDER BY dueAt DESC, grp, pos").all().map(r => this.#post(r));
  }
  withStatus(status: IgStatus, dueBy: number): Post[] {
    return this.#db.prepare('SELECT * FROM posts WHERE igStatus = ? AND dueAt <= ? ORDER BY dueAt, pos').all(status, dueBy).map(r => this.#post(r));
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
  markSent(grp: string, channel: Channel, sent: boolean) {
    const col = channel === 'whatsapp' ? 'waSent' : 'fbSent';
    this.#db.prepare(`UPDATE posts SET ${col} = ? WHERE grp = ?`).run(sent ? 1 : 0, grp);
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
  addPhoto(p: Omit<Photo, 'lastUsed' | 'theme' | 'season' | 'sold'> & { theme?: string; season?: string }): boolean {
    return this.#db.prepare('INSERT INTO photos (id, image, source, createdAt, theme, season) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(source) DO NOTHING')
      .run(p.id, p.image, p.source, p.createdAt, p.theme ?? '', p.season ?? '').changes === 1;
  }
  photos(): Photo[] {
    return this.#db.prepare('SELECT * FROM photos ORDER BY createdAt DESC, id').all() as Photo[];
  }
  removePhoto(id: string) { this.#db.prepare('DELETE FROM photos WHERE id = ?').run(id); }
  markUsed(id: string, day: string) { this.#db.prepare('UPDATE photos SET lastUsed = max(lastUsed, ?) WHERE id = ?').run(day, id); }
  /** A foto saiu de um post que não foi publicado: volta a valer como antes. */
  releasePhoto(id: string) {
    this.#db.prepare("UPDATE photos SET lastUsed = coalesce((SELECT max(day) FROM posts WHERE photoId = photos.id), '') WHERE id = ?").run(id);
  }
  setTheme(id: string, theme: string) { this.#db.prepare('UPDATE photos SET theme = ? WHERE id = ?').run(theme, id); }
  setSeason(id: string, season: string) { this.#db.prepare('UPDATE photos SET season = ? WHERE id = ?').run(season, id); }
  setSold(id: string, sold: boolean) { this.#db.prepare('UPDATE photos SET sold = ? WHERE id = ?').run(sold ? 1 : 0, id); }

  /** As datas prontas, com a antecedência que a loja escolheu, e as criadas por ela. */
  seasons(): Season[] {
    const saved: Season[] = JSON.parse(this.setting('seasons') ?? '[]');
    return [...BUILT_IN.map(b => ({ ...b, lead: saved.find(s => s.id === b.id)?.lead ?? b.lead })), ...saved.filter(s => !BUILT_IN.some(b => b.id === s.id))];
  }
  saveSeason(s: Season) { this.setSetting('seasons', JSON.stringify([...this.seasons().filter(x => x.id !== s.id), s])); }
  removeSeason(id: string) { this.setSetting('seasons', JSON.stringify(this.seasons().filter(x => x.id !== id))); }

  /** Usa o nome que já existe quando só mudam acentos ou maiúsculas. */
  themeName(name: string): string {
    const plain = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const known = this.#db.prepare("SELECT DISTINCT theme FROM photos WHERE theme <> ''").all().map(r => String(r.theme));
    return known.find(t => plain(t) === plain(name)) ?? name.replace(/\s+/g, ' ').trim();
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
