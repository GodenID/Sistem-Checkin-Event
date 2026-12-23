import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// cleanup leftover sqlite files (old storage)
for (const p of [
  path.resolve(__dirname, '../data/app.db'),
  path.resolve(__dirname, '../data/app.db-wal'),
  path.resolve(__dirname, '../data/app.db-shm'),
]) {
  try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
}
const DIST_DIR = path.resolve(__dirname, '../dist');
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const pool = new Pool({ connectionString: DATABASE_URL });

const DEFAULT_ADMIN = {
  username: 'admin',
  salt: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
  passwordHash: 'bed20c60f26f0c0b31c3949e67182550f289a11bc74436d4e4e73fe2546e6d43',
  role: 'admin',
  name: 'Administrator',
  gate: '',
};

const DEFAULT_EVENT = {
  name: 'ULI - Family Gathering 2027',
  date: '',
  time: '',
  venue: '',
  mapUrl: '',
  contactName: '',
  contactPhone: '',
  announcement: '',
  rundown: '',
  displayBg: '',
  successSound: '',
};

function nowIso() { return new Date().toISOString(); }

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      username TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      gate TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS families (
      nik TEXT PRIMARY KEY,
      nama_karyawan TEXT NOT NULL,
      department TEXT NOT NULL DEFAULT '',
      total_keluarga INTEGER NOT NULL,
      registration_id TEXT NOT NULL DEFAULT '',
      qr_token TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS attendance (
      nik TEXT PRIMARY KEY REFERENCES families(nik) ON DELETE CASCADE,
      time TEXT NOT NULL,
      by_username TEXT NOT NULL DEFAULT '',
      by_name TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      count INTEGER NOT NULL,
      table_no TEXT NOT NULL DEFAULT '',
      souvenir BOOLEAN NOT NULL DEFAULT FALSE,
      gate TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS logs (
      id BIGSERIAL PRIMARY KEY,
      time TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT NOT NULL,
      actor TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      role TEXT NOT NULL,
      name TEXT NOT NULL,
      gate TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);

  // migration: add gate column if missing (for older schema)
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS gate TEXT NOT NULL DEFAULT ''`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS gate TEXT NOT NULL DEFAULT ''`);
  await pool.query(`ALTER TABLE attendance ADD COLUMN IF NOT EXISTS gate TEXT NOT NULL DEFAULT ''`);
  await pool.query(`ALTER TABLE attendance ADD COLUMN IF NOT EXISTS by_name TEXT NOT NULL DEFAULT ''`);

  const usersCount = await pool.query('SELECT COUNT(*)::int AS c FROM users');
  if (usersCount.rows[0].c === 0) {
    await pool.query(
      `INSERT INTO users(username,name,role,salt,password_hash,gate) VALUES($1,$2,$3,$4,$5,$6)`,
      [DEFAULT_ADMIN.username, DEFAULT_ADMIN.name, DEFAULT_ADMIN.role, DEFAULT_ADMIN.salt, DEFAULT_ADMIN.passwordHash, '']
    );
  }
  const ev = await getSetting('event', null);
  if (!ev) await setSetting('event', { ...DEFAULT_EVENT });
}

