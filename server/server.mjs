import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '../dist');
const DB_PATH = process.env.DB_PATH || path.resolve(__dirname, '../data/app.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  role TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`);

const DEFAULT_ADMIN = {
  username: 'admin',
  salt: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
  passwordHash: 'bed20c60f26f0c0b31c3949e67182550f289a11bc74436d4e4e73fe2546e6d43',
  role: 'admin',
  name: 'Administrator',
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

function getKV(key, fallback) {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}
function setKV(key, value) {
  db.prepare('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
}

function ensureDefaults() {
  if (!getKV('families', null)) setKV('families', []);
  if (!getKV('attendance', null)) setKV('attendance', {});
  if (!getKV('event', null)) setKV('event', { ...DEFAULT_EVENT });
  if (!getKV('logs', null)) setKV('logs', []);
  const users = getKV('users', null);
  if (!Array.isArray(users) || users.length === 0) setKV('users', [DEFAULT_ADMIN]);
}
ensureDefaults();

function json(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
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

function getSession(req) {
  const token = getToken(req);
  if (!token) return null;
  const row = db.prepare('SELECT token, username, role, name, created_at FROM sessions WHERE token = ?').get(token);
  return row || null;
}

function requireRole(req, res, roles) {
  const session = getSession(req);
  if (!session) { unauthorized(res); return null; }
  if (roles && !roles.includes(session.role)) { forbidden(res); return null; }
  return session;
}

function sanitizeUsersForClient(users) {
  return (Array.isArray(users) ? users : []).map((u) => ({
    username: u.username, name: u.name, role: u.role, salt: u.salt, passwordHash: u.passwordHash,
  }));
}

function publicState() {
  return {
    families: getKV('families', []),
    attendance: getKV('attendance', {}),
    event: getKV('event', { ...DEFAULT_EVENT }),
  };
}

function adminState() {
  return {
    families: getKV('families', []),
    attendance: getKV('attendance', {}),
    event: getKV('event', { ...DEFAULT_EVENT }),
    logs: getKV('logs', []),
    users: sanitizeUsersForClient(getKV('users', [DEFAULT_ADMIN])),
  };
}

const sseClients = new Set();
function sseSend(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch {}
  }
}

function addLog(action, detail, actor) {
  const logs = getKV('logs', []);
  logs.unshift({ time: nowIso(), action, detail, actor: actor || 'Sistem' });
  setKV('logs', logs.slice(0, 200));
  return logs[0];
}

function normalizeNik(nik) { return String(nik || '').replace(/\s+/g, '').trim(); }
function findByNik(list, nik) {
  const clean = normalizeNik(nik).toLowerCase();
  if (!clean) return null;
  return list.find((p) => normalizeNik(p.nik).toLowerCase() === clean) || null;
}
function getRecordCount(family, rec) {
  const total = Number(family?.totalKeluarga || 0);
  const aktual = Number(rec?.count);
  if (Number.isFinite(aktual) && aktual >= 1) {
    return total > 0 ? Math.min(Math.floor(aktual), total) : Math.floor(aktual);
  }
  return total;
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
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webmanifest': 'application/manifest+json',
    '.ico': 'image/x-icon',
  };
  const data = fs.readFileSync(filePath);
  res.writeHead(200, {
    'Content-Type': types[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
  });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;

  try {
    if (req.method === 'GET' && pathname === '/api/health') {
      return json(res, 200, { ok: true, time: nowIso() });
    }

    if (req.method === 'GET' && pathname === '/api/public/bootstrap') {
      return json(res, 200, publicState());
    }

    if (req.method === 'GET' && pathname === '/api/admin/bootstrap') {
      const session = requireRole(req, res, ['admin', 'petugas', 'viewer']);
      if (!session) return;
      return json(res, 200, { ...adminState(), session: { username: session.username, role: session.role, name: session.name } });
    }

    if (req.method === 'POST' && pathname === '/api/login') {
      const body = await readBody(req);
      if (!body) return bad(res, 'Invalid JSON');
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      const users = getKV('users', [DEFAULT_ADMIN]);
      const found = (Array.isArray(users) ? users : []).find((u) => u.username === username);
      if (!found) return json(res, 401, { error: 'Username atau password salah.' });
      // password verification done client-side style is not possible here; expect pre-hashed? No.
      // We'll verify using same SHA-256(salt:password) logic.
      const hash = sha256Hex(`${found.salt}:${password}`);
      if (!timingSafeEqual(hash, String(found.passwordHash || ''))) {
        return json(res, 401, { error: 'Username atau password salah.' });
      }
      const token = crypto.randomBytes(24).toString('hex');
      db.prepare('INSERT INTO sessions(token, username, role, name, created_at) VALUES(?,?,?,?,?)')
        .run(token, found.username, found.role, found.name, nowIso());
      addLog('Login', `${found.name} (${found.username}) login sebagai ${found.role}.`, `${found.name} (${found.role})`);
      return json(res, 200, { token, session: { username: found.username, role: found.role, name: found.name } });
    }

    if (req.method === 'POST' && pathname === '/api/logout') {
      const token = getToken(req);
      if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
      return json(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/events/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ time: nowIso() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (req.method === 'PUT' && pathname === '/api/event') {
      const session = requireRole(req, res, ['admin']);
      if (!session) return;
      const body = await readBody(req);
      if (!body) return bad(res, 'Invalid JSON');
      const clean = {};
      for (const key of Object.keys(DEFAULT_EVENT)) {
        clean[key] = typeof body[key] === 'string' ? body[key].trim() : DEFAULT_EVENT[key];
      }
      if (!clean.name) clean.name = DEFAULT_EVENT.name;
      setKV('event', clean);
      addLog('Pengaturan acara', `Informasi acara diperbarui (${clean.name}).`, `${session.name} (${session.role})`);
      sseSend('event', { event: clean });
      return json(res, 200, { event: clean });
    }

    if (req.method === 'PUT' && pathname === '/api/families') {
      const session = requireRole(req, res, ['admin']);
      if (!session) return;
      const body = await readBody(req);
      if (!body || !Array.isArray(body.families)) return bad(res, 'families harus array');
      const clean = sanitizeFamilies(body.families);
      setKV('families', clean);
      // keep attendance for existing only
      const att = getKV('attendance', {});
      const nextAtt = {};
      for (const f of clean) { if (att[f.nik]) nextAtt[f.nik] = att[f.nik]; }
      setKV('attendance', nextAtt);
      addLog('Import/simpan data', `Data peserta disimpan (${clean.length} keluarga).`, `${session.name} (${session.role})`);
      sseSend('state', { type: 'families' });
      return json(res, 200, { families: clean, attendance: nextAtt });
    }

    if (req.method === 'POST' && pathname === '/api/checkin') {
      const session = requireRole(req, res, ['admin', 'petugas']);
      if (!session) return;
      const body = await readBody(req);
      if (!body) return bad(res, 'Invalid JSON');
      const nik = normalizeNik(body.nik);
      const gate = String(body.gate || '').trim();
      const source = String(body.source || 'scan');
      const families = getKV('families', []);
      const family = findByNik(families, nik);
      if (!family) return json(res, 404, { error: 'Data keluarga tidak ditemukan.' });
      const attendance = getKV('attendance', {});
      if (attendance[family.nik]) {
        return json(res, 409, { error: 'QR ini sudah pernah digunakan.', family, record: attendance[family.nik] });
      }
      const record = { time: nowIso(), by: session.username, source, count: family.totalKeluarga, gate };
      attendance[family.nik] = record;
      setKV('attendance', attendance);
      addLog('Scan check-in', `${family.namaKaryawan} (${family.nik}) check-in via ${source}${gate ? ` (Gate ${gate})` : ''}.`, `${session.name} (${session.role})`);
      const payload = { nik: family.nik, namaKaryawan: family.namaKaryawan, totalKeluarga: family.totalKeluarga, count: record.count, time: record.time, gate };
      sseSend('checkin', payload);
      return json(res, 200, { ok: true, family, record, payload });
    }

    if (req.method === 'POST' && pathname === '/api/checkin/reset') {
      const session = requireRole(req, res, ['admin', 'petugas']);
      if (!session) return;
      const body = await readBody(req);
      const nik = normalizeNik(body?.nik);
      const attendance = getKV('attendance', {});
      if (!attendance[nik]) return json(res, 404, { error: 'Belum check-in.' });
      delete attendance[nik];
      setKV('attendance', attendance);
      addLog('Batalkan kehadiran', `NIK ${nik} dibatalkan.`, `${session.name} (${session.role})`);
      sseSend('state', { type: 'attendance' });
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/checkin/update') {
      const session = requireRole(req, res, ['admin', 'petugas']);
      if (!session) return;
      const body = await readBody(req);
      const nik = normalizeNik(body?.nik);
      const attendance = getKV('attendance', {});
      const families = getKV('families', []);
      const family = findByNik(families, nik);
      const rec = attendance[nik];
      if (!family || !rec) return json(res, 404, { error: 'Data check-in tidak ditemukan.' });
      const next = { ...rec };
      if (body.count !== undefined) {
        const c = Number(body.count);
        if (Number.isFinite(c) && c >= 1) next.count = Math.min(Math.floor(c), Number(family.totalKeluarga || c));
      }
      if (body.table !== undefined) next.table = String(body.table || '').trim();
      if (body.souvenir !== undefined) next.souvenir = Boolean(body.souvenir);
      if (body.gate !== undefined) next.gate = String(body.gate || '').trim();
      attendance[nik] = next;
      setKV('attendance', attendance);
      sseSend('state', { type: 'attendance' });
      return json(res, 200, { ok: true, record: next });
    }

    if (req.method === 'PUT' && pathname === '/api/attendance') {
      const session = requireRole(req, res, ['admin', 'petugas']);
      if (!session) return;
      const body = await readBody(req);
      if (!body || typeof body.attendance !== 'object' || Array.isArray(body.attendance)) return bad(res, 'attendance harus object');
      setKV('attendance', body.attendance);
      sseSend('state', { type: 'attendance' });
      return json(res, 200, { ok: true });
    }

    if (req.method === 'PUT' && pathname === '/api/users') {
      const session = requireRole(req, res, ['admin']);
      if (!session) return;
      const body = await readBody(req);
      if (!body || !Array.isArray(body.users)) return bad(res, 'users harus array');
      const clean = sanitizeUsers(body.users);
      if (clean.length === 0) return bad(res, 'Minimal 1 akun.');
      if (!clean.some((u) => u.role === 'admin')) return bad(res, 'Harus ada minimal 1 admin.');
      setKV('users', clean);
      addLog('Update akun', `Daftar akun diperbarui (${clean.length} akun).`, `${session.name} (${session.role})`);
      return json(res, 200, { users: sanitizeUsersForClient(clean) });
    }

    if (req.method === 'POST' && pathname === '/api/change-password') {
      const session = requireRole(req, res, ['admin', 'petugas', 'viewer']);
      if (!session) return;
      const body = await readBody(req);
      const current = String(body?.current || '');
      const next = String(body?.next || '');
      if (next.length < 6) return bad(res, 'Password baru minimal 6 karakter.');
      const users = getKV('users', [DEFAULT_ADMIN]);
      const idx = users.findIndex((u) => u.username === session.username);
      if (idx === -1) return unauthorized(res);
      const u = users[idx];
      const hash = sha256Hex(`${u.salt}:${current}`);
      if (!timingSafeEqual(hash, String(u.passwordHash || ''))) return json(res, 401, { error: 'Password saat ini salah.' });
      const salt = crypto.randomBytes(16).toString('hex');
      users[idx] = { ...u, salt, passwordHash: sha256Hex(`${salt}:${next}`) };
      setKV('users', users);
      addLog('Ganti password', `${session.username} mengganti password.`, `${session.name} (${session.role})`);
      return json(res, 200, { ok: true });
    }

    // SPA/static fallback
    if (req.method === 'GET') return serveStatic(req, res, pathname);
    return notFound(res);
  } catch (err) {
    console.error(err);
    return json(res, 500, { error: 'Internal server error' });
  }
});

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}
function timingSafeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (aa.length !== bb.length) return false;
  return crypto.timingSafeEqual(aa, bb);
}

function sanitizeUsers(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const username = String(item?.username || '').trim().toLowerCase();
    const role = ['admin', 'petugas', 'viewer'].includes(item?.role) ? item.role : 'viewer';
    const name = String(item?.name || '').trim() || username;
    if (!username) continue;
    let salt = String(item?.salt || '');
    let passwordHash = String(item?.passwordHash || '');
    if (!salt || !passwordHash) continue; // don't accept plaintext here
    if (seen.has(username)) continue;
    seen.add(username);
    out.push({ username, role, name, salt, passwordHash });
  }
  return out;
}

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
    const row = { nik, namaKaryawan, department, totalKeluarga: Math.floor(totalKeluarga) };
    if (registrationId) row.registrationId = registrationId;
    if (qrToken) row.qrToken = qrToken;
    out.push(row);
  }
  return out;
}

const PORT = Number(process.env.PORT || 3000);
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Hadir server listening on :${PORT}`);
});
