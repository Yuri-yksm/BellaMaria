import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BASE, HttpError, MAX_BODY, createCore, errorReply, type CoreOptions } from './core.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  webmanifest: 'application/manifest+json', png: 'image/png',
};
const FILES = new Set(['index.html', 'app.js', 'art.js', 'style.css', 'sw.js', 'manifest.webmanifest', 'icon.png']);

/** Servidor para testar neste computador. Usa os mesmos cabeçalhos do vercel.json. */
export function createApp(o: CoreOptions): Server {
  const respond = createCore(o);
  const rules = readFile(join(ROOT, 'vercel.json'), 'utf8')
    .then(t => JSON.parse(t).headers.find((h: { source: string }) => h.source.startsWith(BASE)).headers as { key: string; value: string }[]);

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      for (const h of await rules) if (h.key !== 'Strict-Transport-Security') res.setHeader(h.key, h.value);
      if (url.pathname === '/' || url.pathname === BASE) return void res.writeHead(302, { location: `${BASE}/` }).end();
      if (!url.pathname.startsWith(`${BASE}/`)) throw new HttpError(404, 'Não encontrado.');
      const path = url.pathname.slice(BASE.length);
      const name = path === '/' ? 'index.html' : path.slice(1);
      if (FILES.has(name)) {
        const data = await readFile(join(ROOT, 'postagens', name));
        return void res.writeHead(200, { 'content-type': TYPES[name.split('.').pop()!] }).end(data);
      }
      const parts: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BODY) throw new HttpError(413, 'Imagem grande demais.');
        parts.push(c);
      }
      const r = await respond({
        method: req.method ?? 'GET', path, query: url.searchParams, body: Buffer.concat(parts),
        headers: req.headers as Record<string, string | undefined>, ip: req.socket.remoteAddress ?? '',
      });
      res.writeHead(r.status, r.headers).end(r.body);
    } catch (e) {
      const r = errorReply(e);
      res.writeHead(r.status, r.headers).end(r.body);
    }
  });
}