async function getSetting(key, fallback) {
  const r = await pool.query('SELECT value FROM app_settings WHERE key=$1', [key]);
  if (!r.rows[0]) return fallback;
  return r.rows[0].value;
}
async function setSetting(key, value) {
  await pool.query(
    `INSERT INTO app_settings(key,value) VALUES($1,$2::jsonb)
     ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
    [key, JSON.stringify(value)]
  );
}

function json(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(payload);
}
function notFound(res) { json(res, 404, { error: 'Not found' }); }
function bad(res, msg = 'Bad request') { json(res, 400, { error: msg }); }
function unauthorized(res) { json(res, 401, { error: 'Unauthorized' }); }
function forbidden(res) { json(res, 403, { error: 'Forbidden' }); }

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return null; }
}

function getToken(req) {
  const h = req.headers['authorization'] || '';
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  return '';
}

async function getSession(req) {
  const token = getToken(req);
  if (!token) return null;
  const r = await pool.query('SELECT token, username, role, name, gate, created_at FROM sessions WHERE token=$1', [token]);
  return r.rows[0] || null;
}
async function requireRole(req, res, roles) {
  const session = await getSession(req);
  if (!session) { unauthorized(res); return null; }
  if (roles && !roles.includes(session.role)) { forbidden(res); return null; }
  return session;
}

function sha256Hex(input) { return crypto.createHash('sha256').update(String(input)).digest('hex'); }
function timingSafeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (aa.length !== bb.length) return false;
  return crypto.timingSafeEqual(aa, bb);
}

function normalizeNik(nik) { return String(nik || '').replace(/\s+/g, '').trim(); }

function sanitizeFamilies(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const nik = normalizeNik(item?.nik);
    const namaKaryawan = String(item?.namaKaryawan || '').replace(/\|/g, ' ').trim();
    const department = String(item?.department || item?.departemen || '').trim();
    const totalKeluarga = Number(item?.totalKeluarga);
    const registrationId = String(item?.registrationId || item?.registrationID || item?.regId || item?.['Registration ID'] || item?.['registration id'] || '').trim();
    const qrToken = String(item?.qrToken || item?.qr_token || item?.qrCode || item?.['QR Code'] || item?.['QR Token'] || item?.['qr code'] || item?.['qr token'] || item?.token || '').trim();
    if (!nik || !namaKaryawan || !Number.isFinite(totalKeluarga) || totalKeluarga < 1) continue;
    if (seen.has(nik)) continue;
    seen.add(nik);
    out.push({ nik, namaKaryawan, department, totalKeluarga: Math.floor(totalKeluarga), registrationId, qrToken });
  }
  return out;
}

function sanitizeUsers(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const username = String(item?.username || '').trim().toLowerCase();
    const role = ['admin', 'petugas', 'viewer'].includes(item?.role) ? item.role : 'viewer';
    const name = String(item?.name || '').trim() || username;
    const gate = String(item?.gate || '').trim();
    if (!username) continue;
    const salt = String(item?.salt || '');
    const passwordHash = String(item?.passwordHash || item?.password_hash || '');
    if (!salt || !passwordHash) continue;
    if (seen.has(username)) continue;
    seen.add(username);
    out.push({ username, role, name, salt, passwordHash, gate: role === 'petugas' ? gate : '' });
  }
  return out;
}

async function getFamilies() {
  const r = await pool.query('SELECT nik, nama_karyawan, department, total_keluarga, registration_id, qr_token FROM families ORDER BY nama_karyawan ASC');
  return r.rows.map((row) => {
    const out = { nik: row.nik, namaKaryawan: row.nama_karyawan, department: row.department || '', totalKeluarga: row.total_keluarga };
    if (row.registration_id) out.registrationId = row.registration_id;
    if (row.qr_token) out.qrToken = row.qr_token;
    return out;
  });
}

async function getAttendanceMap() {
  const r = await pool.query('SELECT nik, time, by_username, by_name, source, count, table_no, souvenir, gate FROM attendance');
  const map = {};
  for (const row of r.rows) {
    map[row.nik] = {
      time: row.time,
      by: row.by_username || '',
      byName: row.by_name || '',
      source: row.source || '',
      count: row.count,
      table: row.table_no || '',
      souvenir: Boolean(row.souvenir),
      gate: row.gate || '',
    };
  }
  return map;
}

async function getUsers() {
  const r = await pool.query('SELECT username,name,role,salt,password_hash,gate FROM users ORDER BY username ASC');
  return r.rows.map((u) => ({ username: u.username, name: u.name, role: u.role, salt: u.salt, passwordHash: u.password_hash, gate: u.gate || '' }));
}

async function getLogs() {
  const r = await pool.query('SELECT time,action,detail,actor FROM logs ORDER BY id DESC LIMIT 200');
  return r.rows;
}

async function addLog(action, detail, actor) {
  await pool.query('INSERT INTO logs(time,action,detail,actor) VALUES($1,$2,$3,$4)', [nowIso(), action, detail, actor || 'Sistem']);
}

async function publicState() {
  return { families: await getFamilies(), attendance: await getAttendanceMap(), event: await getSetting('event', { ...DEFAULT_EVENT }) };
}

async function adminState() {
  return { families: await getFamilies(), attendance: await getAttendanceMap(), event: await getSetting('event', { ...DEFAULT_EVENT }), logs: await getLogs(), users: await getUsers() };
}

const sseClients = new Set();
function sseSend(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch {}
  }
}

function serveStatic(req, res, urlPath) {
  let reqPath = urlPath;
  if (reqPath === '/') reqPath = '/index.html';
  const safe = path.normalize(reqPath).replace(/^([.][.][/\\])+/, '');
  let filePath = path.join(DIST_DIR, safe);
  if (!filePath.startsWith(DIST_DIR)) { notFound(res); return; }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, 'index.html');
  }
  if (!fs.existsSync(filePath)) { notFound(res); return; }
  const ext = path.extname(filePath).toLowerCase();
  const types = { '.html':'text/html; charset=utf-8','.js':'application/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webmanifest':'application/manifest+json','.ico':'image/x-icon' };
  const data = fs.readFileSync(filePath);
  const noCache = ext === '.html' || path.basename(filePath) === 'sw.js' || path.basename(filePath) === 'manifest.webmanifest';
  res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': noCache ? 'no-cache, no-store, must-revalidate' : 'public, max-age=31536000, immutable' });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;
  try {
    if (req.method === 'GET' && pathname === '/api/health') return json(res, 200, { ok: true, time: nowIso() });

    if (req.method === 'GET' && pathname === '/api/public/bootstrap') return json(res, 200, await publicState());

    if (req.method === 'GET' && pathname === '/api/admin/bootstrap') {
      const session = await requireRole(req, res, ['admin', 'petugas', 'viewer']);
      if (!session) return;
      return json(res, 200, { ...(await adminState()), session: { username: session.username, role: session.role, name: session.name, gate: session.gate || '' } });
    }

    if (req.method === 'POST' && pathname === '/api/login') {
      const body = await readBody(req);
      if (!body) return bad(res, 'Invalid JSON');
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      const r = await pool.query('SELECT username,name,role,salt,password_hash,gate FROM users WHERE username=$1', [username]);
      const found = r.rows[0];
      if (!found) return json(res, 401, { error: 'Username atau password salah.' });
      const hash = sha256Hex(`${found.salt}:${password}`);
      if (!timingSafeEqual(hash, String(found.password_hash || ''))) return json(res, 401, { error: 'Username atau password salah.' });
      const token = crypto.randomBytes(24).toString('hex');
      await pool.query('INSERT INTO sessions(token,username,role,name,gate,created_at) VALUES($1,$2,$3,$4,$5,$6)', [token, found.username, found.role, found.name, found.gate || '', nowIso()]);
      await addLog('Login', `${found.name} (${found.username}) login sebagai ${found.role}${found.gate ? ` (Gate ${found.gate})` : ''}.`, `${found.name} (${found.role})`);
      return json(res, 200, { token, session: { username: found.username, role: found.role, name: found.name, gate: found.gate || '' } });
    }

    if (req.method === 'POST' && pathname === '/api/logout') {
      const token = getToken(req);
      if (token) await pool.query('DELETE FROM sessions WHERE token=$1', [token]);
      return json(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/events/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
      res.write(`event: hello\ndata: ${JSON.stringify({ time: nowIso() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (req.method === 'PUT' && pathname === '/api/event') {
      const session = await requireRole(req, res, ['admin']);
      if (!session) return;
      const body = await readBody(req);
      if (!body) return bad(res, 'Invalid JSON');
      const clean = {};
      for (const key of Object.keys(DEFAULT_EVENT)) clean[key] = typeof body[key] === 'string' ? body[key].trim() : DEFAULT_EVENT[key];
      if (!clean.name) clean.name = DEFAULT_EVENT.name;
      await setSetting('event', clean);
      await addLog('Pengaturan acara', `Informasi acara diperbarui (${clean.name}).`, `${session.name} (${session.role})`);
      sseSend('event', { event: clean });
      return json(res, 200, { event: clean });
    }

    if (req.method === 'PUT' && pathname === '/api/families') {
      const session = await requireRole(req, res, ['admin']);
      if (!session) return;
      const body = await readBody(req);
      if (!body || !Array.isArray(body.families)) return bad(res, 'families harus array');
      const clean = sanitizeFamilies(body.families);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM families');
        for (const f of clean) {
          await client.query(
            `INSERT INTO families(nik,nama_karyawan,department,total_keluarga,registration_id,qr_token)
             VALUES($1,$2,$3,$4,$5,$6)`,
            [f.nik, f.namaKaryawan, f.department || '', f.totalKeluarga, f.registrationId || '', f.qrToken || '']
          );
        }
        // remove attendance for missing families
        if (clean.length > 0) {
          const niks = clean.map((f) => f.nik);
          await client.query(`DELETE FROM attendance WHERE NOT (nik = ANY($1::text[]))`, [niks]);
        } else {
          await client.query('DELETE FROM attendance');
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
      await addLog('Import/simpan data', `Data peserta disimpan (${clean.length} keluarga).`, `${session.name} (${session.role})`);
      sseSend('state', { type: 'families' });
      return json(res, 200, { families: await getFamilies(), attendance: await getAttendanceMap() });
    }

    if (req.method === 'POST' && pathname === '/api/checkin') {
      const session = await requireRole(req, res, ['admin', 'petugas']);
      if (!session) return;
      const body = await readBody(req);
      if (!body) return bad(res, 'Invalid JSON');
      const nik = normalizeNik(body.nik);
      const source = String(body.source || 'scan');
      // Gate: petugas uses assigned gate (locked). Admin may specify gate.
      const gate = session.role === 'petugas' ? String(session.gate || '').trim() : String(body.gate || session.gate || '').trim();
      if (session.role === 'petugas' && !gate) return bad(res, 'Akun petugas belum di-assign gate oleh admin.');

      const fam = await pool.query('SELECT nik,nama_karyawan,department,total_keluarga,registration_id,qr_token FROM families WHERE nik=$1', [nik]);
      const familyRow = fam.rows[0];
      if (!familyRow) return json(res, 404, { error: 'Data keluarga tidak ditemukan.' });
      const family = { nik: familyRow.nik, namaKaryawan: familyRow.nama_karyawan, totalKeluarga: familyRow.total_keluarga, department: familyRow.department || '' };

      const existing = await pool.query('SELECT nik FROM attendance WHERE nik=$1', [family.nik]);
      if (existing.rows[0]) {
        const rec = (await getAttendanceMap())[family.nik];
        return json(res, 409, { error: 'QR ini sudah pernah digunakan.', family, record: rec });
      }
      const record = { time: nowIso(), by: session.username, byName: session.name, source, count: family.totalKeluarga, table: '', souvenir: false, gate };
      await pool.query(
        `INSERT INTO attendance(nik,time,by_username,by_name,source,count,table_no,souvenir,gate)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [family.nik, record.time, record.by, record.byName, record.source, record.count, '', false, gate]
      );
      await addLog('Scan check-in', `${family.namaKaryawan} (${family.nik}) check-in via ${source}${gate ? ` (Gate ${gate})` : ''} oleh ${session.name}.`, `${session.name} (${session.role})`);
      const payload = { nik: family.nik, namaKaryawan: family.namaKaryawan, totalKeluarga: family.totalKeluarga, count: record.count, time: record.time, gate, byName: session.name };
      sseSend('checkin', payload);
      return json(res, 200, { ok: true, family, record, payload });
    }

    if (req.method === 'POST' && pathname === '/api/checkin/reset') {
      const session = await requireRole(req, res, ['admin', 'petugas']);
      if (!session) return;
      const body = await readBody(req);
      const nik = normalizeNik(body?.nik);
      const r = await pool.query('DELETE FROM attendance WHERE nik=$1 RETURNING nik', [nik]);
      if (!r.rows[0]) return json(res, 404, { error: 'Belum check-in.' });
      await addLog('Batalkan kehadiran', `NIK ${nik} dibatalkan.`, `${session.name} (${session.role})`);
      sseSend('state', { type: 'attendance' });
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/checkin/update') {
      const session = await requireRole(req, res, ['admin', 'petugas']);
      if (!session) return;
      const body = await readBody(req);
      const nik = normalizeNik(body?.nik);
      const fam = await pool.query('SELECT total_keluarga FROM families WHERE nik=$1', [nik]);
      const att = await pool.query('SELECT * FROM attendance WHERE nik=$1', [nik]);
      if (!fam.rows[0] || !att.rows[0]) return json(res, 404, { error: 'Data check-in tidak ditemukan.' });
      const total = Number(fam.rows[0].total_keluarga || 0);
      const prev = att.rows[0];
      let count = prev.count;
      let tableNo = prev.table_no || '';
      let souvenir = Boolean(prev.souvenir);
      let gate = prev.gate || '';
      if (body.count !== undefined) {
        const c = Number(body.count);
        if (Number.isFinite(c) && c >= 1) count = Math.min(Math.floor(c), total || Math.floor(c));
      }
      if (body.table !== undefined) tableNo = String(body.table || '').trim();
      if (body.souvenir !== undefined) souvenir = Boolean(body.souvenir);
      // only admin can change gate
      if (body.gate !== undefined && session.role === 'admin') gate = String(body.gate || '').trim();
      await pool.query('UPDATE attendance SET count=$1, table_no=$2, souvenir=$3, gate=$4 WHERE nik=$5', [count, tableNo, souvenir, gate, nik]);
      sseSend('state', { type: 'attendance' });
      return json(res, 200, { ok: true, record: { ...prev, count, table: tableNo, souvenir, gate } });
    }

    if (req.method === 'PUT' && pathname === '/api/attendance') {
      const session = await requireRole(req, res, ['admin']);
      if (!session) return;
      const body = await readBody(req);
      if (!body || typeof body.attendance !== 'object' || Array.isArray(body.attendance)) return bad(res, 'attendance harus object');
      const fam = await getFamilies();
      const famSet = new Set(fam.map(f=>f.nik));
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM attendance');
        for (const [nik, rec] of Object.entries(body.attendance)) {
          const n = normalizeNik(nik);
          if (!famSet.has(n) || !rec || typeof rec !== 'object') continue;
          await client.query(
            `INSERT INTO attendance(nik,time,by_username,by_name,source,count,table_no,souvenir,gate)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (nik) DO NOTHING`,
            [n, String(rec.time || nowIso()), String(rec.by || ''), String(rec.byName || ''), String(rec.source || ''), Number(rec.count || 1), String(rec.table || ''), Boolean(rec.souvenir), String(rec.gate || '')]
          );
        }
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
      sseSend('state', { type: 'attendance' });
      return json(res, 200, { ok: true });
    }

    if (req.method === 'PUT' && pathname === '/api/users') {
      const session = await requireRole(req, res, ['admin']);
      if (!session) return;
      const body = await readBody(req);
      if (!body || !Array.isArray(body.users)) return bad(res, 'users harus array');
      const clean = sanitizeUsers(body.users);
      if (clean.length === 0) return bad(res, 'Minimal 1 akun.');
      if (!clean.some((u) => u.role === 'admin')) return bad(res, 'Harus ada minimal 1 admin.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM users');
        for (const u of clean) {
          await client.query(`INSERT INTO users(username,name,role,salt,password_hash,gate) VALUES($1,$2,$3,$4,$5,$6)`,
            [u.username, u.name, u.role, u.salt, u.passwordHash, u.gate || '']);
        }
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
      await addLog('Update akun', `Daftar akun diperbarui (${clean.length} akun).`, `${session.name} (${session.role})`);
      sseSend('users', { ok: true });
      sseSend('state', { type: 'users' });
      return json(res, 200, { users: (await getUsers()) });
    }

    if (req.method === 'POST' && pathname === '/api/change-password') {
      const session = await requireRole(req, res, ['admin', 'petugas', 'viewer']);
      if (!session) return;
      const body = await readBody(req);
      const current = String(body?.current || '');
      const next = String(body?.next || '');
      if (next.length < 6) return bad(res, 'Password baru minimal 6 karakter.');
      const r = await pool.query('SELECT username,salt,password_hash FROM users WHERE username=$1', [session.username]);
      const u = r.rows[0];
      if (!u) return unauthorized(res);
      const hash = sha256Hex(`${u.salt}:${current}`);
      if (!timingSafeEqual(hash, String(u.password_hash || ''))) return json(res, 401, { error: 'Password saat ini salah.' });
      const salt = crypto.randomBytes(16).toString('hex');
      await pool.query('UPDATE users SET salt=$1,password_hash=$2 WHERE username=$3', [salt, sha256Hex(`${salt}:${next}`), session.username]);
      await addLog('Ganti password', `${session.username} mengganti password.`, `${session.name} (${session.role})`);
      return json(res, 200, { ok: true });
    }

    if (req.method === 'GET') return serveStatic(req, res, pathname);
    return notFound(res);
  } catch (err) {
    console.error(err);
    return json(res, 500, { error: 'Internal server error' });
  }
});

const PORT = Number(process.env.PORT || 3000);
initDb().then(() => {
  server.listen(PORT, '0.0.0.0', () => console.log(`Hadir server listening on :${PORT}`));
}).catch((err) => {
  console.error('Failed to init DB', err);
  process.exit(1);
});
