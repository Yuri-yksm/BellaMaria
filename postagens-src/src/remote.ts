import { randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { open, seal } from './secure.ts';

/** Prefixo próprio: nada aqui toca nas chaves "bm:" da raspadinha. */
const STATE = 'posts:state', LOCK = 'posts:lock';
const LOCK_MS = 75_000;
const SAVE = `if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2]) return 1`;
const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

export class BusyError extends Error {}
export type Redis = (command: (string | number)[]) => Promise<unknown>;

export function upstash(url: string, token: string): Redis {
  return async command => {
    const r = await fetch(url, {
      method: 'POST', body: JSON.stringify(command), signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    });
    const data = await r.json() as { result?: unknown; error?: string };
    if (!r.ok || data.error) throw new Error(`Banco de dados: ${data.error ?? r.status}`);
    return data.result;
  };
}

/** Guarda tudo em um único registro compactado (a cota grátis conta o tráfego) e cifrado. Quem altera pega a vez antes. */
export class RemoteState {
  #redis: Redis;
  #key: Buffer;
  #wait: number;
  constructor(redis: Redis, key: Buffer, wait = 10_000) { this.#redis = redis; this.#key = key; this.#wait = wait; }

  async load(): Promise<string | null> {
    const raw = await this.#redis(['GET', STATE]);
    return typeof raw === 'string' ? gunzipSync(open(this.#key, STATE, Buffer.from(raw, 'base64'))).toString() : null;
  }

  async edit<T>(work: (dump: string | null, save: (dump: string) => Promise<void>) => Promise<T>): Promise<T> {
    const id = randomUUID();
    const limit = Date.now() + this.#wait;
    while (await this.#redis(['SET', LOCK, id, 'NX', 'PX', LOCK_MS]) !== 'OK') {
      if (Date.now() > limit) throw new BusyError('Ocupado');
      await new Promise(r => setTimeout(r, 200 + Math.random() * 200));
    }
    try {
      let last = await this.load();
      return await work(last, async dump => {
        if (dump === last) return;
        const box = seal(this.#key, STATE, gzipSync(dump)).toString('base64');
        if (await this.#redis(['EVAL', SAVE, 2, LOCK, STATE, id, box]) !== 1) throw new Error('A vez de gravar expirou.');
        last = dump;
      });
    } finally {
      await this.#redis(['EVAL', RELEASE, 1, LOCK, id]).catch(() => {});
    }
  }
}
