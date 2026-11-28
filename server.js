// lang: JavaScript, file: server.js, target: Node.js 20+, Railway
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { createClient } from 'redis';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { v4 as uuidv4 } from 'uuid';
import { readFileSync } from 'fs';

const app = express();
const { Pool } = pg;

// ── DB ──────────────────────────────
export const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// ── REDIS ───────────────────────────
export const redis = createClient({ url: process.env.REDIS_URL });
redis.on('error', e => console.error('Redis:', e));
await redis.connect();

// ── MIDDLEWARE ──────────────────────
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: '*', credentials: true }));
app.use(express.json());
app.use(rateLimit({ windowMs: 15 * 60 * 1000, max: 200 }));

// ── AUTH MIDDLEWARE ─────────────────
export const auth = async (req, res, next) => {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ')) return res.status(401).json({ error: 'unauthorized' });
  try {
    const p = jwt.verify(h.slice(7), process.env.JWT_SECRET);
    req.userId = p.userId;
    next();
  } catch { res.status(401).json({ error: 'invalid token' }); }
};

// ── REGISTER ────────────────────────
app.post('/api/auth/register', async (req, res) => {
  const { phone, password, referral_code } = req.body;
  if (!phone || !password) return res.status(400).json({ error: 'phone and password required' });
  try {
    const ex = await db.query('SELECT id FROM users WHERE phone=$1', [phone]);
    if (ex.rows.length) return res.status(409).json({ error: 'phone already registered' });

    const hash = await bcrypt.hash(password, 12);
    const myCode = Math.random().toString(36).substring(2, 8).toUpperCase();

    let referredBy = null;
    if (referral_code) {
      const ref = await db.query('SELECT id FROM users WHERE referral_code=$1', [referral_code]);
      if (ref.rows.length) referredBy = ref.rows[0].id;
    }

    const r = await db.query(
      `INSERT INTO users (phone,password_hash,referral_code,referred_by) VALUES ($1,$2,$3,$4) RETURNING id`,
      [phone, hash, myCode, referredBy]
    );
    const userId = r.rows[0].id;
    await db.query('INSERT INTO wallets (user_id) VALUES ($1)', [userId]);

    if (referredBy) {
      await db.query('UPDATE wallets SET bonus_balance=bonus_balance+200 WHERE user_id=$1', [referredBy]);
      await db.query(
        `INSERT INTO transactions (user_id,type,amount,status) VALUES ($1,'referral',200,'completed')`,
        [referredBy]
      );
    }

    const token = jwt.sign({ userId, phone }, process.env.JWT_SECRET, { expiresIn: '7d' });
    const refresh = jwt.sign({ userId }, process.env.JWT_REFRESH, { expiresIn: '30d' });
    await redis.setEx(`refresh:${userId}`, 30 * 86400, refresh);

    res.json({ token, refresh, userId, referral_code: myCode });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── LOGIN ───────────────────────────
app.post('/api/auth/login', async (req, res) => {
  const { phone, password } = req.body;
  try {
    const r = await db.query('SELECT id,password_hash,status FROM users WHERE phone=$1', [phone]);
    if (!r.rows.length) return res.status(401).json({ error: 'invalid credentials' });
    const u = r.rows[0];
    if (u.status === 'banned') return res.status(403).json({ error: 'account banned' });
    const ok = await bcrypt.compare(password, u.password_hash);
    if (!ok) return res.status(401).json({ error: 'invalid credentials' });

    const token = jwt.sign({ userId: u.id, phone }, process.env.JWT_SECRET, { expiresIn: '7d' });
    const refresh = jwt.sign({ userId: u.id }, process.env.JWT_REFRESH, { expiresIn: '30d' });
    await redis.setEx(`refresh:${u.id}`, 30 * 86400, refresh);
    res.json({ token, refresh });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── REFRESH ─────────────────────────
app.post('/api/auth/refresh', async (req, res) => {
  try {
    const p = jwt.verify(req.body.refresh, process.env.JWT_REFRESH);
    const stored = await redis.get(`refresh:${p.userId}`);
    if (stored !== req.body.refresh) return res.status(401).json({ error: 'invalid' });
    const u = await db.query('SELECT phone FROM users WHERE id=$1', [p.userId]);
    const token = jwt.sign({ userId: p.userId, phone: u.rows[0].phone }, process.env.JWT_SECRET, { expiresIn: '7d' });
    res.json({ token });
  } catch { res.status(401).json({ error: 'invalid' }); }
});

// ── WALLET ──────────────────────────
app.get('/api/wallet/balance', auth, async (req, res) => {
  const r = await db.query('SELECT balance,bonus_balance FROM wallets WHERE user_id=$1', [req.userId]);
  res.json(r.rows[0]);
});

app.get('/api/wallet/transactions', auth, async (req, res) => {
  const r = await db.query(
    'SELECT * FROM transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50',
    [req.userId]
  );
  res.json(r.rows);
});

// ── MANUAL DEPOSIT ──────────────────
app.post('/api/payment/manual', auth, async (req, res) => {
  const { amount, gateway, sender_number, txn_id } = req.body;
  if (!amount || amount < 200) return res.status(400).json({ error: 'minimum 200 BDT' });
  if (!sender_number || !txn_id) return res.status(400).json({ error: 'all fields required' });

  const dup = await db.query('SELECT id FROM deposits WHERE gateway_txn_id=$1', [txn_id]);
  if (dup.rows.length) return res.status(409).json({ error: 'txn ID already used' });

  await db.query(
    `INSERT INTO deposits (user_id,amount,gateway,sender_number,gateway_txn_id,status) VALUES ($1,$2,$3,$4,$5,'pending')`,
    [req.userId, amount, gateway, sender_number, txn_id]
  );
  res.json({ success: true, message: 'pending review' });
});

// ── WITHDRAWAL ──────────────────────
app.post('/api/payment/withdraw', auth, async (req, res) => {
  const { amount, gateway, recipient_number } = req.body;
  if (!amount || amount < 500) return res.status(400).json({ error: 'minimum 500 BDT' });

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const w = await client.query('SELECT balance FROM wallets WHERE user_id=$1 FOR UPDATE', [req.userId]);
    const bal = parseFloat(w.rows[0].balance);
    if (bal < amount) throw new Error('insufficient balance');
    const newBal = bal - amount;

    await client.query('UPDATE wallets SET balance=$1 WHERE user_id=$2', [newBal, req.userId]);
    await client.query(
      `INSERT INTO withdrawals (user_id,amount,gateway,recipient_number,status) VALUES ($1,$2,$3,$4,'pending')`,
      [req.userId, amount, gateway, recipient_number]
    );
    await client.query(
      `INSERT INTO transactions (user_id,type,amount,balance_before,balance_after,status) VALUES ($1,'withdraw',$2,$3,$4,'pending')`,
      [req.userId, amount, bal, newBal]
    );
    await client.query('COMMIT');
    res.json({ success: true, new_balance: newBal });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: e.message });
  } finally { client.release(); }
});

// ── GAMES ───────────────────────────
app.get('/api/games', async (req, res) => {
  const { category, search } = req.query;
  let q = 'SELECT * FROM games WHERE is_active=true';
  const p = [];
  if (category) { q += ` AND category=$${p.length+1}`; p.push(category); }
  if (search) { q += ` AND name ILIKE $${p.length+1}`; p.push(`%${search}%`); }
  q += ' ORDER BY sort_order ASC, is_featured DESC';
  const r = await db.query(q, p);
  res.json(r.rows);
});

app.post('/api/game/launch', auth, async (req, res) => {
  const { game_id } = req.body;
  const game = await db.query('SELECT * FROM games WHERE id=$1 AND is_active=true', [game_id]);
  if (!game.rows.length) return res.status(404).json({ error: 'game not found' });

  const sessionToken = uuidv4();
  const session = await db.query(
    `INSERT INTO game_sessions (user_id,game_id,provider,session_token) VALUES ($1,$2,$3,$4) RETURNING id`,
    [req.userId, game_id, game.rows[0].provider, sessionToken]
  );

  await redis.setEx(`session:${sessionToken}`, 86400, JSON.stringify({
    userId: req.userId, gameId: game_id, sessionId: session.rows[0].id
  }));

  const gameUrl = game.rows[0].iframe_url
    ? `${game.rows[0].iframe_url}?token=${sessionToken}`
    : null;

  res.json({ url: gameUrl, session_id: session.rows[0].id, session_token: sessionToken });
});

// ── SEAMLESS WALLET CALLBACKS ───────
app.post('/api/seamless/balance', async (req, res) => {
  const s = await redis.get(`session:${req.body.token}`);
  if (!s) return res.status(401).json({ error: 'invalid session' });
  const { userId } = JSON.parse(s);
  const w = await db.query('SELECT balance FROM wallets WHERE user_id=$1', [userId]);
  res.json({ balance: parseFloat(w.rows[0].balance), currency: 'BDT' });
});

app.post('/api/seamless/debit', async (req, res) => {
  const s = await redis.get(`session:${req.body.token}`);
  if (!s) return res.status(401).json({ error: 'invalid session' });
  const { userId, gameId, sessionId } = JSON.parse(s);
  const { amount } = req.body;

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const w = await client.query('SELECT balance FROM wallets WHERE user_id=$1 FOR UPDATE', [userId]);
    const bal = parseFloat(w.rows[0].balance);
    if (bal < amount) throw new Error('insufficient balance');
    const newBal = bal - amount;
    await client.query('UPDATE wallets SET balance=$1 WHERE user_id=$2', [newBal, userId]);
    await client.query(
      `INSERT INTO transactions (user_id,type,amount,balance_before,balance_after,status) VALUES ($1,'bet',$2,$3,$4,'completed')`,
      [userId, amount, bal, newBal]
    );
    await client.query('COMMIT');
    res.json({ balance: newBal, transaction_id: uuidv4() });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: e.message });
  } finally { client.release(); }
});

