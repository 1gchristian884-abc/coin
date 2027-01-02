'use strict';
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const cors = require('cors');
const { Telegraf } = require('telegraf');
const { Pool } = require('pg');

// ---------- Config (todo por variables de entorno) ----------
const BOT_TOKEN = process.env.BOT_TOKEN;
const DATABASE_URL = process.env.DATABASE_URL;
const WEBAPP_URL = process.env.WEBAPP_URL;
const PUBLIC_URL = process.env.PUBLIC_URL;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const PORT = process.env.PORT || 3000;

for (const [k, v] of Object.entries({ BOT_TOKEN, DATABASE_URL, WEBAPP_URL, PUBLIC_URL, WEBHOOK_SECRET })) {
  if (!v) { console.error(`Falta la variable de entorno ${k}`); process.exit(1); }
}

const pool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
pool.on('error', (e) => console.error('Error en el pool de Postgres:', e.message));
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));
const bot = new Telegraf(BOT_TOKEN);

// ---------- Catálogo ----------
const DAYS = [1, 7, 15, 30, 60];
const SERVERS = {
  basset: { name: 'Basset', daily: 300000, prices: [499, 3499, 6999, 12999, 23999] },
  atlas:  { name: 'Atlas',  daily: 500000, prices: [1343, 4699, 9399, 17499, 31000] },
  zenith: { name: 'Zenith', daily: 750000, prices: [2318, 8100, 16100, 29999, 55000] },
  elite:  { name: 'Elite',  daily: 1000000, prices: [2999, 10500, 20999, 38999, 69999] },
};
const MULTS = { 2: 450, 4: 1200, 6: 2500, 8: 4500, 10: 6800 };
const ENERGY = [
  { amount: 500, stars: 499 }, { amount: 1000, stars: 899 }, { amount: 1500, stars: 1199 },
  { amount: 3000, stars: 2149 }, { amount: 6000, stars: 4099 }, { amount: 12000, stars: 7799 },
];

function resolveItem(itemKey) {
  const [type, a, b] = String(itemKey).split(':');
  if (type === 'srv') {
    const s = SERVERS[a]; const i = DAYS.indexOf(Number(b));
    if (!s || i < 0) return null;
    return { type, title: `Servidor ${s.name} (${b} d)`, stars: s.prices[i], server: a, days: Number(b), reward: s.daily * Number(b) };
  }
  if (type === 'mul') {
    const stars = MULTS[a];
    return stars ? { type, title: `Multiplicador x${a}`, stars, value: Number(a) } : null;
  }
  if (type === 'eng') {
    const p = ENERGY[Number(a)];
    return p ? { type, title: `Batería +${p.amount}`, stars: p.stars, amount: p.amount } : null;
  }
  return null;
}

// ---------- Validación de initData ----------
function validateInitData(initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
  const a = Buffer.from(calc, 'hex'); const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const authDate = Number(params.get('auth_date'));
  if (!authDate || Date.now() / 1000 - authDate > 86400) return null;
  try { return JSON.parse(params.get('user')); } catch { return null; }
}

function auth(req, res, next) {
  const user = validateInitData(req.get('X-Telegram-Init-Data'));
  if (!user) return res.status(401).json({ error: 'unauthorized' });
  req.tgUser = user;
  next();
}

async function ensureUser(user) {
  await pool.query(
    `INSERT INTO users (id, username) VALUES ($1, $2)
     ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username`,
    [user.id, user.username || user.first_name || null]
  );
}

async function creditUser(client, userId, amount, reason, refId = null) {
  if (!Number.isFinite(amount) || amount === 0) {
    throw new Error('creditUser: amount debe ser un número finito no cero');
  }
  if (!reason) throw new Error('creditUser: reason es obligatorio');
  const { rows } = await client.query(
    'UPDATE users SET balance = balance + $1::numeric WHERE id = $2 RETURNING balance',
    [amount, userId]
  );
  if (!rows.length) throw new Error(`creditUser: usuario ${userId} no encontrado`);
  await client.query(
    `INSERT INTO balance_ledger (user_id, amount, reason, ref_id)
     VALUES ($1, $2::numeric, $3, $4)`,
    [userId, amount, reason, refId]
  );
  return Number(rows[0].balance);
}

