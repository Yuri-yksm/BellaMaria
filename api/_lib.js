// Shared helpers for the Bella Maria scratch-card API.
// Storage: Upstash Redis (REST API), connected to the Vercel project.

// The 10 coupons of the activation. Each id is one physical coupon.
const COUPONS = [
  { id: '50-1', value: 50, min: 250 },
  { id: '40-1', value: 40, min: 225 },
  { id: '25-1', value: 25, min: 200 },
  { id: '20-1', value: 20, min: 175 },
  { id: '15-1', value: 15, min: 150 },
  { id: '15-2', value: 15, min: 150 },
  { id: '15-3', value: 15, min: 150 },
  { id: '10-1', value: 10, min: 100 },
  { id: '10-2', value: 10, min: 100 },
  { id: '10-3', value: 10, min: 100 },
];

const KEYS = {
  pool: 'bm:pool',       // set of coupon ids still available
  winners: 'bm:winners', // hash cpf -> "couponId|code|timestamp"
  init: 'bm:init',       // flag: pool already seeded
  devices: 'bm:devices', // hash deviceId -> cpf (one coupon per phone)
};

function redisConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Banco de dados não configurado (variáveis do Upstash ausentes).');
  return { url, token };
}

async function redis(command) {
  const { url, token } = redisConfig();
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  });
  const data = await r.json();
  if (data.error) throw new Error(data.error);
  return data.result;
}

function isValidCpf(cpf) {
  const d = String(cpf || '').replace(/\D/g, '');
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  for (let t = 9; t < 11; t++) {
    let sum = 0;
    for (let i = 0; i < t; i++) sum += Number(d[i]) * (t + 1 - i);
    const check = ((sum * 10) % 11) % 10;
    if (check !== Number(d[t])) return false;
  }
  return true;
}

function couponById(id) {
  return COUPONS.find((c) => c.id === id);
}

// "couponId|code|timestamp" -> public coupon object
function parseRecord(rec) {
  const [id, code, ts] = String(rec).split('|');
  const c = couponById(id) || {};
  return { id, value: c.value, min: c.min, code, at: Number(ts) || null };
}

module.exports = { COUPONS, KEYS, redis, isValidCpf, parseRecord };
