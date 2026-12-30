import * as webpush from 'web-push';
import type { Store } from './store.ts';
import type { Notice } from './scheduler.ts';

export type Push = { publicKey: string; send(n: Notice): Promise<number> };

export function createPush(store: Store, subject: string): Push {
  let saved = store.setting('vapid');
  if (!saved) {
    saved = JSON.stringify(webpush.generateVAPIDKeys());
    store.setSetting('vapid', saved);
  }
  const keys = JSON.parse(saved) as { publicKey: string; privateKey: string };
  return {
    publicKey: keys.publicKey,
    /** Devolve quantos aparelhos receberam. */
    async send(n) {
      const results = await Promise.all(store.subscriptions().map(async raw => {
        const sub = JSON.parse(raw) as webpush.PushSubscription;
        try {
          await webpush.sendNotification(sub, JSON.stringify(n), {
            vapidDetails: { subject, ...keys }, TTL: 3600, urgency: 'high', timeout: 10_000,
          });
          return 1;
        } catch (e) {
          const code = (e as { statusCode?: number }).statusCode;
          if (code === 404 || code === 410) store.unsubscribe(sub.endpoint);
          else console.error('Aviso não entregue. Código:', code ?? 'sem resposta');
          return 0;
        }
      }));
      return results.reduce<number>((a, b) => a + b, 0);
    },
  };
}