// ---------- Express ----------
const app = express();
app.use(express.json({ limit: '10kb' }));
app.use(cors());
app.get('/health', (req, res) => res.send('ok'));

app.get('/tonconnect-manifest.json', (req, res) => res.json({
  url: WEBAPP_URL.replace(/\/+$/, ''),
  name: 'VYCH Coin Miner',
  iconUrl: PUBLIC_URL.replace(/\/+$/, '') + '/icon.png',
}));
app.get('/icon.png', (req, res) => res.sendFile(path.join(__dirname, 'icon.png')));

app.get('/api/me', auth, async (req, res) => {
  try {
    await ensureUser(req.tgUser);
    const { rows } = await pool.query(
      `SELECT id, username, balance, multiplier, max_capacity, automine, last_block_at,
              (SELECT COUNT(*) FROM referrals WHERE referrer_id = $1)::int AS referrals,
              (SELECT COUNT(*) FROM payments WHERE user_id = $1)::int AS purchases
       FROM users WHERE id = $1`, [req.tgUser.id]);
    const row = rows[0];
    const user = {
      id: row.id,
      username: row.username,
      balance: Number(row.balance),
      multiplier: row.multiplier,
      max_capacity: row.max_capacity,
      automine: row.automine,
    };
    res.json({
      ...row,
      ...user,
      user,
      lastBlockAt: row.last_block_at ? Math.floor(new Date(row.last_block_at).getTime() / 1000) : 0,
      serverTime: Math.floor(Date.now() / 1000),
    });
  } catch (e) {
    console.error('/api/me falló:', e.message);
    res.status(500).json({ error: 'db_error' });
  }
});

app.post('/api/invoice', auth, async (req, res) => {
  const item = resolveItem(req.body && req.body.itemKey);
  if (!item) return res.status(400).json({ error: 'invalid_item' });
  try {
    await ensureUser(req.tgUser);
    const nonce = crypto.randomBytes(4).toString('hex');
    const payload = `${req.tgUser.id}|${req.body.itemKey}|${nonce}`;
    const invoiceLink = await bot.telegram.createInvoiceLink({
      title: item.title,
      description: `Compra en VYCH Coin Miner: ${item.title}`,
      payload,
      provider_token: '',
      currency: 'XTR',
      prices: [{ label: item.title, amount: item.stars }],
    });
    res.json({ invoiceLink });
  } catch (e) {
    console.error('/api/invoice falló:', e.message);
    res.status(500).json({ error: 'invoice_failed' });
  }
});

