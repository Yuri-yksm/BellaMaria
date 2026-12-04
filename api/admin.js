const { COUPONS, KEYS, redis, parseRecord } = require('./_lib');

// Staff view: who won what, and how many coupons are left.
// GET  /api/admin?key=ADMIN_KEY            -> list
// POST /api/admin?key=ADMIN_KEY&reset=1    -> erase everything and refill the 10 coupons
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey || req.query.key !== adminKey) {
    return res.status(401).json({ error: 'Senha de administrador incorreta.' });
  }

  try {
    if (req.method === 'POST' && req.query.reset === '1') {
      await redis(['DEL', KEYS.pool, KEYS.winners, KEYS.init, KEYS.devices]);
      await redis(['SADD', KEYS.pool, ...COUPONS.map((c) => c.id)]);
      await redis(['SET', KEYS.init, '1']);
    }

    const flat = (await redis(['HGETALL', KEYS.winners])) || [];
    const winners = [];
    for (let i = 0; i < flat.length; i += 2) {
      const c = parseRecord(flat[i + 1]);
      const cpf = flat[i];
      winners.push({
        cpf: `${cpf.slice(0, 3)}.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-${cpf.slice(9)}`,
        value: c.value, min: c.min, code: c.code, at: c.at,
      });
    }
    winners.sort((a, b) => (a.at || 0) - (b.at || 0));

    const initialized = (await redis(['EXISTS', KEYS.init])) === 1;
    const remaining = initialized ? (await redis(['SMEMBERS', KEYS.pool])) || [] : COUPONS.map((c) => c.id);

    return res.status(200).json({ total: COUPONS.length, remaining: remaining.length, winners });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: err.message });
  }
};