app.post('/api/seamless/credit', async (req, res) => {
  const s = await redis.get(`session:${req.body.token}`);
  if (!s) return res.status(401).json({ error: 'invalid session' });
  const { userId } = JSON.parse(s);
  const { amount } = req.body;

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const w = await client.query('SELECT balance FROM wallets WHERE user_id=$1 FOR UPDATE', [userId]);
    const bal = parseFloat(w.rows[0].balance);
    const newBal = bal + amount;
    await client.query('UPDATE wallets SET balance=$1 WHERE user_id=$2', [newBal, userId]);
    await client.query(
      `INSERT INTO transactions (user_id,type,amount,balance_before,balance_after,status) VALUES ($1,'win',$2,$3,$4,'completed')`,
      [userId, amount, bal, newBal]
    );
    await client.query('COMMIT');
    res.json({ balance: newBal, transaction_id: uuidv4() });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

// ── SEED ENDPOINT ───────────────────
app.get('/run-seed', async (req, res) => {
  try {
    const schema = readFileSync('./schema.sql', 'utf8');
    await db.query(schema);
    const hash = await bcrypt.hash('Admin@77BD#2026', 12);
    await db.query(
      `INSERT INTO admins (username,password_hash,role) VALUES ('superadmin',$1,'superadmin') ON CONFLICT (username) DO NOTHING`,
      [hash]
    );
    const games = [
      ['spribe_aviator','Aviator','SPRIBE','crash','https://demo.spribe.io/games/aviator',true,1],
      ['jili_superace','Super Ace','JILI','slot','',true,2],
      ['jili_boxing','Boxing King','JILI','slot','',false,3],
      ['jili_fortune','Fortune Gems','JILI','slot','',false,4],
      ['pp_gates','Gates of Olympus','PP','slot','',false,5],
      ['pp_sweet','Sweet Bonanza','PP','slot','',false,6],
      ['evo_crazytime','Crazy Time','Evolution','live','',true,7],
      ['evo_baccarat','Speed Baccarat','Evolution','live','',false,8],
      ['evo_roulette','Lightning Roulette','Evolution','live','',false,9],
      ['jili_fish','Fish World','JILI','fishing','',false,10],
      ['ka_ocean','Ocean King','KA Gaming','fishing','',false,11],
      ['jili_mega','Mega Fishing','JILI','fishing','',false,12],
    ];
    for (const [id,name,provider,category,iframe_url,is_featured,sort_order] of games) {
      await db.query(
        `INSERT INTO games (id,name,provider,category,iframe_url,is_featured,sort_order,is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,true) ON CONFLICT (id) DO NOTHING`,
        [id,name,provider,category,iframe_url,is_featured,sort_order]
      );
    }
    res.json({ success: true, message: 'Seeded! superadmin / Admin@77BD#2026' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── HEALTH CHECK ────────────────────
app.get('/health', (req, res) => res.json({ status: 'ok', time: new Date() }));

// ── ADMIN ROUTES ────────────────────
import adminRouter from './routes/admin.js';
app.use('/api/admin', adminRouter);

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`77BD API running on :${PORT}`));
