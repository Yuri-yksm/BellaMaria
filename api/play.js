const crypto = require('crypto');
const { COUPONS, KEYS, redis, isValidCpf, parseRecord } = require('./_lib');

// Atomic draw, runs inside Redis so two people can never get the same coupon.
// KEYS: pool, winners, init, devices
// ARGV: cpf, code, timestamp, randomInt, deviceIdA, deviceIdB, ...allCouponIds
//  - same CPF again            -> 'existing' (their coupon)
//  - this phone already played -> 'device'   (the coupon that phone got)
const DRAW_SCRIPT = `
if redis.call('EXISTS', KEYS[3]) == 0 then
  for i = 7, #ARGV do redis.call('SADD', KEYS[1], ARGV[i]) end
  redis.call('SET', KEYS[3], '1')
end
local existing = redis.call('HGET', KEYS[2], ARGV[1])
if existing then return {'existing', existing} end
for d = 5, 6 do
  if ARGV[d] ~= '' then
    local owner = redis.call('HGET', KEYS[4], ARGV[d])
    if owner then return {'device', redis.call('HGET', KEYS[2], owner) or ''} end
  end
end
local pool = redis.call('SMEMBERS', KEYS[1])
if #pool == 0 then return {'soldout', ''} end
table.sort(pool)
local item = pool[(tonumber(ARGV[4]) % #pool) + 1]
redis.call('SREM', KEYS[1], item)
local rec = item .. '|' .. ARGV[2] .. '|' .. ARGV[3]
redis.call('HSET', KEYS[2], ARGV[1], rec)
for d = 5, 6 do
  if ARGV[d] ~= '' then redis.call('HSET', KEYS[4], ARGV[d], ARGV[1]) end
end
return {'new', rec}
`;

function makeCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
  let s = '';
  for (let i = 0; i < 5; i++) s += alphabet[crypto.randomInt(alphabet.length)];
  return s;
}

const ID_RE = /^[A-Za-z0-9-]{16,64}$/;

function readCookie(req, name) {
  const m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : '';
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  const cpf = String(body.cpf || '').replace(/\D/g, '');
  if (!isValidCpf(cpf)) return res.status(400).json({ error: 'CPF inválido. Confira os números digitados.' });

  // Two ids for the same phone: an HttpOnly cookie and one kept by the page itself.
  // Clearing only one of them is not enough to play again.
  let cookieId = readCookie(req, 'bm_dev');
  if (!ID_RE.test(cookieId)) cookieId = crypto.randomUUID();
  const pageId = ID_RE.test(String(body.device || '')) ? String(body.device) : '';
  res.setHeader('Set-Cookie', `bm_dev=${cookieId}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`);

  try {
    const code = 'BM-' + makeCode();
    const [status, rec] = await redis([
      'EVAL', DRAW_SCRIPT, '4', KEYS.pool, KEYS.winners, KEYS.init, KEYS.devices,
      cpf, code, String(Date.now()), String(crypto.randomInt(1e9)),
      cookieId, pageId === cookieId ? '' : pageId,
      ...COUPONS.map((c) => c.id),
    ]);

    if (status === 'soldout') return res.status(200).json({ status: 'soldout' });
    if (status === 'device' && !rec) return res.status(200).json({ status: 'device' });

    const coupon = parseRecord(rec);
    return res.status(200).json({ status, coupon: { value: coupon.value, min: coupon.min, code: coupon.code } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Não foi possível sortear agora. Tente novamente em instantes.' });
  }
};
