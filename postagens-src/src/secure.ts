import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest();
const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);
const derive = (key: Buffer, use: string) => Buffer.from(hkdfSync('sha256', key, '', `bella-posts:${use}`, 32));

export function readKey(base64: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== 32) throw new Error('POSTS_KEY precisa ter 32 bytes em base64.');
  return key;
}

/** Cifra e autentica. `name` amarra o conteúdo ao lugar onde ele é guardado. */
export function seal(key: Buffer, name: string, data: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', derive(key, 'dados'), iv).setAAD(Buffer.from(name));
  const body = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
export function open(key: Buffer, name: string, box: Buffer): Buffer {
  const d = createDecipheriv('aes-256-gcm', derive(key, 'dados'), box.subarray(0, 12), { authTagLength: 16 })
    .setAAD(Buffer.from(name)).setAuthTag(box.subarray(12, 28));
  return Buffer.concat([d.update(box.subarray(28)), d.final()]);
}

const COST = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  return `${salt.toString('base64url')}.${scryptSync(password, salt, 32, COST).toString('base64url')}`;
}
export function checkPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split('.');
  if (!salt || !hash) return false;
  return same(scryptSync(password, Buffer.from(salt, 'base64url'), 32, COST), Buffer.from(hash, 'base64url'));
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(data: Buffer): string {
  let bits = '';
  for (const b of data) bits += b.toString(2).padStart(8, '0');
  return bits.match(/.{1,5}/g)!.map(x => B32[parseInt(x.padEnd(5, '0'), 2)]).join('');
}
function unbase32(s: string): Buffer {
  const bits = [...s.toUpperCase().replace(/[^A-Z2-7]/g, '')].map(c => B32.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map(x => parseInt(x, 2)));
}
/** Código de 6 números do aplicativo de senhas (RFC 6238). */
export function totp(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', unbase32(secret)).update(counter).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
/** Devolve o passo usado, para que o mesmo código não valha duas vezes; null se errado. */
export function checkTotp(secret: string, code: string, now: number, lastStep: number): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const current = Math.floor(now / 30_000);
  for (const step of [current - 1, current, current + 1])
    if (step > lastStep && same(Buffer.from(totp(secret, step)), Buffer.from(code))) return step;
  return null;
}

/** Confere a assinatura do relógio (QStash): quem chamou, quando, para onde e com que conteúdo. */
export function checkClock(token: string, body: Buffer, url: string, keys: string[], now: number): boolean {
  const [head, payload, sig] = token.split('.');
  if (!head || !payload || !sig) return false;
  const given = Buffer.from(sig, 'base64url');
  if (!keys.some(k => k && same(createHmac('sha256', k).update(`${head}.${payload}`).digest(), given))) return false;
  try {
    if (JSON.parse(Buffer.from(head, 'base64url').toString()).alg !== 'HS256') return false;
    const c = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const s = now / 1000;
    return c.iss === 'Upstash' && c.sub === url && c.exp > s && c.nbf <= s + 5
      && same(Buffer.from(String(c.body).replace(/=+$/, '')), Buffer.from(sha256(body).toString('base64url')));
  } catch { return false; }
}
