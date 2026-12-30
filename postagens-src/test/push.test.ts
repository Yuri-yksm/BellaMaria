import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import * as webpush from 'web-push';
import { Store } from '../src/store.ts';
import { createPush } from '../src/push.ts';

test('mantém a mesma chave e não quebra com aparelho inacessível', async () => {
  const store = new Store(':memory:');
  const push = createPush(store, 'mailto:loja@example.com');
  assert.equal(createPush(store, 'mailto:loja@example.com').publicKey, push.publicKey);
  assert.equal(await push.send({ title: 'x', body: 'y' }), 0);

  const phone = createECDH('prime256v1'); phone.generateKeys();
  const sub = { endpoint: 'https://127.0.0.1:1/x', keys: { p256dh: phone.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') } };
  // A cifragem com as chaves guardadas funciona...
  const keys = JSON.parse(store.setting('vapid')!);
  const d = webpush.generateRequestDetails(sub, 'oi', { vapidDetails: { subject: 'mailto:loja@example.com', ...keys } });
  assert.ok(d.body && d.body.length > 0);
  // ...e a falha de rede não vira erro nem apaga a inscrição.
  store.subscribe(sub.endpoint, JSON.stringify(sub));
  assert.equal(await push.send({ title: 'x', body: 'y' }), 0);
  assert.equal(store.subscriptions().length, 1);
});