// ---------- Bloques ----------
app.post('/api/blocks', auth, async (req, res) => {
  const userId = req.tgUser.id;
  const level = Math.max(1, Math.min(100, Math.floor(Number(req.body && req.body.level) || 1)));
  let client;
  try {
    client = await pool.connect();
    await ensureUser(req.tgUser);
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT multiplier, automine, last_block_at FROM users WHERE id = $1 FOR UPDATE',
      [userId]
    );
    const u = rows[0];
    if (!u) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'user_not_found' });
    }
    const now = new Date();
    if (u.last_block_at && now.getTime() - new Date(u.last_block_at).getTime() < 3000) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error: 'too_fast' });
    }
    const am = u.automine;
    const serverId = am && Number(am.endsAt) > Date.now() ? String(am.serverId) : 'base';
    const reward = 0.5 * u.multiplier;
    const blockResult = await client.query(
      `INSERT INTO blocks (user_id, level, multiplier, server_id, reward, created_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [userId, level, u.multiplier, serverId, reward, now]
    );
    const blockId = blockResult.rows[0].id;
    const balance = await creditUser(client, userId, reward, 'block_mined', String(blockId));
    await client.query('UPDATE users SET last_block_at = $2 WHERE id = $1', [userId, now]);
    await client.query(
      'UPDATE stats SET blocks_total = blocks_total + 1, mined_total = mined_total + $1::numeric WHERE id = 1',
      [reward]
    );
    if (Math.random() < 0.02) {
      await client.query('DELETE FROM blocks WHERE id < (SELECT COALESCE(MAX(id), 0) - 1000 FROM blocks)');
    }
    await client.query('COMMIT');
    res.json({ accepted: 1, block: { id: blockId, reward }, balance });
  } catch (e) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) {
        console.error('POST /api/blocks rollback falló:', rollbackError.message);
      }
    }
    console.error('/api/blocks POST falló:', e.message);
    res.status(500).json({ error: 'db_error' });
  } finally { if (client) client.release(); }
});

app.get('/api/blocks', auth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT level, multiplier, server_id, reward, created_at FROM blocks ORDER BY id DESC LIMIT 25');
    res.json({ blocks: rows });
  } catch (e) {
    console.error('/api/blocks GET falló:', e.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ---------- Stats (global real) ----------
app.get('/api/stats', auth, async (req, res) => {
  try {
    const st = (await pool.query(
      `SELECT (SELECT COUNT(*)::int FROM blocks) AS blocks_total,
              (SELECT COALESCE(SUM(reward),0)::numeric FROM blocks) AS mined_total`
    )).rows[0];
    const miners = (await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n;
    const auto = (await pool.query(`
      SELECT COALESCE(SUM(
        LEAST(1, GREATEST(0, (extract(epoch from now()) * 1000 - (automine->>'startedAt')::numeric)
          / NULLIF((automine->>'endsAt')::numeric - (automine->>'startedAt')::numeric, 0)))
        * (automine->>'rewardTotal')::numeric), 0) AS total
      FROM users WHERE automine IS NOT NULL`)).rows[0].total;
    res.json({ blocksTotal: Number(st.blocks_total), minedTotal: Number(st.mined_total) + Number(auto), miners });
  } catch (e) {
    console.error('/api/stats falló:', e.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ---------- Leaderboard ----------
app.get('/api/leaderboard', auth, async (req, res) => {
  try {
    const me = req.tgUser.id;
    const { rows } = await pool.query(
      `SELECT id, username, balance
       FROM users
       ORDER BY balance DESC
       LIMIT 100`
    );
    const ranked = rows.map((r, i) => ({
      rank: i + 1,
      id: String(r.id),
      username: r.username || 'Miner',
      balance: Number(r.balance),
      isMe: String(r.id) === String(me),
    }));
    if (!ranked.some(x => x.isMe)) {
      const mine = (await pool.query(
        `SELECT COUNT(*)::int AS higher FROM users
         WHERE balance > (SELECT balance FROM users WHERE id = $1)`,
        [me]
      )).rows[0].higher;
      const meRow = (await pool.query(
        'SELECT id, username, balance FROM users WHERE id = $1', [me]
      )).rows[0];
      if (meRow) {
        ranked.push({
          rank: mine + 1,
          id: String(meRow.id),
          username: meRow.username || 'Miner',
          balance: Number(meRow.balance),
          isMe: true,
        });
      }
    }
    res.json({ leaderboard: ranked });
  } catch (e) {
    console.error('/api/leaderboard falló:', e.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ---------- Bot ----------
function parsePayload(payload) {
  const [uid, itemKey] = String(payload).split('|');
  return { uid: Number(uid), itemKey };
}

bot.on('pre_checkout_query', async (ctx) => {
  const q = ctx.preCheckoutQuery;
  const { uid, itemKey } = parsePayload(q.invoice_payload);
  const item = resolveItem(itemKey);
  const ok = item && uid === q.from.id && q.currency === 'XTR' && q.total_amount === item.stars;
  await ctx.answerPreCheckoutQuery(!!ok, ok ? undefined : 'No se pudo validar la compra.');
});

bot.on('successful_payment', async (ctx) => {
  const p = ctx.message.successful_payment;
  const { uid, itemKey } = parsePayload(p.invoice_payload);
  const item = resolveItem(itemKey);
  if (!item || uid !== ctx.from.id || p.total_amount !== item.stars) {
    console.error('Pago inconsistente', p);
    return;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query(
      `INSERT INTO payments (charge_id, user_id, item_key, stars)
       VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING charge_id`,
      [p.telegram_payment_charge_id, uid, itemKey, p.total_amount]);
    if (ins.rowCount) {
      if (item.type === 'srv') {
        const now = Date.now();
        const automine = { serverId: item.server, days: item.days, rewardTotal: item.reward,
          startedAt: now, endsAt: now + item.days * 86400000, paid: 0 };
        await client.query('UPDATE users SET automine = $2 WHERE id = $1', [uid, automine]);
      } else if (item.type === 'mul') {
        await client.query('UPDATE users SET multiplier = $2 WHERE id = $1', [uid, item.value]);
      } else if (item.type === 'eng') {
        await client.query('UPDATE users SET max_capacity = max_capacity + $2 WHERE id = $1', [uid, item.amount]);
      }
    }
    await client.query('COMMIT');
    await ctx.reply('✅ Compra confirmada. Vuelve a la mini app.');
  } catch (e) {
    await client.query('ROLLBACK');
    console.error(e);
  } finally {
    client.release();
  }
});

bot.start(async (ctx) => {
  await ensureUser(ctx.from);
  const m = /^ref_(\d+)$/.exec(ctx.startPayload || '');
  if (m) {
    const referrer = Number(m[1]);
    if (referrer !== ctx.from.id) {
      await pool.query(
        `INSERT INTO referrals (referred_id, referrer_id)
         SELECT $1, $2 WHERE EXISTS (SELECT 1 FROM users WHERE id = $2)
         ON CONFLICT DO NOTHING`, [ctx.from.id, referrer]);
    }
  }
  await ctx.reply('Bienvenido a VYCH Coin Miner ⚡', {
    reply_markup: { inline_keyboard: [[{ text: 'Abrir mini app', web_app: { url: WEBAPP_URL } }]] },
  });
});

// ---------- Arranque con webhook ----------
const hookPath = `/telegram/${WEBHOOK_SECRET}`;
app.use(bot.webhookCallback(hookPath));

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id BIGINT PRIMARY KEY, username TEXT,
  multiplier INT NOT NULL DEFAULT 1, max_capacity INT NOT NULL DEFAULT 600,
  automine JSONB, balance NUMERIC NOT NULL DEFAULT 0,
  last_block_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
ALTER TABLE users ADD COLUMN IF NOT EXISTS balance NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_block_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS payments (
  charge_id TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id),
  item_key TEXT NOT NULL, stars INT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS blocks (
  id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL, level INT NOT NULL, multiplier INT NOT NULL,
  server_id TEXT NOT NULL, reward NUMERIC NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_blocks_user_created_at ON blocks(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS balance_ledger (
  id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id),
  amount NUMERIC NOT NULL, reason TEXT NOT NULL, ref_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_ledger_user_created_at ON balance_ledger(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS stats (
  id INT PRIMARY KEY, blocks_total BIGINT NOT NULL DEFAULT 0, mined_total NUMERIC NOT NULL DEFAULT 0);
INSERT INTO stats (id) VALUES (1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS referrals (
  referred_id BIGINT PRIMARY KEY REFERENCES users(id),
  referrer_id BIGINT NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
`;

async function payAutomine() {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT id, automine FROM users WHERE automine IS NOT NULL FOR UPDATE'
    );
    const now = Date.now();
    for (const row of rows) {
      const job = row.automine;
      const startedAt = Number(job.startedAt);
      const endsAt = Number(job.endsAt);
      const rewardTotal = Number(job.rewardTotal);
      const duration = endsAt - startedAt;
      if (![startedAt, endsAt, rewardTotal].every(Number.isFinite) || duration <= 0 || rewardTotal <= 0) {
        throw new Error(`Automine inválido para usuario ${row.id}`);
      }
      const fraction = Math.max(0, Math.min(1, (now - startedAt) / duration));
      const target = Math.round(Math.min(rewardTotal, rewardTotal * fraction) * 1e8) / 1e8;
      const paid = Math.max(0, Number(job.paid) || 0);
      const amount = Math.max(0, target - paid);
      if (!amount) continue;

      await creditUser(client, row.id, amount, 'automine', `automine:${startedAt}`);
      await client.query(
        `UPDATE users
         SET automine = automine || jsonb_build_object('paid', $2::numeric)
         WHERE id = $1`,
        [row.id, target]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) {
        console.error('automine rollback falló:', rollbackError.message);
      }
    }
    console.error('automine tick falló:', e.message);
  } finally {
    if (client) client.release();
  }
}

app.listen(PORT, async () => {
  console.log(`Servidor activo en el puerto ${PORT}`);
  try {
    await pool.query(SCHEMA);
    console.log('Tablas listas');
    await payAutomine();
    setInterval(payAutomine, 60_000);
  } catch (e) { console.error('Error creando tablas:', e.message); }
  await bot.telegram.setWebhook(`${PUBLIC_URL}${hookPath}`, {
    allowed_updates: ['message', 'pre_checkout_query'],
  });
});