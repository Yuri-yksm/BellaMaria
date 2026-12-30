import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from './store.ts';
import { SimulatedPublisher, type SimMode } from './publisher.ts';
import { Scheduler } from './scheduler.ts';
import { createPush } from './push.ts';
import { createApp } from './server.ts';
import { DiskFiles } from './files.ts';
import { hashPassword } from './secure.ts';

const password = process.env.APP_PASSWORD;
if (!password) throw new Error('Defina APP_PASSWORD.');
const port = Number(process.env.PORT ?? 3210);
const dataDir = process.env.DATA_DIR ?? join(import.meta.dirname, '..', 'data');
mkdirSync(join(dataDir, 'media'), { recursive: true });

const store = new Store(join(dataDir, 'loja.db'));
const files = new DiskFiles(join(dataDir, 'media'));
const push = createPush(store, 'https://bella-maria.vercel.app');
const simulator = new SimulatedPublisher();
simulator.mode = (store.setting('simulate') as SimMode | null) ?? 'ok';
const scheduler = new Scheduler(store, simulator, async n => { await push.send(n); },
  f => { files.del(f).catch(e => console.error('Imagem não apagada:', e.message)); });

const tick = () => scheduler.tick(Date.now()).catch(e => console.error('Erro no relógio:', e));
tick();
setInterval(tick, 15_000);

createApp({ store, scheduler, simulator, push, files, passwordHash: hashPassword(password), totpSecret: process.env.APP_TOTP || null, secure: false, now: Date.now })
  .listen(port, '127.0.0.1', () => console.log(`Modo de teste em http://localhost:${port}`));
