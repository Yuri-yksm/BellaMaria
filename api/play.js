const crypto = require('crypto');
const { COUPONS, KEYS, redis, isValidCpf, parseRecord } = require('./_lib');

// Atomic draw, runs inside Redis so two people can never get the same coupon.
// KEYS: pool, winners, init   ARGV: cpf, code, timestamp, randomInt, ...allCouponIds
const DRAW_SCRIPT = `
if redis.call('EXISTS', KEYS[3]) == 0 then
  for i = 5, #ARGV do redis.call('SADD', KEYS[1], ARGV[i]) end
  redis.call('SET', KEYS[3], '1')
end
local existing = redis.call('HGET', KEYS[2], ARGV[1])
if existing then return {'existing', existing} end
local pool = redis.call('SMEMBERS', KEYS[1])
if #pool == 0 then return {'soldout', ''} end
table.sort(pool)
local item = pool[(tonumber(ARGV[4]) % #pool) + 1]
redis.call('SREM', KEYS[1], item)
local rec = item .. '|' .. ARGV[2] .. '|' .. ARGV[3]
redis.call('HSET', KEYS[2], ARGV[1], rec)
return {'new', rec}
`;

function makeCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
  let s = '';
  for (let i = 0; i < 5; i++) s += alphabet[crypto.randomInt(alphabet.length)];
  return s;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  const cpf = String(body.cpf || '').replace(/\D/g, '');
  if (!isValidCpf(cpf)) return res.status(400).json({ error: 'CPF inválido. Confira os números digitados.' });

  try {
    const code = 'BM-' + makeCode();
    const [status, rec] = await redis([
      'EVAL', DRAW_SCRIPT, '3', KEYS.pool, KEYS.winners, KEYS.init,
      cpf, code, String(Date.now()), String(crypto.randomInt(1e9)),
      ...COUPONS.map((c) => c.id),
    ]);

    if (status === 'soldout') {
      return res.status(200).json({ status: 'soldout' });
    }
    const coupon = parseRecord(rec);
    return res.status(200).json({ status, coupon: { value: coupon.value, min: coupon.min, code: coupon.code } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Não foi possível sortear agora. Tente novamente em instantes.' });
  }
};
