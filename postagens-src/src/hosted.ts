import { Store } from './store.ts';
import { SimulatedPublisher, type SimMode } from './publisher.ts';
import { Scheduler } from './scheduler.ts';
import { createPush } from './push.ts';
import { HttpError, MAX_BODY, createCore, errorReply, type Reply } from './core.ts';
import { BusyError, type RemoteState } from './remote.ts';
import type { Files } from './files.ts';
import { checkClock } from './secure.ts';

export type HostedOptions = {
  state: RemoteState; files: Files; site: string; passwordHash: string; totpSecret: string; clockKeys: string[]; now: () => number;
};

/** Cada pedido carrega os dados, trabalha e grava, porque a hospedagem não mantém nada ligado. */
export function createHosted(o: HostedOptions) {
  async function run(dump: string | null, save: (d: string) => Promise<void>, work: (s: Scheduler, core: ReturnType<typeof createCore>) => Promise<Reply>): Promise<Reply> {
    const store = Store.from(dump);
    try {
      const push = createPush(store, o.site);
      const simulator = new SimulatedPublisher();
      simulator.mode = (store.setting('simulate') as SimMode | null) ?? 'ok';
      const trash: string[] = [];
      const scheduler = new Scheduler(store, simulator, async n => { await push.send(n); }, f => { trash.push(f); }, () => save(store.dump()));
      const core = createCore({ store, scheduler, simulator, push, files: o.files, passwordHash: o.passwordHash, totpSecret: o.totpSecret, secure: true, now: o.now });
      const reply = await work(scheduler, core);
      await save(store.dump());
      // Só apaga imagens depois de gravar que ninguém mais usa.
      await Promise.all(trash.map(f => o.files.del(f).catch(() => console.error('Imagem não apagada.'))));
      return reply;
    } finally { store.close(); }
  }

  return async (request: Request): Promise<Response> => {
    let reply: Reply;
    try {
      const url = new URL(request.url);
      const path = url.searchParams.get('rota') ?? '';
      if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) throw new HttpError(413, 'Imagem grande demais.');
      const body = Buffer.from(await request.arrayBuffer());
      if (path === '/api/clock') {
        const ok = request.method === 'POST' && checkClock(request.headers.get('upstash-signature') ?? '', body, `${o.site}/postagens/api/clock`, o.clockKeys, o.now());
        if (!ok) throw new HttpError(401, 'Não autorizado.');
        reply = await o.state.edit((dump, save) => run(dump, save, async s => {
          await s.tick(o.now());
          return { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' };
        }));
      } else {
        const headers = Object.fromEntries(request.headers);
        const r = { method: request.method, path, query: url.searchParams, headers, body, ip: headers['x-real-ip'] ?? '' };
        const reading = request.method === 'GET' && path !== '/api/push/key';
        reply = reading
          ? await run(await o.state.load(), async () => {}, (_s, core) => core(r))
          : await o.state.edit((dump, save) => run(dump, save, (_s, core) => core(r)));
      }
    } catch (e) {
      reply = errorReply(e instanceof BusyError ? new HttpError(503, 'O sistema está ocupado. Tente de novo em instantes.') : e);
    }
    return new Response(typeof reply.body === 'string' ? reply.body : new Uint8Array(reply.body), { status: reply.status, headers: reply.headers });
  };
}
