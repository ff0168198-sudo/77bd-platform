import express from 'express';
import { db, redis } from '../server.js';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';

const router = express.Router();

const adminAuth = async (req, res, next) => {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ')) return res.status(401).json({ error: 'unauthorized' });
  try {
    const p = jwt.verify(h.slice(7), process.env.ADMIN_JWT_SECRET);
    const a = await db.query('SELECT * FROM admins WHERE id=$1', [p.adminId]);
    if (!a.rows.length) return res.status(401).json({ error: 'invalid admin' });
    req.admin = a.rows[0];
    next();
  } catch { res.status(401).json({ error: 'invalid token' }); }
};

const role = (...roles) => (req, res, next) => {
  if (!roles.includes(req.admin.role)) return res.status(403).json({ error: 'forbidden' });
  next();
};

router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  try {
    const r = await db.query('SELECT * FROM admins WHERE username=$1', [username]);
    if (!r.rows.length) return res.status(401).json({ error: 'invalid credentials' });
    const ok = await bcrypt.compare(password, r.rows[0].password_hash);
    if (!ok) return res.status(401).json({ error: 'invalid credentials' });
    const token = jwt.sign({ adminId: r.rows[0].id, role: r.rows[0].role }, process.env.ADMIN_JWT_SECRET, { expiresIn: '8h' });
    res.json({ token, role: r.rows[0].role, username: r.rows[0].username });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/stats', adminAuth, async (req, res) => {
  const [users, deposits, withdrawals, revenue] = await Promise.all([
    db.query(`SELECT COUNT(*) total, COUNT(*) FILTER (WHERE created_at>NOW()-INTERVAL '24h') today FROM users`),
    db.query(`SELECT COUNT(*) FILTER (WHERE status='pending') pending, COALESCE(SUM(amount) FILTER (WHERE status='completed' AND created_at>NOW()-INTERVAL '24h'),0) today_amount FROM deposits`),
    db.query(`SELECT COUNT(*) FILTER (WHERE status='pending') pending FROM withdrawals`),
    db.query(`SELECT COALESCE(SUM(amount) FILTER (WHERE type='bet'),0)-COALESCE(SUM(amount) FILTER (WHERE type='win'),0) ggr FROM transactions`)
  ]);
  res.json({ users: users.rows[0], deposits: deposits.rows[0], withdrawals: withdrawals.rows[0], revenue: revenue.rows[0] });
});

router.get('/users', adminAuth, async (req, res) => {
  const { page=1, limit=20, search, status } = req.query;
  const offset = (page-1)*limit;
  let q = `SELECT u.id,u.phone,u.username,u.status,u.referral_code,u.created_at,w.balance,w.bonus_balance FROM users u LEFT JOIN wallets w ON w.user_id=u.id WHERE 1=1`;
  const p = [];
  if (search) { q += ` AND (u.phone ILIKE $${p.length+1} OR u.username ILIKE $${p.length+1})`; p.push(`%${search}%`); }
  if (status) { q += ` AND u.status=$${p.length+1}`; p.push(status); }
  q += ` ORDER BY u.created_at DESC LIMIT $${p.length+1} OFFSET $${p.length+2}`;
  p.push(limit, offset);
  const r = await db.query(q, p);
  const c = await db.query('SELECT COUNT(*) FROM users');
  res.json({ users: r.rows, total: c.rows[0].count });
});

router.patch('/users/:id/status', adminAuth, role('admin','superadmin'), async (req, res) => {
  await db.query('UPDATE users SET status=$1,updated_at=NOW() WHERE id=$2', [req.body.status, req.params.id]);
  if (req.body.status === 'banned') await redis.del(`refresh:${req.params.id}`);
  res.json({ success: true });
});

router.post('/users/:id/balance', adminAuth, role('admin','superadmin'), async (req, res) => {
  const { amount, type } = req.body;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const w = await client.query('SELECT balance FROM wallets WHERE user_id=$1 FOR UPDATE', [req.params.id]);
    const bal = parseFloat(w.rows[0].balance);
    const newBal = type === 'credit' ? bal+amount : bal-amount;
    if (newBal < 0) throw new Error('insufficient balance');
    await client.query('UPDATE wallets SET balance=$1 WHERE user_id=$2', [newBal, req.params.id]);
    await client.query(`INSERT INTO transactions (user_id,type,amount,balance_before,balance_after,status) VALUES ($1,$2,$3,$4,$5,'completed')`, [req.params.id,`admin_${type}`,amount,bal,newBal]);
    await client.query('COMMIT');
    res.json({ balance: newBal });
  } catch (e) { await client.query('ROLLBACK'); res.status(400).json({ error: e.message }); }
  finally { client.release(); }
});

router.get('/deposits', adminAuth, async (req, res) => {
  const { status='pending', page=1, limit=20 } = req.query;
  const r = await db.query(`SELECT d.*,u.phone FROM deposits d JOIN users u ON u.id=d.user_id WHERE d.status=$1 ORDER BY d.created_at DESC LIMIT $2 OFFSET $3`, [status, limit, (page-1)*limit]);
  res.json(r.rows);
});

router.patch('/deposits/:id/approve', adminAuth, async (req, res) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const d = await client.query(`SELECT * FROM deposits WHERE id=$1 AND status='pending' FOR UPDATE`, [req.params.id]);
    if (!d.rows.length) return res.status(404).json({ error: 'not found' });
    const { user_id, amount } = d.rows[0];
    const w = await client.query('SELECT balance FROM wallets WHERE user_id=$1 FOR UPDATE', [user_id]);
    const bal = parseFloat(w.rows[0].balance);
    const newBal = bal + parseFloat(amount);
    await client.query('UPDATE wallets SET balance=$1 WHERE user_id=$2', [newBal, user_id]);
    await client.query(`INSERT INTO transactions (user_id,type,amount,balance_before,balance_after,status) VALUES ($1,'deposit',$2,$3,$4,'completed')`, [user_id,amount,bal,newBal]);
    await client.query(`UPDATE deposits SET status='completed',reviewed_by=$1,reviewed_at=NOW() WHERE id=$2`, [req.admin.id,req.params.id]);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (e) { await client.query('ROLLBACK'); res.status(500).json({ error: e.message }); }
  finally { client.release(); }
});

router.patch('/deposits/:id/reject', adminAuth, async (req, res) => {
  await db.query(`UPDATE deposits SET status='failed',reviewed_by=$1,reviewed_at=NOW() WHERE id=$2`, [req.admin.id,req.params.id]);
  res.json({ success: true });
});

router.get('/withdrawals', adminAuth, async (req, res) => {
  const { status='pending', page=1, limit=20 } = req.query;
  const r = await db.query(`SELECT w.*,u.phone FROM withdrawals w JOIN users u ON u.id=w.user_id WHERE w.status=$1 ORDER BY w.created_at DESC LIMIT $2 OFFSET $3`, [status,limit,(page-1)*limit]);
  res.json(r.rows);
});

router.patch('/withdrawals/:id/approve', adminAuth, async (req, res) => {
  await db.query(`UPDATE withdrawals SET status='completed',reviewed_by=$1,reviewed_at=NOW() WHERE id=$2`, [req.admin.id,req.params.id]);
  res.json({ success: true });
});

router.patch('/withdrawals/:id/reject', adminAuth, async (req, res) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const w = await client.query(`SELECT * FROM withdrawals WHERE id=$1 AND status='pending' FOR UPDATE`, [req.params.id]);
    if (!w.rows.length) return res.status(404).json({ error: 'not found' });
    const { user_id, amount } = w.rows[0];
    const wal = await client.query('SELECT balance FROM wallets WHERE user_id=$1 FOR UPDATE', [user_id]);
    const newBal = parseFloat(wal.rows[0].balance) + parseFloat(amount);
    await client.query('UPDATE wallets SET balance=$1 WHERE user_id=$2', [newBal,user_id]);
    await client.query(`UPDATE withdrawals SET status='failed',reviewed_by=$1,reviewed_at=NOW() WHERE id=$2`, [req.admin.id,req.params.id]);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (e) { await client.query('ROLLBACK'); res.status(500).json({ error: e.message }); }
  finally { client.release(); }
});

router.get('/games', adminAuth, async (req, res) => {
  const r = await db.query('SELECT * FROM games ORDER BY sort_order ASC');
  res.json(r.rows);
});

router.post('/games', adminAuth, role('admin','superadmin'), async (req, res) => {
  const { id, name, provider, category, thumbnail_url, iframe_url, is_featured, sort_order } = req.body;
  await db.query(`INSERT INTO games (id,name,provider,category,thumbnail_url,iframe_url,is_featured,sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [id,name,provider,category,thumbnail_url||'',iframe_url||'',is_featured||false,sort_order||0]);
  res.json({ success: true });
});

router.patch('/games/:id', adminAuth, role('admin','superadmin'), async (req, res) => {
  const { is_active, is_featured, sort_order, name, iframe_url } = req.body;
  await db.query(`UPDATE games SET is_active=COALESCE($1,is_active),is_featured=COALESCE($2,is_featured),sort_order=COALESCE($3,sort_order),name=COALESCE($4,name),iframe_url=COALESCE($5,iframe_url) WHERE id=$6`, [is_active,is_featured,sort_order,name,iframe_url,req.params.id]);
  res.json({ success: true });
});

router.get('/reports/revenue', adminAuth, async (req, res) => {
  const r = await db.query(`SELECT DATE(created_at) date, COALESCE(SUM(amount) FILTER (WHERE type='bet'),0) total_bet, COALESCE(SUM(amount) FILTER (WHERE type='win'),0) total_win, COALESCE(SUM(amount) FILTER (WHERE type='bet'),0)-COALESCE(SUM(amount) FILTER (WHERE type='win'),0) ggr, COUNT(DISTINCT user_id) unique_players FROM transactions WHERE created_at>NOW()-INTERVAL '30d' AND type IN ('bet','win') GROUP BY DATE(created_at) ORDER BY date DESC`);
  res.json(r.rows);
});

export default router;
