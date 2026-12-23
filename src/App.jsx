import { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'react-qr-code';
import './App.css';
import { DEFAULT_FAMILIES, findByNik, getStats, normalizeNik } from './data/participants';
import { generateSalt, hashPassword, signQrData, verifyPassword, verifyQrData } from './lib/security';
import { api, getApiToken, setApiToken, subscribeEvents } from './lib/api';

const STORAGE_KEY = 'hadir_attendance_family_v1';
const FAMILIES_KEY = 'hadir_families_v1';
const LOG_KEY = 'hadir_admin_log_v1';
const USERS_KEY = 'hadir_users_v1';
const SESSION_KEY = 'hadir_admin_session';
const EVENT_KEY = 'hadir_event_v1';

const ROLE_LABELS = {
  admin: 'Admin',
  petugas: 'Petugas',
  viewer: 'Viewer',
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

// Akun admin awal: password default "lebahganteng" (disimpan sebagai hash, bukan plaintext).
// Segera ganti password setelah login pertama.
const DEFAULT_ADMIN = {
  username: 'admin',
  salt: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
  passwordHash: 'bed20c60f26f0c0b31c3949e67182550f289a11bc74436d4e4e73fe2546e6d43',
  role: 'admin',
  name: 'Administrator',
};

const DEFAULT_USERS = [DEFAULT_ADMIN];

// Hapus cache data lokal lama (sumber data sekarang dari server)
for (const k of [STORAGE_KEY, FAMILIES_KEY, LOG_KEY, USERS_KEY, EVENT_KEY]) {
  try { localStorage.removeItem(k); } catch {}
}

function sanitizeEvent(parsed) {
  const src = parsed && typeof parsed === 'object' ? parsed : {};
  const out = {};
  for (const key of Object.keys(DEFAULT_EVENT)) {
    out[key] = typeof src[key] === 'string' ? src[key].trim() : DEFAULT_EVENT[key];
  }
  if (!out.name) out.name = DEFAULT_EVENT.name;
  return out;
}

function loadEvent() {
  try {
    const raw = localStorage.getItem(EVENT_KEY);
    if (!raw) return { ...DEFAULT_EVENT };
    return sanitizeEvent(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_EVENT };
  }
}

function saveEvent(settings) {
  const clean = sanitizeEvent(settings);
  localStorage.setItem(EVENT_KEY, JSON.stringify(clean));
  window.dispatchEvent(new CustomEvent('hadir:event'));
  api.put('/api/event', clean).catch(() => {});
  return clean;
}

async function syncPublicState() {
  try {
    const data = await api.get('/api/public/bootstrap');
    if (data?.families) {
      localStorage.setItem(FAMILIES_KEY, JSON.stringify(sanitizeFamilies(data.families)));
    }
    if (data?.attendance && typeof data.attendance === 'object') {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data.attendance));
    }
    if (data?.event) {
      localStorage.setItem(EVENT_KEY, JSON.stringify(sanitizeEvent(data.event)));
    }
    window.dispatchEvent(new Event('hadir:sync'));
  } catch {
    // offline/local fallback
  }
}

async function syncAdminState() {
  try {
    const data = await api.get('/api/admin/bootstrap');
    if (data?.families) localStorage.setItem(FAMILIES_KEY, JSON.stringify(sanitizeFamilies(data.families)));
    if (data?.attendance && typeof data.attendance === 'object') localStorage.setItem(STORAGE_KEY, JSON.stringify(data.attendance));
    if (data?.event) localStorage.setItem(EVENT_KEY, JSON.stringify(sanitizeEvent(data.event)));
    if (Array.isArray(data?.logs)) localStorage.setItem(LOG_KEY, JSON.stringify(data.logs));
    if (Array.isArray(data?.users)) localStorage.setItem(USERS_KEY, JSON.stringify(data.users));
    if (data?.session) {
      try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(data.session)); } catch {}
    }
    window.dispatchEvent(new CustomEvent('hadir:sync', { detail: { session: data?.session || null } }));
    return data;
  } catch {
    return null;
  }
}

function useEventSettings() {
  const [event, setEvent] = useState(() => loadEvent());
  useEffect(() => {
    const reload = () => setEvent(loadEvent());
    const onStorage = (e) => { if (e.key === EVENT_KEY) reload(); };
    window.addEventListener('storage', onStorage);
    window.addEventListener('hadir:event', reload);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('hadir:event', reload);
    };
  }, []);
  return event;
}

function getRecordCount(family, rec) {
  const total = Number(family?.totalKeluarga || 0);
  const aktual = Number(rec?.count);
  if (Number.isFinite(aktual) && aktual >= 1) {
    return total > 0 ? Math.min(Math.floor(aktual), total) : Math.floor(aktual);
  }
  return total;
}

function isDefaultAdminCredentials(user) {
  return Boolean(
    user
    && user.username === DEFAULT_ADMIN.username
    && user.salt === DEFAULT_ADMIN.salt
    && user.passwordHash === DEFAULT_ADMIN.passwordHash
  );
}

function loadAttendance() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveAttendance(map) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  if (getApiToken()) {
    api.put('/api/attendance', { attendance: map }).catch(() => {});
  }
}

function normalizeQrToken(value) {
  return String(value || '').trim();
}

function findByQrToken(list, token) {
  const clean = normalizeQrToken(token).toUpperCase();
  if (!clean) return null;
  return list.find((p) => normalizeQrToken(p.qrToken).toUpperCase() === clean) || null;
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
    const qrToken = normalizeQrToken(item?.qrToken || item?.qr_token || item?.qrCode || item?.['QR Code'] || item?.['QR Token'] || item?.['qr code'] || item?.['qr token'] || item?.token);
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

function loadFamilies() {
  try {
    const raw = localStorage.getItem(FAMILIES_KEY);
    if (!raw) return DEFAULT_FAMILIES;
    const parsed = JSON.parse(raw);
    const clean = sanitizeFamilies(parsed);
    return clean;
  } catch {
    return DEFAULT_FAMILIES;
  }
}

function saveFamilies(list) {
  const clean = sanitizeFamilies(list);
  localStorage.setItem(FAMILIES_KEY, JSON.stringify(clean));
  api.put('/api/families', { families: clean }).catch(() => {});
}

function loadLogs() {
  try {
    const raw = localStorage.getItem(LOG_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveLogs(logs) {
  localStorage.setItem(LOG_KEY, JSON.stringify(logs.slice(0, 200)));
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
    if (!salt || !passwordHash) {
      // Migrasi akun lama yang masih menyimpan password plaintext.
      const plain = String(item?.password || '');
      if (!plain) continue;
      salt = generateSalt();
      passwordHash = hashPassword(plain, salt);
    }
    if (seen.has(username)) continue;
    seen.add(username);
    out.push({ username, role, name, salt, passwordHash });
  }
  return out;
}

function loadUsers() {
  try {
    const raw = localStorage.getItem(USERS_KEY);
    if (!raw) return DEFAULT_USERS;
    const parsed = JSON.parse(raw);
    const clean = sanitizeUsers(parsed);
    if (clean.length === 0) return DEFAULT_USERS;
    return clean;
  } catch {
    return DEFAULT_USERS;
  }
}

function saveUsers(users) {
  const clean = sanitizeUsers(users);
  localStorage.setItem(USERS_KEY, JSON.stringify(clean));
  if (getApiToken()) {
    api.put('/api/users', { users: clean }).catch(() => {});
  }
}

function loadSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.username || !parsed?.role) return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveSession(session) {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

function clearSession() {
  sessionStorage.removeItem(SESSION_KEY);
  const token = getApiToken();
  setApiToken('');
  if (token) api.post('/api/logout', {}).catch(() => {});
}

function formatNik(value) {
  return String(value || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 30);
}

function formatTime(iso) {
  try {
    return new Intl.DateTimeFormat('id-ID', {
      dateStyle: 'long',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function buildQrValue(family) {
  const sig = signQrData(family.nik, family.namaKaryawan, family.totalKeluarga);
  return `HADIR|${family.nik}|${family.namaKaryawan}|${family.totalKeluarga}|${sig}`;
}

function getQrValue(family) {
  const token = String(family?.qrToken || '').trim();
  return token || buildQrValue(family);
}

function parseQrPayload(payload) {
  const raw = String(payload || '').trim();
  if (!raw) return null;
  if (raw.startsWith('SUDAH-CHECKIN|')) return { type: 'used', nik: raw.split('|')[1] || '' };
  if (raw.startsWith('HADIR|')) {
    const parts = raw.split('|');
    if (parts.length < 5) return { type: 'invalid' };
    const [, nik = '', nama = '', total = '', sig = ''] = parts;
    if (!nik || !verifyQrData(nik, nama, total, sig)) return { type: 'invalid' };
    return { type: 'hadir', nik, nama, total };
  }
  // fallback: hanya NIK mentah (khusus input manual/scanner USB oleh petugas)
  const nik = normalizeNik(raw);
  if (/^\d{8,16}$/.test(nik)) return { type: 'nik', nik };
  return null;
}

function playSuccessSound() {
  try {
    const custom = loadEvent().successSound;
    if (custom) {
      const audio = new Audio(custom);
      audio.volume = 1;
      const p = audio.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
      return;
    }
  } catch {
    // fallback to synth
  }
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.5]; // C5 E5 G5 C6
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + i * 0.12);
      gain.gain.exponentialRampToValueAtTime(0.18, now + i * 0.12 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.12 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.12);
      osc.stop(now + i * 0.12 + 0.3);
    });
    setTimeout(() => { ctx.close?.(); }, 1200);
  } catch {
    // ignore
  }
}

function playErrorSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.frequency.setValueAtTime(220, now);
    osc.frequency.setValueAtTime(160, now + 0.12);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.08, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.3);
    setTimeout(() => { ctx.close?.(); }, 600);
  } catch {
    // ignore
  }
}

function formatJakartaTime(date, withSeconds = false) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
    hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || '00';
  const hh = get('hour');
  const mm = get('minute');
  const ss = get('second');
  return withSeconds ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`;
}

function IconArrowLeft() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M15 19l-7-7 7-7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function IconQr() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M4 4h6v6H4V4zm10 0h6v6h-6V4zM4 14h6v6H4v-6zm11 0h1v1h-1v-1zm4 0h1v1h-1v-1zm-4 4h1v2h-1v-2zm2-2h2v1h-2v-1zm0 3h1v1h-1v-1zm3-1h1v2h-1v-2zm-1-4h2v2h-1v-1h-1v-1z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
      <path d="M6.5 6.5h1v1h-1v-1zm10 0h1v1h-1v-1zm-10 10h1v1h-1v-1z" fill="currentColor"/>
    </svg>
  );
}

function IconUser() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 12a4 4 0 100-8 4 4 0 000 8zm-7 8a7 7 0 0114 0" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/>
    </svg>
  );
}

function IconLogout() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/>
    </svg>
  );
}

function ParticipantApp() {
  const event = useEventSettings();
  const [families, setFamilies] = useState(() => loadFamilies());
  const [nikInput, setNikInput] = useState('');
  const [sessionNik, setSessionNik] = useState('');
  const [attendance, setAttendance] = useState(() => loadAttendance());
  const [error, setError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [view, setView] = useState('home'); // home | qr
  const [qrZoomOpen, setQrZoomOpen] = useState(false);

  useEffect(() => { syncPublicState(); }, []);

  useEffect(() => {
    const off = subscribeEvents((msg) => {
      if (msg.type === 'checkin' || msg.type === 'state' || msg.type === 'event') syncPublicState();
    });
    const onSync = () => { setFamilies(loadFamilies()); setAttendance(loadAttendance()); };
    window.addEventListener('hadir:sync', onSync);
    return () => { off(); window.removeEventListener('hadir:sync', onSync); };
  }, []);

  useEffect(() => {
    saveAttendance(attendance);
  }, [attendance]);

  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === FAMILIES_KEY) setFamilies(loadFamilies());
      if (e.key === STORAGE_KEY) setAttendance(loadAttendance());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    if (!qrZoomOpen) return;
    const onKey = (e) => {
      if (e.key === 'Escape') setQrZoomOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [qrZoomOpen]);

  const session = useMemo(() => findByNik(families, sessionNik), [families, sessionNik]);
  const stats = useMemo(() => getStats(families, attendance), [families, attendance]);
  const sessionRecord = session ? attendance[session.nik] : null;
  const isPresent = Boolean(sessionRecord);
  const rundownLines = event.rundown.split('\n').map((l) => l.trim()).filter(Boolean);
  const hasEventInfo = Boolean(event.date || event.time || event.venue || event.mapUrl || event.contactName || event.contactPhone || rundownLines.length > 0);

  function handleLogin(e) {
    e.preventDefault();
    setError('');
    const clean = nikInput.replace(/\s+/g, '').trim();
    if (!clean) {
      setError('Masukkan NIK terlebih dahulu.');
      return;
    }
    if (clean.length < 2) {
      setError('NIK/nomor induk karyawan tidak valid.');
      return;
    }
    setIsSubmitting(true);
    window.setTimeout(() => {
      const person = findByNik(families, clean);
      if (!person) {
        setError('NIK tidak ditemukan. Pastikan NIK sesuai data yang terdaftar.');
        setIsSubmitting(false);
        return;
      }
      setSessionNik(person.nik);
      setNikInput('');
      setView('home');
      setIsSubmitting(false);
    }, 300);
  }

  function logout() {
    setSessionNik('');
    setNikInput('');
    setError('');
    setView('home');
  }

  return (
    <div className="app">
      <div className="top-rule" aria-hidden="true" />

      <header className="header">
        <div className="shell header-inner">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true"><span /></span>
            <div className="brand-text">
              <span className="brand-name">Hadir</span>
              <span className="brand-sub">{event.name}</span>
            </div>
          </div>
          {session ? (
            <button type="button" className="icon-btn" onClick={logout} aria-label="Keluar">
              <IconLogout />
            </button>
          ) : null}
        </div>
      </header>

      <main className="main">
        <div className="shell">
          {!session ? (
            <div className="login-screen">
              <div className="welcome-block">
                <p className="eyebrow">Selamat datang</p>
                <h1 className="page-title">Absensi
                  <span className="title-accent"> kehadiran.</span>
                </h1>
                <p className="lead">
                  Masukkan NIK karyawan untuk menampilkan QR {event.name}.
                </p>
              </div>

              <div className="card">
                <div className="card-header">
                  <h2 className="card-title">Masuk dengan NIK</h2>
                  <p className="card-desc">Gunakan NIK karyawan yang terdaftar.</p>
                </div>

                <form className="form" onSubmit={handleLogin} noValidate>
                  <label className="field" htmlFor="nik">
                    <span className="field-label">NIK / Nomor Induk Karyawan</span>
                    <input
                      id="nik"
                      className={`input ${error ? 'input-error' : ''}`}
                      type="text"
                      autoComplete="off"
                      placeholder="Masukkan NIK karyawan"
                      value={nikInput}
                      onChange={(e) => {
                        setNikInput(formatNik(e.target.value));
                        if (error) setError('');
                      }}
                      maxLength={30}
                      aria-invalid={Boolean(error)}
                      aria-describedby={error ? 'nik-error' : 'nik-help'}
                    />
                  </label>
                  {error ? (
                    <p className="field-error" id="nik-error" role="alert">{error}</p>
                  ) : (
                    <p className="field-help" id="nik-help">Gunakan NIK/nomor induk karyawan yang terdaftar.</p>
                  )}

                  <button type="submit" className="btn-primary" disabled={isSubmitting}>
                    {isSubmitting ? 'Memeriksa...' : 'Masuk'}
                  </button>
                </form>
              </div>

              <div className="info-strip">
                <div className="info-strip-item">
                  <span className="info-strip-value">{stats.totalKeluarga.toLocaleString('id-ID')}</span>
                  <span className="info-strip-label">Keluarga terdaftar</span>
                </div>
                <div className="info-strip-divider" aria-hidden="true" />
                <div className="info-strip-item">
                  <span className="info-strip-value">{stats.totalOrang.toLocaleString('id-ID')}</span>
                  <span className="info-strip-label">Total peserta</span>
                </div>
              </div>
            </div>
          ) : view === 'home' ? (
            <div className="home-screen">
              <div className="welcome-block">
                <p className="eyebrow">Selamat datang</p>
                <h1 className="page-title page-title-home">
                  <span className="title-soft">Keluarga</span>
                  <span className="title-name">Bapak/Ibu {session.namaKaryawan}</span>
                </h1>
                <p className="lead">
                  Pastikan seluruh anggota keluarga sudah berkumpul sebelum melakukan absensi.
                </p>
              </div>

              <div className="card profile-card">
                <div className="profile-top">
                  <div className="profile-avatar" aria-hidden="true">
                    <IconUser />
                  </div>
                  <div className="profile-main">
                    <p className="profile-label">Data keluarga</p>
                    <p className="profile-name">{session.namaKaryawan}</p>
                  </div>
                  <span className={`status-pill ${isPresent ? 'status-pill-present' : 'status-pill-pending'}`}>
                    <span className="status-dot" aria-hidden="true" />
                    {isPresent ? 'Sudah hadir' : 'Belum hadir'}
                  </span>
                </div>

                <div className="detail-rows">
                  <div className="detail-row">
                    <span className="detail-key">NIK</span>
                    <span className="detail-val detail-val-mono">{session.nik}</span>
                  </div>
                  {session.registrationId ? (
                    <div className="detail-row">
                      <span className="detail-key">Registration ID</span>
                      <span className="detail-val detail-val-mono">{session.registrationId}</span>
                    </div>
                  ) : null}
                  <div className="detail-row">
                    <span className="detail-key">Nama karyawan</span>
                    <span className="detail-val">{session.namaKaryawan}</span>
                  </div>
                  <div className="detail-row">
                    <span className="detail-key">Department</span>
                    <span className="detail-val">{session.department || '-'}</span>
                  </div>
                  <div className="detail-row">
                    <span className="detail-key">Total anggota keluarga</span>
                    <span className="detail-val"><strong>{session.totalKeluarga}</strong> orang</span>
                  </div>
                </div>
                <p className="detail-note">* Termasuk karyawan yang bersangkutan.</p>
              </div>

              {isPresent ? (
                <div className="present-banner">
                  <div className="present-banner-icon" aria-hidden="true">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M20 6L9 17l-5-5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  </div>
                  <div>
                    <p className="present-banner-title">Kehadiran sudah tercatat</p>
                    <p className="present-banner-time">{formatTime(sessionRecord.time)}</p>
                  </div>
                </div>
              ) : null}

              {hasEventInfo ? (
                <div className="card event-info-card">
                  <div className="card-header">
                    <h2 className="card-title">Informasi acara</h2>
                    <p className="card-desc">{event.name}</p>
                  </div>
                  <div className="detail-rows">
                    {event.date || event.time ? (
                      <div className="detail-row">
                        <span className="detail-key">Waktu</span>
                        <span className="detail-val">{[event.date, event.time].filter(Boolean).join(', ')}</span>
                      </div>
                    ) : null}
                    {event.venue ? (
                      <div className="detail-row">
                        <span className="detail-key">Lokasi</span>
                        <span className="detail-val">{event.venue}</span>
                      </div>
                    ) : null}
                    {event.contactName || event.contactPhone ? (
                      <div className="detail-row">
                        <span className="detail-key">Kontak panitia</span>
                        <span className="detail-val">
                          {event.contactName}
                          {event.contactPhone ? (
                            <>
                              {event.contactName ? ' · ' : ''}
                              <a href={`https://wa.me/${event.contactPhone.replace(/[^0-9]/g, '')}`} target="_blank" rel="noreferrer">{event.contactPhone}</a>
                            </>
                          ) : null}
                        </span>
                      </div>
                    ) : null}
                  </div>
                  {rundownLines.length > 0 ? (
                    <ul className="event-rundown">
                      {rundownLines.map((line, i) => {
                        const [jam, ...rest] = line.split('|');
                        const title = rest.join('|').trim();
                        return (
                          <li key={i}>
                            {title ? <span className="event-rundown-time">{jam.trim()}</span> : null}
                            <span>{title || line}</span>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                  {event.mapUrl ? (
                    <a className="btn-secondary event-map-link" href={event.mapUrl} target="_blank" rel="noreferrer">
                      Buka lokasi di Google Maps
                    </a>
                  ) : null}
                </div>
              ) : null}

              <div className="menu-section">
                <p className="menu-label">Menu</p>
                <button type="button" className="menu-card" onClick={() => setView('qr')}>
                  <div className="menu-card-icon" aria-hidden="true">
                    <IconQr />
                  </div>
                  <div className="menu-card-body">
                    <span className="menu-card-title">Absensi</span>
                    <span className="menu-card-desc">Tampilkan QR untuk dipindai petugas</span>
                  </div>
                  <div className="menu-card-arrow" aria-hidden="true">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  </div>
                </button>
              </div>
            </div>
          ) : (
            <div className="qr-screen">
              <button type="button" className="back-btn" onClick={() => setView('home')}>
                <IconArrowLeft />
                <span>Kembali</span>
              </button>

              <div className="qr-page-head">
                <p className="eyebrow">Absensi</p>
                <h1 className="page-title page-title-home">
                  <span className="title-soft">QR Keluarga</span>
                  <span className="title-name">{session.namaKaryawan}</span>
                </h1>
                <p className="lead">
                  Kumpulkan seluruh anggota keluarga terlebih dahulu. Tunjukkan QR ini ke petugas untuk dipindai.
                </p>
              </div>

              <div className="card qr-card">
                <div className="qr-badge-row">
                  <span className={`status-pill ${isPresent ? 'status-pill-used' : 'status-pill-pending'}`}>
                    <span className="status-dot" aria-hidden="true" />
                    {isPresent ? 'Sudah check-in' : 'Siap dipindai'}
                  </span>
                  <span className="qr-family-count">{session.totalKeluarga} orang</span>
                </div>

                <button
                  type="button"
                  className={`qr-frame qr-frame-button ${isPresent ? 'qr-frame-used' : ''}`}
                  onClick={() => setQrZoomOpen(true)}
                  aria-label="Perbesar QR code"
                  aria-haspopup="dialog"
                >
                  <div className="qr-frame-inner">
                    <QRCode
                      value={isPresent ? `SUDAH-CHECKIN|${session.nik}|TIDAK-BERLAKU` : getQrValue(session)}
                      size={256}
                      style={{ height: 'auto', maxWidth: '100%', width: '100%' }}
                      viewBox="0 0 256 256"
                      fgColor={isPresent ? '#b8b2ad' : '#1c1a17'}
                      bgColor="#FFFFFF"
                      level="M"
                    />
                  </div>
                  {isPresent ? (
                    <div className="qr-watermark" aria-hidden="true">
                      <div className="qr-watermark-stamp">
                        <span className="qr-watermark-top">Sudah</span>
                        <span className="qr-watermark-main">Check-In</span>
                        <span className="qr-watermark-sub">Tidak dapat digunakan lagi</span>
                      </div>
                    </div>
                  ) : null}
                </button>
                <p className="qr-zoom-hint">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{verticalAlign:'-2px'}}>
                    <circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="1.7"/>
                    <path d="M20 20l-3.5-3.5M11 8v6M8 11h6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/>
                  </svg>
                  <span>Ketuk QR code untuk memperbesar</span>
                </p>

                <div className="qr-identity">
                  <p className="qr-identity-name">Keluarga Bapak/Ibu {session.namaKaryawan}</p>
                  <p className="qr-identity-meta">NIK {session.nik} · {session.totalKeluarga} anggota keluarga</p>
                  {session.registrationId ? (
                    <p className="qr-identity-meta">Registration ID: <span className="detail-val-mono">{session.registrationId}</span></p>
                  ) : null}
                </div>

                <div className={`qr-instruction ${isPresent ? 'qr-instruction-used' : ''}`}>
                  <span className="qr-instruction-num" aria-hidden="true">{isPresent ? '✓' : '!'}</span>
                  <p>
                    {isPresent
                      ? <>QR ini sudah dipakai untuk check-in dan <strong>tidak dapat digunakan lagi</strong>. Kehadiran keluarga <strong>{session.namaKaryawan}</strong> ({session.totalKeluarga} orang) sudah tercatat.</>
                      : <>1 QR ini berlaku untuk <strong>seluruh anggota keluarga</strong> ({session.totalKeluarga} orang, termasuk karyawan). Pastikan semua sudah berkumpul sebelum QR dipindai.</>}
                  </p>
                </div>
              </div>

              {isPresent ? (
                <div className="present-banner">
                  <div className="present-banner-icon" aria-hidden="true">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M20 6L9 17l-5-5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  </div>
                  <div>
                    <p className="present-banner-title">Kehadiran sudah tercatat</p>
                    <p className="present-banner-time">{formatTime(sessionRecord.time)}</p>
                  </div>
                </div>
              ) : null}

              {qrZoomOpen ? (
                <div className="qr-modal" role="dialog" aria-modal="true" aria-label="QR code diperbesar" onClick={() => setQrZoomOpen(false)}>
                  <div className="qr-modal-inner" onClick={(e) => e.stopPropagation()}>
                    <div className="qr-modal-head">
                      <div>
                        <p className="qr-modal-title">QR {event.name}</p>
                        <p className="qr-modal-sub">
                        {session.namaKaryawan} · {session.totalKeluarga} orang
                        {session.registrationId ? ` · Reg. ID: ${session.registrationId}` : ''}
                      </p>
                      </div>
                      <button type="button" className="qr-modal-close" onClick={() => setQrZoomOpen(false)} aria-label="Tutup">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                          <path d="M6 6l12 12M18 6 6 18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/>
                        </svg>
                      </button>
                    </div>

                    <div className={`qr-modal-frame ${isPresent ? 'qr-frame-used' : ''}`}>
                      <div className="qr-modal-qr">
                        <QRCode
                          value={isPresent ? `SUDAH-CHECKIN|${session.nik}|TIDAK-BERLAKU` : getQrValue(session)}
                          size={320}
                          style={{ height: 'auto', maxWidth: '100%', width: '100%' }}
                          viewBox="0 0 256 256"
                          fgColor={isPresent ? '#b8b2ad' : '#1c1a17'}
                          bgColor="#FFFFFF"
                          level="M"
                        />
                      </div>
                      {isPresent ? (
                        <div className="qr-watermark" aria-hidden="true">
                          <div className="qr-watermark-stamp qr-watermark-stamp-lg">
                            <span className="qr-watermark-top">Sudah</span>
                            <span className="qr-watermark-main">Check-In</span>
                            <span className="qr-watermark-sub">Tidak dapat digunakan lagi</span>
                          </div>
                        </div>
                      ) : null}
                    </div>

                    <p className="qr-modal-note">
                      {isPresent ? 'QR ini sudah digunakan dan tidak dapat dipindai lagi.' : 'Tunjukkan layar ini ke petugas untuk dipindai.'}
                    </p>
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </div>
      </main>

      <footer className="footer">
        <div className="shell footer-inner">
          <p className="footer-brand"><span className="footer-mark" aria-hidden="true" />Hadir</p>
          <p className="footer-note">&copy; 2026 Prasasti Group</p>
        </div>
      </footer>
    </div>
  );
}

function ScanApp() {
  const [users] = useState(() => loadUsers());
  const [session, setSession] = useState(() => {
    const s = loadSession();
    if (!s) return null;
    const u = loadUsers().find((x) => x.username === s.username && (x.role === 'admin' || x.role === 'petugas'));
    return u ? { username: u.username, role: u.role, name: u.name } : null;
  });
  const [loginUsername, setLoginUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState('');
  const [families, setFamilies] = useState(() => loadFamilies());
  const [attendance, setAttendance] = useState(() => loadAttendance());
  const [manualCode, setManualCode] = useState('');
  const [result, setResult] = useState(null); // {type:'success'|'already'|'invalid'|'used', family?, message}
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraError, setCameraError] = useState('');
  const [gate, setGate] = useState(() => localStorage.getItem('hadir_scan_gate') || '');
  const lastScanRef = useRef({ raw: '', at: 0 });

  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === STORAGE_KEY) setAttendance(loadAttendance());
      if (e.key === FAMILIES_KEY) setFamilies(loadFamilies());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    syncPublicState();
    if (getApiToken()) syncAdminState();
    const off = subscribeEvents((msg) => {
      if (msg.type === 'checkin' || msg.type === 'state' || msg.type === 'event' || msg.type === 'users') {
        syncPublicState();
        if (getApiToken()) syncAdminState();
      }
    });
    const onSync = () => {
      setFamilies(loadFamilies());
      setAttendance(loadAttendance());
      const s = loadSession();
      if (s) setSession((prev) => ({ ...(prev || {}), ...s }));
    };
    window.addEventListener('hadir:sync', onSync);
    return () => { off(); window.removeEventListener('hadir:sync', onSync); };
  }, []);

  useEffect(() => {
    let scanner = null;
    let mounted = true;
    async function start() {
      if (!cameraOn) return;
      try {
        setCameraError('');
        const mod = await import('html5-qrcode');
        if (!mounted) return;
        const Html5Qrcode = mod.Html5Qrcode;
        scanner = new Html5Qrcode('qr-reader');
        await scanner.start(
          { facingMode: 'environment' },
          { fps: 10, qrbox: { width: 220, height: 220 } },
          (decodedText) => {
            handleScan(decodedText, 'kamera');
          },
          () => {}
        );
      } catch (err) {
        console.error(err);
        setCameraError('Kamera tidak bisa dibuka. Pastikan izin kamera diberikan atau gunakan input manual/scanner USB.');
        setCameraOn(false);
      }
    }
    start();
    return () => {
      mounted = false;
      if (scanner) {
        scanner.stop().catch(() => {}).finally(() => { scanner.clear().catch(() => {}); });
      }
    };
  }, [cameraOn]);

  async function handleLogin(e) {
    e.preventDefault();
    const uname = loginUsername.trim().toLowerCase();
    try {
      const res = await api.post('/api/login', { username: uname, password });
      if (!res?.session || !['admin', 'petugas'].includes(res.session.role)) {
        setLoginError('Username/password salah atau role tidak punya akses scan.');
        return;
      }
      setApiToken(res.token || '');
      saveSession(res.session);
      setSession(res.session);
      setLoginError('');
      setPassword('');
      setLoginUsername('');
      syncPublicState();
      return;
    } catch {
      // fallback local
    }
    const found = users.find((u) => u.username === uname && (u.role === 'admin' || u.role === 'petugas'));
    if (!found || !verifyPassword(password, found)) { setLoginError('Username/password salah atau role tidak punya akses scan.'); return; }
    const next = { username: found.username, role: found.role, name: found.name };
    saveSession(next);
    setSession(next);
    setLoginError('');
    setPassword('');
    setLoginUsername('');
  }

  function logout() {
    clearSession();
    setSession(null);
    setCameraOn(false);
  }

  async function markFamilyPresent(family, source) {
    const gate = String(session?.gate || localStorage.getItem('hadir_scan_gate') || '').trim();
    try {
      const res = await api.post('/api/checkin', { nik: family.nik, source, gate });
      const record = res.record || { time: new Date().toISOString(), by: session?.username || 'petugas', source, count: family.totalKeluarga, gate };
      const next = { ...loadAttendance(), [family.nik]: record };
      saveAttendance(next);
      setAttendance(next);
      const payload = res.payload || { nik: family.nik, namaKaryawan: family.namaKaryawan, totalKeluarga: family.totalKeluarga, count: record.count, time: record.time, gate };
      localStorage.setItem('hadir_last_checkin', JSON.stringify(payload));
      window.dispatchEvent(new CustomEvent('hadir:checkin', { detail: payload }));
      setResult({ type: 'success', family, count: record.count || family.totalKeluarga, gate: payload.gate || gate, byName: payload.byName || session?.name || '', message: 'Check-in berhasil dicatat.' });
      playSuccessSound();
      return;
    } catch (err) {
      if (err?.status === 409) {
        const current = loadAttendance();
        if (!current[family.nik]) {
          const rec = err?.data?.record || { time: new Date().toISOString(), by: session?.username || 'petugas', source, count: family.totalKeluarga };
          const next = { ...current, [family.nik]: rec };
          saveAttendance(next);
          setAttendance(next);
        }
        setResult({ type: 'already', family, message: 'QR ini sudah pernah digunakan.' });
        playErrorSound();
        return;
      }
      // fallback local (offline)
      const current = loadAttendance();
      if (current[family.nik]) {
        setResult({ type: 'already', family, message: 'QR ini sudah pernah digunakan.' });
        playErrorSound();
        return;
      }
      const record = { time: new Date().toISOString(), by: session?.username || 'petugas', source, count: family.totalKeluarga, gate };
      const next = { ...current, [family.nik]: record };
      saveAttendance(next);
      setAttendance(next);
      const payload = { nik: family.nik, namaKaryawan: family.namaKaryawan, totalKeluarga: family.totalKeluarga, count: record.count, time: record.time, gate };
      localStorage.setItem('hadir_last_checkin', JSON.stringify(payload));
      window.dispatchEvent(new CustomEvent('hadir:checkin', { detail: payload }));
      setResult({ type: 'success', family, count: family.totalKeluarga, gate, byName: session?.name || '', message: 'Check-in berhasil dicatat (offline lokal).' });
      playSuccessSound();
    }
  }

  function adjustActualCount(delta) {
    if (!result?.family || result.type !== 'success') return;
    const family = result.family;
    const current = loadAttendance();
    const rec = current[family.nik];
    if (!rec) return;
    const currentCount = getRecordCount(family, rec);
    const nextCount = Math.min(family.totalKeluarga, Math.max(1, currentCount + delta));
    if (nextCount === currentCount) return;
    const next = { ...current, [family.nik]: { ...rec, count: nextCount } };
    saveAttendance(next);
    setAttendance(next);
    setResult((prev) => (prev ? { ...prev, count: nextCount } : prev));
  }

  function handleScan(raw, mode = 'manual') {
    const scanNow = Date.now();
    const scanRaw = String(raw || '').trim();
    if (scanRaw === lastScanRef.current.raw && scanNow - lastScanRef.current.at < 2500) return;
    lastScanRef.current = { raw: scanRaw, at: scanNow };
    let payload = parseQrPayload(raw);
    if (!payload) {
      const tokenMatch = findByQrToken(loadFamilies(), scanRaw);
      if (tokenMatch) {
        payload = { type: 'nik', nik: tokenMatch.nik };
      } else if (mode === 'manual') {
        const rawNik = normalizeNik(raw);
        if (/^[a-zA-Z0-9-]{2,30}$/.test(rawNik)) payload = { type: 'nik', nik: rawNik };
      }
    }
    if (!payload || payload.type === 'invalid') {
      setResult({ type: 'invalid', family: null, message: 'QR tidak valid / tidak cocok. Jika ini QR dari sistem lain, pastikan token QR sudah diinput ke data peserta.' });
      playErrorSound();
      return;
    }
    if (payload.type === 'used') {
      const family = findByNik(loadFamilies(), payload.nik) || findByQrToken(loadFamilies(), scanRaw);
      setResult({ type: 'used', family, message: 'QR ini sudah ditandai terpakai / sudah check-in.' });
      playErrorSound();
      return;
    }
    const family = findByNik(loadFamilies(), payload.nik) || findByQrToken(loadFamilies(), scanRaw);
    if (!family) {
      setResult({ type: 'invalid', family: null, message: `NIK/QR terbaca, tapi data keluarga tidak ditemukan (${payload.nik || '-'}).` });
      playErrorSound();
      return;
    }
    markFamilyPresent(family, mode === 'kamera' ? 'kamera' : 'scanner/manual');
  }
  function submitManual(e) {
    e.preventDefault();
    if (!manualCode.trim()) return;
    handleScan(manualCode, 'manual');
    setManualCode('');
  }

  const resultCount = result?.family ? getRecordCount(result.family, { count: result.count }) : 0;

  return (
    <div className="app">
      <div className="top-rule" aria-hidden="true" />
      <header className="header">
        <div className="shell shell-wide header-inner">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true"><span /></span>
            <div className="brand-text">
              <span className="brand-name">Hadir</span>
              <span className="brand-sub">Scan Petugas</span>
            </div>
          </div>
          {session ? (
            <div className="admin-userbar">
              <span className="admin-userpill">{session.name} · {ROLE_LABELS[session.role]}</span>
              <button type="button" className="btn-ghost-admin" onClick={logout}>Keluar</button>
            </div>
          ) : null}
        </div>
      </header>

      <main className="main">
        <div className="shell shell-wide">
          {!session ? (
            <div className="admin-login">
              <div className="welcome-block">
                <p className="eyebrow">Petugas</p>
                <h1 className="page-title">Login scan.</h1>
                <p className="lead">Masuk sebagai admin atau petugas untuk melakukan scan check-in.</p>
              </div>
              <div className="card">
                <form className="form" onSubmit={handleLogin}>
                  <label className="field">
                    <span className="field-label">Username</span>
                    <input className="input" value={loginUsername} onChange={(e) => { setLoginUsername(e.target.value); if (loginError) setLoginError(''); }} placeholder="Username" autoComplete="username" />
                  </label>
                  <label className="field">
                    <span className="field-label">Password</span>
                    <input className={`input ${loginError ? 'input-error' : ''}`} type="password" value={password} onChange={(e) => { setPassword(e.target.value); if (loginError) setLoginError(''); }} placeholder="Password" autoComplete="current-password" />
                  </label>
                  {loginError ? <p className="field-error" role="alert">{loginError}</p> : null}
                  <button type="submit" className="btn-primary">Masuk</button>
                </form>
              </div>
            </div>
          ) : (
            <div className="scan-layout">
              <div className="scan-main">
                <div className="welcome-block">
                  <p className="eyebrow">Scan Check-in</p>
                  <h1 className="page-title page-title-home">
                    <span className="title-soft">Mode petugas</span>
                    <span className="title-name">Scan QR keluarga</span>
                  </h1>
                  <p className="lead">Gunakan kamera HP atau scanner USB. Hasil check-in akan tampil di layar ini.</p>
                </div>

                <div className="card">
                  <div className="scan-actions">
                    <button type="button" className={`btn-primary ${cameraOn ? 'btn-danger' : ''}`} onClick={() => setCameraOn((v) => !v)}>
                      {cameraOn ? 'Matikan Kamera' : 'Nyalakan Kamera'}
                    </button>
                  </div>
                  <div className="field" style={{marginTop:12}}>
                    <span className="field-label">Gate petugas</span>
                    {session?.gate ? (
                      <input className="input" value={`Gate ${session.gate}`} readOnly disabled />
                    ) : (
                      <select className="input" value={gate} onChange={(e) => { setGate(e.target.value); localStorage.setItem('hadir_scan_gate', e.target.value); }}>
                        <option value="">Pilih gate</option>
                        <option value="1">Gate 1</option>
                        <option value="2">Gate 2</option>
                        <option value="3">Gate 3</option>
                        <option value="4">Gate 4</option>
                        <option value="5">Gate 5</option>
                        <option value="6">Gate 6</option>
                      </select>
                    )}
                    {session?.gate ? <p className="field-help">Gate ditetapkan oleh admin dan tidak bisa diubah.</p> : <p className="field-help">Pilih gate sesuai tugas Anda.</p>}
                  </div>
                  {cameraError ? <p className="field-error" style={{marginTop:12}}>{cameraError}</p> : null}
                  <div className="qr-reader-wrap" style={{display: cameraOn ? 'block' : 'none'}}>
                    <div id="qr-reader" className="qr-reader" />
                  </div>
                  {!cameraOn ? <p className="scan-hint">Kamera mati. Anda tetap bisa pakai input manual / scanner USB di bawah.</p> : null}
                </div>

                <div className="card" style={{marginTop:16}}>
                  <div className="panel-header">
                    <p className="panel-label">Input Manual / Scanner USB</p>
                    <h2 className="panel-title">Tempel / ketik kode QR</h2>
                  </div>
                  <form className="form" onSubmit={submitManual}>
                    <label className="field">
                      <span className="field-label">Kode QR / NIK</span>
                      <input className="input" value={manualCode} onChange={(e) => setManualCode(e.target.value)} placeholder="Contoh: HADIR|3201...|Nama|4 atau NIK" autoFocus />
                    </label>
                    <button type="submit" className="btn-secondary">Proses Check-in</button>
                  </form>
                </div>
              </div>

              <div className="scan-side">
                <div className={`card scan-result ${result?.type === 'success' ? 'scan-result-success' : result ? 'scan-result-error' : ''}`}>
                  <p className="panel-label">Hasil Scan</p>
                  {!result ? (
                    <p className="scan-empty">Belum ada scan.</p>
                  ) : (
                    <>
                      <p className={`scan-result-status ${result.type === 'success' ? 'is-success' : 'is-error'}`}>
                        {result.type === 'success' ? 'BERHASIL CHECK-IN' : result.type === 'already' || result.type === 'used' ? 'SUDAH CHECK-IN' : 'GAGAL'}
                      </p>
                      <h2 className="scan-result-name">{result.family ? `Keluarga ${result.family.namaKaryawan}` : 'Data tidak valid'}</h2>
                      {result.family ? (
                        <div className="scan-result-meta">
                          <p>NIK: <span className="td-mono">{result.family.nik}</span></p>
                          <p>Total anggota: <strong>{result.family.totalKeluarga}</strong> orang</p>
                          <p>Gate: <strong>{result.gate ? `Gate ${result.gate}` : '-'}</strong></p>
                          <p>Petugas scan: <strong>{result.byName || session?.name || '-'}</strong></p>
                        </div>
                      ) : null}
                      {result.type === 'success' && result.family ? (
                        <div className="scan-count-row">
                          <span>Jumlah hadir aktual</span>
                          <div className="scan-stepper">
                            <button type="button" onClick={() => adjustActualCount(-1)} disabled={resultCount <= 1} aria-label="Kurangi jumlah hadir">-</button>
                            <strong>{resultCount}</strong>
                            <button type="button" onClick={() => adjustActualCount(1)} disabled={resultCount >= result.family.totalKeluarga} aria-label="Tambah jumlah hadir">+</button>
                          </div>
                        </div>
                      ) : null}
                      <p className="scan-result-msg">{result.message}</p>
                    </>
                  )}
                </div>

                <div className="card" style={{marginTop:16}}>
                  <p className="panel-label">Info</p>
                  <p className="scan-hint">Buka <span className="td-mono">/display</span> di TV untuk tampilan sambutan.</p>
                </div>
              </div>
            </div>
          )}
        </div>
      </main>

      <footer className="footer">
        <div className="shell shell-wide footer-inner">
          <p className="footer-brand"><span className="footer-mark" aria-hidden="true" />Hadir</p>
          <p className="footer-note">&copy; 2026 Prasasti Group</p>
        </div>
      </footer>
    </div>
  );
}


function DisplayApp() {
  const event = useEventSettings();
  const [attendance, setAttendance] = useState(() => loadAttendance());
  const [families, setFamilies] = useState(() => loadFamilies());
  const [pulse, setPulse] = useState(0);
  const [soundReady, setSoundReady] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(Boolean(document.fullscreenElement));
  const [now, setNow] = useState(new Date());
  const [recent, setRecent] = useState(() => {
    try {
      const raw = localStorage.getItem('hadir_recent_checkins');
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.slice(0, 5) : [];
    } catch { return []; }
  });
  const [queue, setQueue] = useState([]);
  const [current, setCurrent] = useState(null);
  const [idleIndex, setIdleIndex] = useState(0);
  const [isOnline, setIsOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
  const [lastSync, setLastSync] = useState(new Date());

  const stats = useMemo(() => getStats(families, attendance), [families, attendance]);
  const idleSlides = [
    ...(event.announcement ? [{ title: 'Pengumuman', sub: event.announcement }] : []),
    { title: 'Silakan scan QR keluarga Anda', sub: 'Tunjukkan QR ke petugas untuk mencatat kehadiran.' },
    { title: 'Pastikan keluarga sudah berkumpul', sub: 'Satu QR berlaku untuk seluruh anggota keluarga.' },
    { title: 'Check-in cepat dan mudah', sub: 'Setelah QR dipindai, nama keluarga akan muncul di layar ini.' },
  ];

  const gateFilter = useMemo(() => {
    const p = new URLSearchParams(window.location.search);
    const raw = (p.get('gates') || p.get('gate') || '').trim();
    if (!raw) return null;
    return new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
  }, []);

  function enableSound() {
    playSuccessSound();
    setSoundReady(true);
  }

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const onOn = () => { setIsOnline(true); setLastSync(new Date()); };
    const onOff = () => { setIsOnline(false); setLastSync(new Date()); };
    window.addEventListener('online', onOn);
    window.addEventListener('offline', onOff);
    return () => {
      window.removeEventListener('online', onOn);
      window.removeEventListener('offline', onOff);
    };
  }, []);

  async function toggleFullscreen() {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch (e) {
      console.error(e);
    }
  }

  function pushRecent(payload) {
    setRecent((prev) => {
      const next = [payload, ...prev.filter((p) => !(p.nik === payload.nik && p.time === payload.time))].slice(0, 5);
      localStorage.setItem('hadir_recent_checkins', JSON.stringify(next));
      return next;
    });
  }

  function enqueue(payload) {
    if (!payload || !payload.nik) return;
    setQueue((prev) => {
      // avoid exact duplicate in queue
      if (prev.some((p) => p.nik === payload.nik && p.time === payload.time)) return prev;
      if (current && current.nik === payload.nik && current.time === payload.time) return prev;
      return [...prev, payload];
    });
  }

  function showPayload(payload, withSound = true) {
    if (!payload) return;
    setCurrent(payload);
    setPulse((p) => p + 1);
    pushRecent(payload);
    setAttendance(loadAttendance());
    setLastSync(new Date());
    if (withSound) playSuccessSound();
  }

  useEffect(() => {
    syncPublicState();
  }, []);

  useEffect(() => {
    function handle(payload) {
      if (!payload || !payload.nik) return;
      if (gateFilter && gateFilter.size > 0) {
        const g = String(payload.gate || '').trim();
        if (!gateFilter.has(g)) return;
      }
      enqueue(payload);
    }
    const onStorage = (e) => {
      if (e.key === 'hadir_last_checkin' && e.newValue) {
        try { handle(JSON.parse(e.newValue)); } catch {}
      }
      if (e.key === STORAGE_KEY) {
        setAttendance(loadAttendance());
        setLastSync(new Date());
      }
      if (e.key === FAMILIES_KEY) {
        setFamilies(loadFamilies());
        setLastSync(new Date());
      }
    };
    const onCustom = (e) => handle(e.detail);
    const onSync = () => {
      setAttendance(loadAttendance());
      setFamilies(loadFamilies());
      setLastSync(new Date());
    };
    const offSse = subscribeEvents((msg) => {
      if (msg.type === 'checkin') handle(msg.payload);
      if (msg.type === 'state' || msg.type === 'event') syncPublicState();
    });
    window.addEventListener('storage', onStorage);
    window.addEventListener('hadir:checkin', onCustom);
    window.addEventListener('hadir:sync', onSync);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('hadir:checkin', onCustom);
      window.removeEventListener('hadir:sync', onSync);
      offSse();
    };
  }, [current, gateFilter]);

  // Queue processor
  useEffect(() => {
    if (current) return;
    if (queue.length === 0) return;
    const [next, ...rest] = queue;
    setQueue(rest);
    showPayload(next, true);
  }, [queue, current]);

  // Auto-advance after showing a welcome
  useEffect(() => {
    if (!current) return;
    const t = setTimeout(() => {
      setCurrent(null);
    }, 5000);
    return () => clearTimeout(t);
  }, [current]);

  // Idle slides rotation
  useEffect(() => {
    if (current) return;
    const count = Math.max(1, idleSlides.length);
    const t = setInterval(() => setIdleIndex((i) => (i + 1) % count), 4500);
    return () => clearInterval(t);
  }, [current, idleSlides.length]);

  const timeStr = formatJakartaTime(now, true);

  const dateStr = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(now);

  const syncStr = formatJakartaTime(lastSync, true);

  const idle = idleSlides[idleIndex % idleSlides.length];
  const progressPct = stats.totalKeluarga > 0 ? Math.round((stats.hadirKeluarga / stats.totalKeluarga) * 100) : 0;

  return (
    <div
      className={`display-app ${current ? 'display-app-live' : ''}${event.displayBg ? ' has-custom-bg' : ''}`}
      style={event.displayBg ? { backgroundImage: `url(${event.displayBg})`, backgroundSize: 'cover', backgroundPosition: 'center', backgroundRepeat: 'no-repeat' } : undefined}
    >
      {event.displayBg ? <div className="display-bg-overlay" aria-hidden="true" /> : null}

      <div className="display-top">
        <div className="display-brand">
          <span className="brand-mark" aria-hidden="true"><span /></span>
          <div>
            <span className="brand-name">Hadir</span>
            <span className="brand-sub">{event.name}</span>
          </div>
        </div>

        <div className="display-top-right">
          <div className="display-clock">
            <span className="display-clock-time">{timeStr} <span className="display-clock-wib">WIB</span></span>
            <div className="display-clock-meta">
              <span className="display-clock-date">{dateStr} WIB</span>
              <span className="display-meta-sep" aria-hidden="true">•</span>
              <span className="display-clock-date">Keluarga hadir: <strong className="display-inline-stat">{stats.hadirKeluarga}</strong></span>
            </div>
          </div>
        </div>
      </div>

      <div className="display-content">
        <main className="display-main" key={current ? `c-${pulse}` : `i-${idleIndex}`}>
          {current ? (
            <div className="display-welcome">
              <p className="display-eyebrow">Selamat Datang</p>
              <h1 className="display-title">
                <span className="display-title-soft">Keluarga Bapak/Ibu</span>
                <span className="display-title-name">{current.namaKaryawan}</span>
              </h1>
              <p className="display-sub">Check-in berhasil • {Math.min(Number(current.count) || current.totalKeluarga, current.totalKeluarga)} orang</p>
            </div>
          ) : (
            <div className="display-idle">
              <p className="display-eyebrow">{event.name}</p>
              <p className="display-idle-kicker">Selamat Datang</p>
              <h1 className="display-idle-title">{idle.title}</h1>
              <p className="display-idle-sub">{idle.sub}</p>
              <div className="display-idle-dots" aria-hidden="true">
                {idleSlides.map((_, i) => (
                  <span key={i} className={`display-idle-dot ${i === (idleIndex % idleSlides.length) ? 'is-active' : ''}`} />
                ))}
              </div>
            </div>
          )}
        </main>

        <aside className="display-side">
          <div className="display-progress">
            <div className="display-progress-head">
              <span>Kehadiran keluarga</span>
              <strong>{stats.hadirKeluarga.toLocaleString('id-ID')} / {stats.totalKeluarga.toLocaleString('id-ID')}</strong>
            </div>
            <div className="display-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPct}>
              <span style={{ width: `${progressPct}%` }} />
            </div>
            <p className="display-progress-note">{progressPct}% keluarga sudah hadir · {stats.hadirOrang.toLocaleString('id-ID')} orang</p>
          </div>
          <div className="display-recent">
            <p className="display-recent-label">Baru saja check-in</p>
            {recent.length === 0 ? (
              <p className="display-recent-empty">Belum ada check-in.</p>
            ) : (
              <ul className="display-recent-list">
                {recent.map((r, idx) => (
                  <li className={`display-recent-item ${idx === 0 ? 'is-latest' : ''}`} key={`${r.nik}-${r.time}-${idx}`}>
                    <div className="display-recent-dot" aria-hidden="true" />
                    <div className="display-recent-body">
                      <p className="display-recent-name">{r.namaKaryawan}</p>
                      <p className="display-recent-meta">
                        {Math.min(Number(r.count) || r.totalKeluarga, r.totalKeluarga)} orang · {formatJakartaTime(new Date(r.time), false)} WIB
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>
      </div>

      {!isFullscreen && (
        <footer className="display-footer">
          <span>© 2026 Prasasti Group</span>
          <span className="display-footer-dot" aria-hidden="true" />
          <span>{event.name}</span>
          <span className="display-footer-dot" aria-hidden="true" />
          <span className={`display-sync ${isOnline ? 'is-online' : 'is-offline'}`}>
            <span className="display-sync-dot" aria-hidden="true" />
            {isOnline ? 'Online' : 'Offline'} · sinkron {syncStr} WIB
          </span>
          <div className="display-footer-actions">
            {!soundReady ? (
              <button type="button" className="display-sound-btn" onClick={enableSound}>Aktifkan suara</button>
            ) : (
              <span className="display-sound-on">Suara aktif</span>
            )}
            <button type="button" className="display-sound-btn" onClick={toggleFullscreen}>Fullscreen</button>
          </div>
        </footer>
      )}


    </div>
  );
}


function AdminApp() {
  const event = useEventSettings();
  const [users, setUsers] = useState(() => loadUsers());
  const [session, setSession] = useState(() => {
    const s = loadSession();
    if (!s) return null;
    const u = loadUsers().find((x) => x.username === s.username && x.role === s.role);
    return u ? { username: u.username, role: u.role, name: u.name } : null;
  });
  const [loginUsername, setLoginUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [deptFilter, setDeptFilter] = useState('all');
  const [attendance, setAttendance] = useState(() => loadAttendance());
  const [families, setFamilies] = useState(() => loadFamilies());
  const [logs, setLogs] = useState(() => loadLogs());
  const [notice, setNotice] = useState('');
  const [editingNik, setEditingNik] = useState(null);
  const [form, setForm] = useState({ nik: '', namaKaryawan: '', department: '', totalKeluarga: '', registrationId: '', qrToken: '' });
  const [showForm, setShowForm] = useState(false);
  const [sortBy, setSortBy] = useState('nama');
  const [sortDir, setSortDir] = useState('asc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [userForm, setUserForm] = useState({ username: '', password: '', name: '', role: 'petugas', gate: '' });
  const [showQrSheet, setShowQrSheet] = useState(false);
  const [adminView, setAdminView] = useState('dashboard');
  const [shareNik, setShareNik] = useState('');
  const [importPreview, setImportPreview] = useState(null);
  const [attModal, setAttModal] = useState(null);
  const [pwModal, setPwModal] = useState(null);
  const [pwForm, setPwForm] = useState({ current: '', next: '', confirm: '' });
  const [eventModal, setEventModal] = useState(false);
  const [eventForm, setEventForm] = useState(() => ({ ...loadEvent() }));

  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === STORAGE_KEY) setAttendance(loadAttendance());
      if (e.key === FAMILIES_KEY) setFamilies(loadFamilies());
      if (e.key === LOG_KEY) setLogs(loadLogs());
      if (e.key === USERS_KEY) setUsers(loadUsers());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    if (session) { syncAdminState().then(() => { setAttendance(loadAttendance()); setFamilies(loadFamilies()); setLogs(loadLogs()); setUsers(loadUsers()); const s = loadSession(); if (s) setSession((prev)=>({...(prev||{}), ...s})); }); }
    else { syncPublicState(); }
    const off = subscribeEvents((msg) => {
      if (msg.type === 'checkin' || msg.type === 'state' || msg.type === 'event' || msg.type === 'users') {
        (session ? syncAdminState() : syncPublicState()).then(() => {
          setAttendance(loadAttendance()); setFamilies(loadFamilies()); setLogs(loadLogs()); setUsers(loadUsers());
          const s = loadSession(); if (s) setSession((prev)=>({...(prev||{}), ...s}));
        });
      }
    });
    const onSync = () => {
      setAttendance(loadAttendance()); setFamilies(loadFamilies()); setLogs(loadLogs()); setUsers(loadUsers());
      const s = loadSession(); if (s) setSession((prev)=>({...(prev||{}), ...s}));
    };
    window.addEventListener('hadir:sync', onSync);
    return () => { off(); window.removeEventListener('hadir:sync', onSync); };
  }, [session?.username]);

  const stats = useMemo(() => getStats(families, attendance), [families, attendance]);
  const currentUser = useMemo(
    () => users.find((u) => u.username === session?.username) || null,
    [users, session],
  );
  const usingDefaultPassword = isDefaultAdminCredentials(currentUser);
  const departmentOptions = useMemo(() => {
    return Array.from(new Set(families.map((f) => (f.department || '').trim()).filter(Boolean))).sort((a,b) => a.localeCompare(b, 'id'));
  }, [families]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = families.filter((f) => {
      const present = Boolean(attendance[f.nik]);
      if (filter === 'present' && !present) return false;
      if (filter === 'pending' && present) return false;
      if (deptFilter !== 'all' && (f.department || '') !== deptFilter) return false;
      if (!q) return true;
      return (
        f.nik.toLowerCase().includes(q)
        || f.namaKaryawan.toLowerCase().includes(q)
        || (f.department || '').toLowerCase().includes(q)
        || (f.registrationId || '').toLowerCase().includes(q)
      );
    });

    const dir = sortDir === 'desc' ? -1 : 1;
    filtered.sort((a, b) => {
      const aPresent = Boolean(attendance[a.nik]);
      const bPresent = Boolean(attendance[b.nik]);
      const aTime = attendance[a.nik]?.time || '';
      const bTime = attendance[b.nik]?.time || '';
      let cmp = 0;
      if (sortBy === 'nama') cmp = a.namaKaryawan.localeCompare(b.namaKaryawan, 'id');
      else if (sortBy === 'nik') cmp = a.nik.localeCompare(b.nik);
      else if (sortBy === 'total') cmp = Number(a.totalKeluarga) - Number(b.totalKeluarga);
      else if (sortBy === 'status') cmp = Number(aPresent) - Number(bPresent);
      else if (sortBy === 'waktu') cmp = aTime.localeCompare(bTime);
      else if (sortBy === 'department') cmp = (a.department || '').localeCompare((b.department || ''), 'id');
      return cmp * dir;
    });
    return filtered;
  }, [families, attendance, query, filter, deptFilter, sortBy, sortDir]);

  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedRows = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return rows.slice(start, start + pageSize);
  }, [rows, safePage, pageSize]);

  useEffect(() => {
    setPage(1);
  }, [query, filter, deptFilter, sortBy, sortDir, pageSize]);

  function addLog(action, detail) {
    const actor = session ? `${session.name} (${ROLE_LABELS[session.role] || session.role})` : 'Sistem';
    const entry = { time: new Date().toISOString(), action, detail, actor };
    setLogs((prev) => {
      const next = [entry, ...prev].slice(0, 200);
      saveLogs(next);
      return next;
    });
  }

  function persistFamilies(next) {
    const clean = sanitizeFamilies(next);
    setFamilies(clean);
    saveFamilies(clean);
    return clean;
  }

  function persistAttendance(next) {
    setAttendance(next);
    saveAttendance(next);
  }

  const role = session?.role || '';
  const canManageData = role === 'admin';
  const canOperate = role === 'admin' || role === 'petugas';
  const canManageUsers = role === 'admin';

  async function handleLogin(e) {
    e.preventDefault();
    const uname = loginUsername.trim().toLowerCase();
    const pass = password;
    try {
      const res = await api.post('/api/login', { username: uname, password: pass });
      if (res?.session) {
        setApiToken(res.token || '');
        saveSession(res.session);
        setSession(res.session);
        setError('');
        setPassword('');
        setLoginUsername('');
        await syncAdminState();
        return;
      }
    } catch {
      // fallback local
    }
    const found = users.find((u) => u.username === uname);
    if (!found || !verifyPassword(pass, found)) {
      setError('Username atau password salah.');
      return;
    }
    const nextSession = { username: found.username, role: found.role, name: found.name };
    setSession(nextSession);
    saveSession(nextSession);
    setError('');
    setPassword('');
    setLoginUsername('');
    addLog('Login', `${found.name} (${found.username}) login sebagai ${ROLE_LABELS[found.role]}.`);
  }

  function logoutAdmin() {
    if (session) addLog('Logout', `${session.name} (${session.username}) logout.`);
    clearSession();
    setSession(null);
    setPassword('');
    setLoginUsername('');
    setError('');
  }

  async function refreshData() {
    await syncAdminState();
    setAttendance(loadAttendance());
    setFamilies(loadFamilies());
    setLogs(loadLogs());
    setNotice('Data diperbarui.');
  }

  function openAdd() {
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    setEditingNik(null);
    setForm({ nik: '', namaKaryawan: '', department: '', totalKeluarga: '', registrationId: '', qrToken: '' });
    setShowForm(true);
  }

  function openEdit(f) {
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    setEditingNik(f.nik);
    setForm({ nik: f.nik, namaKaryawan: f.namaKaryawan, department: f.department || '', totalKeluarga: String(f.totalKeluarga), registrationId: f.registrationId || '', qrToken: f.qrToken || '' });
    setShowForm(true);
  }

  function closeForm() {
    setShowForm(false);
    setEditingNik(null);
    setForm({ nik: '', namaKaryawan: '', department: '', totalKeluarga: '', registrationId: '', qrToken: '' });
  }

  function saveForm(e) {
    e.preventDefault();
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    const nik = normalizeNik(form.nik);
    const namaKaryawan = form.namaKaryawan.trim();
    const department = String(form.department || '').trim();
    const registrationId = String(form.registrationId || '').trim();
    const qrToken = String(form.qrToken || '').trim();
    const totalKeluarga = Number(form.totalKeluarga);
    if (!nik || nik.length < 2) { setNotice('NIK/nomor induk karyawan tidak valid.'); return; }
    if (!namaKaryawan) { setNotice('Nama karyawan wajib diisi.'); return; }
    if (!Number.isFinite(totalKeluarga) || totalKeluarga < 1) { setNotice('Total keluarga minimal 1.'); return; }

    const row = { nik, namaKaryawan, department, totalKeluarga: Math.floor(totalKeluarga) };
    if (registrationId) row.registrationId = registrationId;
    if (qrToken) row.qrToken = qrToken;

    if (editingNik) {
      const exists = families.some((f) => f.nik === nik && f.nik !== editingNik);
      if (exists) { setNotice('NIK sudah digunakan data lain.'); return; }
      const next = families.map((f) => f.nik === editingNik ? row : f);
      persistFamilies(next);
      if (nik !== editingNik && attendance[editingNik]) {
        const nextAtt = { ...attendance };
        nextAtt[nik] = nextAtt[editingNik];
        delete nextAtt[editingNik];
        persistAttendance(nextAtt);
      }
      addLog('Edit data', `${namaKaryawan} (${nik}) diperbarui.`);
      setNotice('Data keluarga diperbarui.');
    } else {
      const exists = families.some((f) => f.nik === nik);
      if (exists) { setNotice('NIK sudah terdaftar.'); return; }
      const next = [row, ...families];
      persistFamilies(next);
      addLog('Tambah data', `${namaKaryawan} (${nik}) ditambahkan.`);
      setNotice('Data keluarga ditambahkan.');
    }
    closeForm();
  }

  function deleteFamily(nik) {
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    const target = families.find((f) => f.nik === nik);
    if (!target) return;
    if (!window.confirm(`Hapus data keluarga ${target.namaKaryawan} (${nik})?`)) return;
    persistFamilies(families.filter((f) => f.nik !== nik));
    if (attendance[nik]) {
      const nextAtt = { ...attendance };
      delete nextAtt[nik];
      persistAttendance(nextAtt);
    }
    addLog('Hapus data', `${target.namaKaryawan} (${nik}) dihapus.`);
    setNotice('Data keluarga dihapus.');
  }

  function markPresent(nik) {
    if (!canOperate) { setNotice('Akses ditolak.'); return; }
    const target = families.find((f) => f.nik === nik);
    if (!target || attendance[nik]) return;
    const next = { ...attendance, [nik]: { time: new Date().toISOString(), by: session?.username || 'admin', source: 'manual', count: target.totalKeluarga } };
    persistAttendance(next);
    addLog('Catat hadir manual', `${target.namaKaryawan} (${nik}) ditandai hadir.`);
    setNotice(`${target.namaKaryawan} ditandai hadir.`);
  }

  function openAttModal(f) {
    if (!canOperate) { setNotice('Akses ditolak.'); return; }
    const rec = attendance[f.nik];
    if (!rec) return;
    setAttModal({
      nik: f.nik,
      nama: f.namaKaryawan,
      total: f.totalKeluarga,
      count: String(getRecordCount(f, rec)),
      table: rec.table || '',
      souvenir: Boolean(rec.souvenir),
    });
  }

  function saveAttModal(e) {
    e.preventDefault();
    if (!attModal) return;
    if (!canOperate) { setNotice('Akses ditolak.'); return; }
    const rec = attendance[attModal.nik];
    if (!rec) { setAttModal(null); return; }
    const count = Number(attModal.count);
    if (!Number.isFinite(count) || count < 1 || count > attModal.total) {
      setNotice(`Jumlah hadir harus antara 1 dan ${attModal.total}.`);
      return;
    }
    const table = String(attModal.table || '').trim();
    const next = {
      ...attendance,
      [attModal.nik]: { ...rec, count: Math.floor(count), table, souvenir: Boolean(attModal.souvenir) },
    };
    persistAttendance(next);
    addLog('Update kehadiran', `${attModal.nama} (${attModal.nik}): ${Math.floor(count)} orang${table ? `, meja ${table}` : ''}${attModal.souvenir ? ', souvenir sudah diambil' : ''}.`);
    setNotice('Detail kehadiran diperbarui.');
    setAttModal(null);
  }

  function toggleSouvenir(f) {
    if (!canOperate) { setNotice('Akses ditolak.'); return; }
    const rec = attendance[f.nik];
    if (!rec) return;
    const next = { ...attendance, [f.nik]: { ...rec, souvenir: !rec.souvenir } };
    persistAttendance(next);
    addLog('Souvenir', `${f.namaKaryawan} (${f.nik}) ${!rec.souvenir ? 'sudah' : 'belum'} mengambil souvenir.`);
    setNotice(`${f.namaKaryawan}: souvenir ${next[f.nik].souvenir ? 'ditandai sudah diambil' : 'ditandai belum diambil'}.`);
  }

  function openPwModal(target) {
    if (!target) return;
    if (target.username !== session?.username && !canManageUsers) { setNotice('Akses ditolak.'); return; }
    setPwForm({ current: '', next: '', confirm: '' });
    setPwModal({ username: target.username, name: target.name, self: target.username === session?.username });
  }

  function closePwModal() {
    setPwModal(null);
    setPwForm({ current: '', next: '', confirm: '' });
  }

  async function submitPw(e) {
    e.preventDefault();
    if (!pwModal) return;
    const target = users.find((u) => u.username === pwModal.username);
    if (!target) { setNotice('Akun tidak ditemukan.'); closePwModal(); return; }
    const nextPass = String(pwForm.next || '');
    if (nextPass.length < 6) { setNotice('Password baru minimal 6 karakter.'); return; }
    if (nextPass !== pwForm.confirm) { setNotice('Konfirmasi password baru tidak cocok.'); return; }

    // self change: prefer server
    if (pwModal.self) {
      try {
        await api.post('/api/change-password', { current: String(pwForm.current || ''), next: nextPass });
        // also update local copy
        const salt = generateSalt();
        const passwordHash = hashPassword(nextPass, salt);
        saveUsersState(users.map((u) => (u.username === target.username ? { ...u, salt, passwordHash } : u)));
        addLog('Ganti password', `Password akun ${target.username} diubah.`);
        setNotice(`Password akun ${target.username} berhasil diubah.`);
        closePwModal();
        return;
      } catch (err) {
        if (err?.status === 401) { setNotice('Password saat ini salah.'); return; }
        // fallback local below
      }
      if (!verifyPassword(pwForm.current, target)) {
        setNotice('Password saat ini salah.');
        return;
      }
    }

    const salt = generateSalt();
    const passwordHash = hashPassword(nextPass, salt);
    saveUsersState(users.map((u) => (u.username === target.username ? { ...u, salt, passwordHash } : u)));
    addLog('Ganti password', `Password akun ${target.username} diubah.`);
    setNotice(`Password akun ${target.username} berhasil diubah.`);
    closePwModal();
  }

  function handleEventBgChange(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) { setNotice('File background harus gambar.'); return; }
    if (file.size > 5 * 1024 * 1024) { setNotice('Ukuran gambar maksimal 5 MB.'); return; }
    const reader = new FileReader();
    reader.onload = () => setEventForm((p) => ({ ...p, displayBg: String(reader.result || '') }));
    reader.readAsDataURL(file);
  }

  function handleEventSoundChange(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('audio/')) { setNotice('File suara harus audio.'); return; }
    if (file.size > 1 * 1024 * 1024) { setNotice('Ukuran audio maksimal 1 MB.'); return; }
    const reader = new FileReader();
    reader.onload = () => setEventForm((p) => ({ ...p, successSound: String(reader.result || '') }));
    reader.readAsDataURL(file);
  }

  function testEventSound() {
    const src = eventForm.successSound;
    if (src) {
      const a = new Audio(src);
      a.volume = 1;
      a.play().catch(() => {});
      return;
    }
    playSuccessSound();
  }

  function openEventModal() {
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    setEventForm({ ...loadEvent() });
    setEventModal(true);
  }

  function saveEventForm(e) {
    e.preventDefault();
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    if (!eventForm.name.trim()) { setNotice('Nama acara wajib diisi.'); return; }
    try {
      const saved = saveEvent(eventForm);
      setEventForm(saved);
      addLog('Pengaturan acara', `Informasi acara diperbarui (${saved.name}).`);
      setNotice('Informasi acara disimpan.');
      setEventModal(false);
    } catch {
      setNotice('Gagal menyimpan. Coba pakai gambar/audio dengan ukuran lebih kecil.');
    }
  }

  function resetPresent(nik) {
    if (!canOperate) { setNotice('Akses ditolak.'); return; }
    const target = families.find((f) => f.nik === nik);
    if (!target || !attendance[nik]) return;
    if (!window.confirm(`Batalkan kehadiran ${target.namaKaryawan}?`)) return;
    const next = { ...attendance };
    delete next[nik];
    persistAttendance(next);
    addLog('Batalkan kehadiran', `${target.namaKaryawan} (${nik}) dibatalkan.`);
    setNotice(`Kehadiran ${target.namaKaryawan} dibatalkan.`);
  }

  function handleImportFile(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        const data = evt.target?.result;
        const XLSX = await import('xlsx');
        const workbook = XLSX.read(data, { type: 'array' });
        const sheetName = workbook.SheetNames[0];
        const sheet = workbook.Sheets[sheetName];
        const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });

        // Find header row (supports template with title rows)
        let headerIdx = -1;
        let colNik = -1, colNama = -1, colTotal = -1;
        let colDept = -1;
        let colRegId = -1;
        let colQrToken = -1;
        for (let i = 0; i < matrix.length; i++) {
          const row = (matrix[i] || []).map((c) => String(c).toLowerCase().trim());
          const nikIdx = row.findIndex((c) => c === 'nik' || c === 'nik karyawan' || c === 'no nik');
          const namaIdx = row.findIndex((c) => c === 'nama karyawan' || c === 'nama' || c === 'name');
          const totalIdx = row.findIndex((c) => c === 'total keluarga' || c === 'total' || c === 'jumlah keluarga' || c === 'anggota keluarga');
          const deptIdx = row.findIndex((c) => c === 'department' || c === 'departemen' || c === 'dept');
          const regIdx = row.findIndex((c) => c === 'registration id' || c === 'registrationid' || c === 'reg id' || c === 'regid' || c === 'id registrasi');
          const qrTokenIdx = row.findIndex((c) => c === 'qr token' || c === 'qrtoken' || c === 'qr code' || c === 'qrcode' || c === 'token qr' || c === 'kode qr' || c === 'token');
          if (nikIdx !== -1 && namaIdx !== -1) {
            headerIdx = i;
            colNik = nikIdx;
            colNama = namaIdx;
            colTotal = totalIdx;
            colDept = deptIdx;
            colRegId = regIdx;
            colQrToken = qrTokenIdx;
            break;
          }
        }

        if (headerIdx === -1) {
          setNotice('Import gagal. Kolom wajib tidak ditemukan: NIK dan Nama Karyawan.');
          return;
        }

        const valid = [];
        const issues = [];
        const seenNik = new Set();
        for (let i = headerIdx + 1; i < matrix.length; i++) {
          const row = matrix[i] || [];
          if (row.every((c) => String(c ?? '').trim() === '')) continue;
          const nik = normalizeNik(row[colNik] ?? '');
          const namaKaryawan = String(row[colNama] ?? '').replace(/\|/g, ' ').trim();
          const department = colDept !== -1 ? String(row[colDept] ?? '').trim() : '';
          const registrationId = colRegId !== -1 ? String(row[colRegId] ?? '').trim() : '';
          const qrToken = colQrToken !== -1 ? String(row[colQrToken] ?? '').trim() : '';
          const totalRaw = colTotal !== -1 ? String(row[colTotal] ?? '').trim() : '';
          let totalKeluarga = 1;
          if (totalRaw !== '') totalKeluarga = Number(totalRaw.replace(/[^0-9]/g, ''));
          const reasons = [];
          if (!nik) reasons.push('NIK kosong');
          if (!namaKaryawan) reasons.push('Nama kosong');
          if (totalRaw !== '' && (!Number.isFinite(totalKeluarga) || totalKeluarga < 1)) reasons.push('Total keluarga tidak valid');
          if (nik && seenNik.has(nik.toLowerCase())) reasons.push('NIK duplikat di file');
          if (reasons.length > 0) {
            issues.push({ row: i + 1, nik: nik || '-', nama: namaKaryawan || '-', reason: reasons.join(', ') });
            continue;
          }
          seenNik.add(nik.toLowerCase());
          const rowData = { nik, namaKaryawan, department, totalKeluarga: Math.floor(totalKeluarga) };
          if (registrationId) rowData.registrationId = registrationId;
          if (qrToken) rowData.qrToken = qrToken;
          valid.push(rowData);
        }

        if (valid.length === 0 && issues.length === 0) {
          setNotice('File kosong. Tidak ada data untuk diimport.');
          return;
        }
        setImportPreview({ fileName: file.name, valid, issues });
      } catch (err) {
        console.error(err);
        setNotice('Gagal membaca file. Gunakan CSV/XLS/XLSX dengan kolom yang benar.');
      }
    };
    reader.readAsArrayBuffer(file);
  }

  function applyImport() {
    if (!importPreview) return;
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    const clean = sanitizeFamilies(importPreview.valid);
    if (clean.length === 0) {
      setNotice('Tidak ada data valid untuk diimport.');
      return;
    }
    const skipped = importPreview.issues.length;
    persistFamilies(clean);
    // keep attendance only for NIKs that still exist
    const nextAtt = {};
    for (const f of clean) {
      if (attendance[f.nik]) nextAtt[f.nik] = attendance[f.nik];
    }
    persistAttendance(nextAtt);
    addLog('Import data', `Import ${clean.length} keluarga dari file ${importPreview.fileName}${skipped ? ` (${skipped} baris bermasalah dilewati)` : ''}.`);
    setNotice(`Berhasil import ${clean.length} data keluarga${skipped ? `, ${skipped} baris bermasalah dilewati` : ''}.`);
    setImportPreview(null);
  }

  function resetToDefault() {
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    if (!window.confirm('Kosongkan semua data peserta? Data import akan dihapus.')) return;
    persistFamilies(DEFAULT_FAMILIES);
    addLog('Reset data', 'Data peserta dikosongkan.');
    setNotice('Data peserta dikosongkan. Silakan import data asli.');
  }

  function saveUsersState(next) {
    const clean = sanitizeUsers(next);
    setUsers(clean);
    saveUsers(clean);
    return clean;
  }

  function addUser(e) {
    e.preventDefault();
    if (!canManageUsers) { setNotice('Akses ditolak.'); return; }
    const username = userForm.username.trim().toLowerCase();
    const password = String(userForm.password || '');
    const name = userForm.name.trim() || username;
    const role = ['admin', 'petugas', 'viewer'].includes(userForm.role) ? userForm.role : 'viewer';
    const gate = role === 'petugas' ? String(userForm.gate || '').trim() : '';
    if (!username || !password) { setNotice('Username dan password akun wajib diisi.'); return; }
    if (password.length < 6) { setNotice('Password akun minimal 6 karakter.'); return; }
    if (role === 'petugas' && !gate) { setNotice('Pilih gate untuk akun petugas.'); return; }
    if (users.some((u) => u.username === username)) { setNotice('Username sudah digunakan.'); return; }
    const salt = generateSalt();
    const passwordHash = hashPassword(password, salt);
    saveUsersState([{ username, role, name, salt, passwordHash, gate }, ...users]);
    addLog('Tambah akun', `Akun ${username} (${ROLE_LABELS[role]}${gate ? `, Gate ${gate}` : ''}) ditambahkan.`);
    setUserForm({ username: '', password: '', name: '', role: 'petugas', gate: '' });
    setNotice('Akun berhasil ditambahkan.');
  }

  function deleteUser(username) {
    if (!canManageUsers) { setNotice('Akses ditolak.'); return; }
    if (username === session?.username) { setNotice('Tidak bisa menghapus akun yang sedang login.'); return; }
    const target = users.find((u) => u.username === username);
    if (!target) return;
    if (!window.confirm(`Hapus akun ${target.username}?`)) return;
    const next = users.filter((u) => u.username !== username);
    if (!next.some((u) => u.role === 'admin')) { setNotice('Harus ada minimal 1 akun admin.'); return; }
    saveUsersState(next);
    addLog('Hapus akun', `Akun ${username} dihapus.`);
    setNotice('Akun dihapus.');
  }

  function updateUserRole(username, role) {
    if (!canManageUsers) { setNotice('Akses ditolak.'); return; }
    const next = users.map((u) => u.username === username ? { ...u, role, gate: role === 'petugas' ? (u.gate || '') : '' } : u);
    if (!next.some((u) => u.role === 'admin')) { setNotice('Harus ada minimal 1 akun admin.'); return; }
    saveUsersState(next);
    addLog('Ubah role', `Role ${username} diubah ke ${ROLE_LABELS[role]}.`);
    setNotice('Role akun diperbarui.');
  }

  function updateUserGate(username, gate) {
    if (!canManageUsers) { setNotice('Akses ditolak.'); return; }
    const next = users.map((u) => u.username === username ? { ...u, gate: String(gate || '').trim() } : u);
    saveUsersState(next);
    addLog('Ubah gate petugas', `Gate akun ${username} diubah ke ${gate || '-'}.`);
    setNotice('Gate petugas diperbarui.');
  }

  function downloadTemplate() {
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    const exampleRows = [
      ['F443266493DC43F383569B3A2B7A77FB', '3201010101800001', 'Budi Santoso', 'Produksi', 4],
      ['A1B2C3D4E5F60718293A4B5C6D7E8F90', '3201010202850002', 'Agus Wijaya', 'Operasional', 3],
      ['11223344556677889900AABBCCDDEEFF', '3201010303900003', 'Rina Lestari', 'HR & GA', 2],
    ];
    const rowsHtml = exampleRows.map((r, idx) => `
      <tr style="background:${idx % 2 === 0 ? '#ffffff' : '#fcfaf9'};">
        <td style="padding:10px 12px;border:1px solid #e8e2de;mso-number-format:'\\@';">${r[0]}</td>
        <td style="padding:10px 12px;border:1px solid #e8e2de;mso-number-format:'\\@';">${r[1]}</td>
        <td style="padding:10px 12px;border:1px solid #e8e2de;">${r[2]}</td>
        <td style="padding:10px 12px;border:1px solid #e8e2de;">${r[3]}</td>
        <td style="padding:10px 12px;border:1px solid #e8e2de;text-align:center;">${r[4]}</td>
      </tr>`).join('');

    const html = `
      <html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
      <head>
        <meta charset="UTF-8" />
        <!--[if gte mso 9]><xml><x:ExcelWorkbook><x:ExcelWorksheets><x:ExcelWorksheet>
        <x:Name>Template Import</x:Name>
        <x:WorksheetOptions><x:DisplayGridlines/></x:WorksheetOptions>
        </x:ExcelWorksheet></x:ExcelWorksheets></x:ExcelWorkbook></xml><![endif]-->
      </head>
      <body>
                <table style="border-collapse:collapse;width:100%;margin-bottom:14px;">
          <tr><td colspan="6" style="padding:18px 12px;background:#c92a2a;color:#ffffff;font-size:18px;font-weight:700;border:1px solid #c92a2a;">HADIR - Template Import Data Peserta</td></tr>
          <tr><td colspan="6" style="padding:10px 12px;background:#fdf7f7;color:#5f5c58;font-size:11px;border:1px solid #eadedd;line-height:1.6;">
            Petunjuk: Isi data mulai baris ke-4. Kolom wajib: <b>NIK</b>, <b>Nama Karyawan</b>, <b>Total Keluarga</b> (termasuk karyawan). Kolom opsional: <b>Registration ID</b>, <b>Department</b>, <b>QR Token</b>. Jangan ubah nama kolom. Hapus baris contoh jika tidak diperlukan.
          </td></tr>
        </table>
        <table style="border-collapse:collapse;width:100%;font-size:11px;">
          <thead>
            <tr style="background:#1c1a17;color:#ffffff;">
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:left;">Registration ID</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:left;">NIK</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:left;">Nama Karyawan</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:left;">Department</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:center;">Total Keluarga</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:left;">QR Token</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <table style="border-collapse:collapse;width:100%;margin-top:14px;">
          <tr><td colspan="6" style="padding:10px 12px;color:#7a7772;font-size:10px;border:1px solid #e8e2de;background:#fcfcfa;">Registration ID: ID pendaftaran (mis. FD27-00001). QR Token: isi/token QR lama (jika ada) agar QR lama bisa divalidasi saat scan. Total Keluarga = jumlah orang termasuk karyawan.</td></tr>
        </table>
      </body>
      </html>`;

    const blob = new Blob(['\ufeff', html], { type: 'application/vnd.ms-excel;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'template-import-absensi.xls';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    addLog('Template', 'Download template import XLS.');
  }

  function backupData() {
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    const payload = {
      app: 'hadir-absensi',
      version: 2,
      exportedAt: new Date().toISOString(),
      event: loadEvent(),
      families,
      attendance,
      logs,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `backup-hadir-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    addLog('Backup', 'Backup data diunduh.');
    setNotice('Backup data berhasil diunduh.');
  }

  function handleRestoreFile(e) {
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (evt) => {
      try {
        const parsed = JSON.parse(String(evt.target?.result || ''));
        const nextFamilies = sanitizeFamilies(parsed.families);
        const nextAttendance = parsed.attendance && typeof parsed.attendance === 'object' ? parsed.attendance : {};
        const nextLogs = Array.isArray(parsed.logs) ? parsed.logs : [];
        if (nextFamilies.length === 0) {
          setNotice('Restore gagal. File backup tidak valid.');
          return;
        }
        if (!window.confirm(`Restore backup berisi ${nextFamilies.length} keluarga? Data saat ini akan diganti.`)) return;
        persistFamilies(nextFamilies);
        // keep only attendance for existing families
        const cleanAtt = {};
        for (const f of nextFamilies) {
          if (nextAttendance[f.nik]) cleanAtt[f.nik] = nextAttendance[f.nik];
        }
        persistAttendance(cleanAtt);
        if (parsed.event && typeof parsed.event === 'object') {
          const restoredEvent = saveEvent(parsed.event);
          setEventForm({ ...restoredEvent });
        }
        const mergedLogs = [{ time: new Date().toISOString(), action: 'Restore', detail: `Restore dari ${file.name} (${nextFamilies.length} keluarga).` }, ...nextLogs].slice(0, 200);
        setLogs(mergedLogs);
        saveLogs(mergedLogs);
        setNotice(`Restore berhasil: ${nextFamilies.length} keluarga.`);
      } catch (err) {
        console.error(err);
        setNotice('Restore gagal. Pastikan file backup JSON valid.');
      }
    };
    reader.readAsText(file);
  }

  function exportXls() {
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    const now = new Intl.DateTimeFormat('id-ID', { dateStyle: 'full', timeStyle: 'short' }).format(new Date());
    const evName = event.name || DEFAULT_EVENT.name;
    const rowsHtml = families.map((f, idx) => {
      const rec = attendance[f.nik];
      const status = rec ? 'Sudah Hadir' : 'Belum Hadir';
      const statusColor = rec ? '#1f6a41' : '#8a6a64';
      const statusBg = rec ? '#eef7f1' : '#faf7f6';
      const time = rec ? formatTime(rec.time) : '-';
      const hadirAktual = rec ? getRecordCount(f, rec) : '-';
      const meja = rec?.table || '-';
      const souvenir = rec ? (rec.souvenir ? 'Ya' : 'Belum') : '-';
      const gate = rec?.gate ? `Gate ${rec.gate}` : '-';
      const petugasScan = rec?.byName || rec?.by || '-';
      const rowBg = idx % 2 === 0 ? '#ffffff' : '#fcfaf9';
      return `
        <tr style="background:${rowBg};">
          <td style="padding:10px 12px;border:1px solid #e8e2de;text-align:center;">${idx + 1}</td>
          <td style="padding:10px 12px;border:1px solid #e8e2de;mso-number-format:'\\@';">${f.registrationId || '-'}</td>
          <td style="padding:10px 12px;border:1px solid #e8e2de;">${f.namaKaryawan}</td>
          <td style="padding:10px 12px;border:1px solid #e8e2de;mso-number-format:'\\@';">${f.nik}</td>
          <td style="padding:10px 12px;border:1px solid #e8e2de;">${f.department || '-'}</td>
          <td style="padding:10px 12px;border:1px solid #e8e2de;text-align:center;">${f.totalKeluarga}</td>
          <td style="padding:10px 12px;border:1px solid #e8e2de;text-align:center;">${hadirAktual}</td>
          <td style="padding:10px 12px;border:1px solid #e8e2de;text-align:center;">${meja}</td>
          <td style="padding:10px 12px;border:1px solid #e8e2de;text-align:center;">${souvenir}</td>
          <td style="padding:10px 12px;border:1px solid #e8e2de;text-align:center;">${gate}</td>
          <td style="padding:10px 12px;border:1px solid #e8e2de;">${petugasScan}</td>
          <td style="padding:10px 12px;border:1px solid #e8e2de;text-align:center;color:${statusColor};background:${statusBg};font-weight:700;">${status}</td>
          <td style="padding:10px 12px;border:1px solid #e8e2de;">${time}</td>
        </tr>`;
    }).join('');

    const html = `
      <html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
      <head>
        <meta charset="UTF-8" />
        <!--[if gte mso 9]><xml><x:ExcelWorkbook><x:ExcelWorksheets><x:ExcelWorksheet>
        <x:Name>Rekap Absensi</x:Name>
        <x:WorksheetOptions><x:DisplayGridlines/></x:WorksheetOptions>
        </x:ExcelWorksheet></x:ExcelWorksheets></x:ExcelWorkbook></xml><![endif]-->
      </head>
      <body>
        <table style="border-collapse:collapse;width:100%;margin-bottom:16px;">
          <tr><td colspan="13" style="padding:18px 12px;background:#c92a2a;color:#ffffff;font-size:20px;font-weight:700;border:1px solid #c92a2a;">HADIR - ${evName}</td></tr>
          <tr><td colspan="13" style="padding:10px 12px;background:#fdf7f7;color:#5f5c58;font-size:11px;border:1px solid #eadedd;">Diekspor: ${now} &nbsp;|&nbsp; Total keluarga: ${stats.totalKeluarga} &nbsp;|&nbsp; Total orang: ${stats.totalOrang} &nbsp;|&nbsp; Sudah hadir: ${stats.hadirKeluarga} keluarga (${stats.hadirOrang} orang) &nbsp;|&nbsp; Belum hadir: ${stats.belumKeluarga} keluarga</td></tr>
        </table>
        <table style="border-collapse:collapse;width:100%;font-size:11px;">
          <thead>
            <tr style="background:#1c1a17;color:#ffffff;">
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:center;width:50px;">No</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:left;">Registration ID</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:left;">Nama Karyawan</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:left;">NIK</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:left;">Department</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:center;">Total Keluarga</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:center;">Hadir Aktual</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:center;">Meja</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:center;">Souvenir</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:center;">Gate</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:left;">Petugas Scan</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:center;">Status</th>
              <th style="padding:11px 12px;border:1px solid #1c1a17;text-align:left;">Waktu Check-in</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <table style="border-collapse:collapse;width:100%;margin-top:14px;">
          <tr><td colspan="13" style="padding:10px 12px;color:#7a7772;font-size:10px;border:1px solid #e8e2de;background:#fcfcfa;">&copy; 2026 Prasasti Group - Hadir - ${evName}</td></tr>
        </table>
      </body>
      </html>`;

    const blob = new Blob(['\ufeff', html], { type: 'application/vnd.ms-excel;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'rekap-absensi-keluarga.xls';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    addLog('Export', 'Export rekap XLS.');
  }

  function exportCsv() {
    if (!canManageData) { setNotice('Akses ditolak.'); return; }
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['No', 'Registration ID', 'Nama Karyawan', 'NIK', 'Department', 'Total Keluarga', 'Hadir Aktual', 'Meja', 'Souvenir', 'Gate', 'Petugas Scan', 'Status', 'Waktu Check-in'];
    const lines = [header.map(esc).join(',')];
    families.forEach((f, idx) => {
      const rec = attendance[f.nik];
      lines.push([
        idx + 1,
        f.registrationId || '-',
        f.namaKaryawan,
        f.nik,
        f.department || '-',
        f.totalKeluarga,
        rec ? getRecordCount(f, rec) : '-',
        rec?.table || '-',
        rec ? (rec.souvenir ? 'Ya' : 'Belum') : '-',
        rec?.gate ? `Gate ${rec.gate}` : '-',
        rec?.byName || rec?.by || '-',
        rec ? 'Sudah Hadir' : 'Belum Hadir',
        rec ? formatTime(rec.time) : '-',
      ].map(esc).join(','));
    });
    const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rekap-absensi-keluarga-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    addLog('Export', 'Export rekap CSV.');
    setNotice('Export CSV berhasil diunduh.');
  }

  function shareViaWhatsApp() {
    const family = findByNik(families, shareNik);
    if (!family) { setNotice('Pilih keluarga terlebih dahulu.'); return; }
    const settings = loadEvent();
    const lines = [
      `Yth. Bapak/Ibu ${family.namaKaryawan},`,
      '',
      `Anda diundang ke ${settings.name}.`,
    ];
    if (settings.date || settings.time) lines.push(`Waktu: ${[settings.date, settings.time].filter(Boolean).join(', ')}`);
    if (settings.venue) lines.push(`Lokasi: ${settings.venue}`);
    lines.push(
      '',
      'Silakan buka tautan berikut untuk menampilkan QR check-in keluarga Anda:',
      `${window.location.origin}/`,
      `Registration ID: ${family.registrationId || '-'}`,
      `NIK: ${family.nik}`,
      `Total keluarga: ${family.totalKeluarga} orang`,
      '',
      'Tunjukkan QR kepada petugas saat check-in di lokasi acara.',
    );
    const url = `https://wa.me/?text=${encodeURIComponent(lines.join('\n'))}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  return (
    <div className="app">
      <div className="top-rule" aria-hidden="true" />
      <header className="header">
        <div className="shell shell-wide header-inner">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true"><span /></span>
            <div className="brand-text">
              <span className="brand-name">Hadir</span>
              <span className="brand-sub">Dashboard Admin</span>
            </div>
          </div>
          {session ? (
            <div className="admin-userbar">
              <span className="admin-userpill">{session.name} · {ROLE_LABELS[session.role]}</span>
              <button type="button" className="btn-ghost-admin" onClick={() => openPwModal(currentUser)}>Ganti Password</button>
              <button type="button" className="btn-ghost-admin" onClick={logoutAdmin}>Keluar</button>
            </div>
          ) : null}
        </div>
      </header>

      <main className="main">
        <div className="shell shell-wide">
          {!session ? (
            <div className="admin-login">
              <div className="welcome-block">
                <p className="eyebrow">Akses Sistem</p>
                <h1 className="page-title">Masuk dashboard.</h1>
                <p className="lead">Halaman ini khusus pengelola acara.</p>
              </div>
              <div className="card">
                <form className="form" onSubmit={handleLogin}>
                  <label className="field" htmlFor="admin-user">
                    <span className="field-label">Username</span>
                    <input
                      id="admin-user"
                      className="input"
                      type="text"
                      value={loginUsername}
                      onChange={(e) => { setLoginUsername(e.target.value); if (error) setError(''); }}
                      placeholder="Masukkan username"
                      autoComplete="username"
                    />
                  </label>
                  <label className="field" htmlFor="admin-pass">
                    <span className="field-label">Password</span>
                    <input
                      id="admin-pass"
                      className={`input ${error ? 'input-error' : ''}`}
                      type="password"
                      value={password}
                      onChange={(e) => { setPassword(e.target.value); if (error) setError(''); }}
                      placeholder="Masukkan password"
                      autoComplete="current-password"
                    />
                  </label>
                  {error ? <p className="field-error" role="alert">{error}</p> : null}
                  <button type="submit" className="btn-primary">Masuk</button>
                </form>
              </div>
            </div>
          ) : showQrSheet ? (
            <div className="qr-sheet-view">
              <div className="qr-sheet-toolbar no-print">
                <button type="button" className="back-btn" onClick={() => setShowQrSheet(false)}>
                  <IconArrowLeft />
                  <span>Kembali</span>
                </button>
                <div className="qr-sheet-toolbar-right">
                  <select
                    className="input input-select qr-sheet-select"
                    value={shareNik}
                    onChange={(e) => setShareNik(e.target.value)}
                    aria-label="Pilih keluarga untuk dibagikan via WhatsApp"
                  >
                    <option value="">Pilih keluarga untuk WhatsAppâ€¦</option>
                    {families.map((f) => (
                      <option key={f.nik} value={f.nik}>{f.namaKaryawan} ({f.nik})</option>
                    ))}
                  </select>
                  <button type="button" className="btn-secondary" onClick={shareViaWhatsApp} disabled={!shareNik}>Bagikan via WhatsApp</button>
                  <button type="button" className="btn-primary" onClick={() => window.print()}>Cetak / Simpan PDF</button>
                </div>
              </div>
              <p className="qr-sheet-hint no-print">
                Tips: klik <strong>Cetak / Simpan PDF</strong>, lalu pilih tujuan <strong>Simpan sebagai PDF</strong> untuk mendapatkan kartu QR seluruh keluarga.
              </p>
              {families.length === 0 ? (
                <div className="card">
                  <p className="admin-empty">Belum ada data peserta. Import data terlebih dahulu untuk membuat kartu QR.</p>
                </div>
              ) : (
                <div className="qr-sheet">
                  <div className="qr-sheet-head">
                    <h1>{event.name}</h1>
                    <p>Kartu QR Check-in Keluarga · {families.length.toLocaleString('id-ID')} keluarga</p>
                  </div>
                  <div className="qr-cards-grid">
                    {families.map((f) => (
                      <div className="qr-print-card" key={f.nik}>
                        <div className="qr-print-qr">
                          <QRCode
                            value={getQrValue(f)}
                            size={148}
                            style={{ width: '100%', height: 'auto' }}
                            viewBox="0 0 256 256"
                            fgColor="#1c1a17"
                            bgColor="#FFFFFF"
                            level="M"
                          />
                        </div>
                        <p className="qr-print-name">Keluarga Bapak/Ibu {f.namaKaryawan}</p>
                        <p className="qr-print-meta">NIK {f.nik}{f.department ? ` · ${f.department}` : ''}</p>
                        {f.registrationId ? <p className="qr-print-meta">Reg. ID: {f.registrationId}</p> : null}
                        <p className="qr-print-meta">{f.totalKeluarga} anggota keluarga</p>
                        <p className="qr-print-note">Tunjukkan QR ini ke petugas saat check-in.</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="admin-screen">
              <div className="admin-head">
                <div>
                  <p className="eyebrow">Dashboard</p>
                  <h1 className="page-title page-title-home">
                    <span className="title-soft">Rekap kehadiran</span>
                    <span className="title-name">{event.name}</span>
                  </h1>
                </div>
                <div className="admin-head-actions">
                  {canManageUsers ? <button type="button" className="btn-ghost-admin" onClick={() => { const el = document.querySelector('[data-section="petugas"]'); if (el) el.scrollIntoView({behavior:'smooth', block:'start'}); }}>Daftar Petugas</button> : null}
                  {canManageData ? <button type="button" className="btn-ghost-admin" onClick={openEventModal}>Pengaturan Acara</button> : null}
                  {canManageData ? <button type="button" className="btn-ghost-admin" onClick={() => { setShareNik(''); setShowQrSheet(true); }}>QR &amp; Undangan</button> : null}
                  {canManageData ? <button type="button" className="btn-ghost-admin" onClick={downloadTemplate}>Template XLS</button> : null}
                  {canManageData ? (
                    <label className="btn-ghost-admin file-btn">
                      Import CSV/XLS
                      <input type="file" accept=".csv,.xlsx,.xls" onChange={handleImportFile} hidden />
                    </label>
                  ) : null}
                  {canManageData ? <button type="button" className="btn-ghost-admin" onClick={backupData}>Backup</button> : null}
                  {canManageData ? (
                    <label className="btn-ghost-admin file-btn">
                      Restore
                      <input type="file" accept=".json" onChange={handleRestoreFile} hidden />
                    </label>
                  ) : null}
                  {canManageData ? <button type="button" className="btn-ghost-admin" onClick={openAdd}>Tambah</button> : null}
                  {canManageData ? <button type="button" className="btn-ghost-admin" onClick={exportCsv}>Export CSV</button> : null}
                  {canManageData ? <button type="button" className="btn-primary btn-primary-sm" onClick={exportXls}>Export XLS</button> : null}
                </div>
              </div>

              {usingDefaultPassword ? (
                <div className="notice notice-warn" role="alert">
                  <span className="notice-dot" aria-hidden="true" />
                  <p>Anda masih menggunakan password default. Segera ganti password melalui tombol <strong>Ganti Password</strong> di kanan atas.</p>
                </div>
              ) : null}
              {notice ? <div className="notice" role="status"><span className="notice-dot" aria-hidden="true" /><p>{notice}</p></div> : null}

              <div className="admin-stats">
                <div className="admin-stat">
                  <p className="admin-stat-label">Total keluarga</p>
                  <p className="admin-stat-value">{stats.totalKeluarga.toLocaleString('id-ID')}</p>
                  <p className="admin-stat-note">{stats.totalOrang.toLocaleString('id-ID')} orang</p>
                </div>
                <div className="admin-stat admin-stat-accent">
                  <p className="admin-stat-label">Sudah hadir</p>
                  <p className="admin-stat-value">{stats.hadirKeluarga.toLocaleString('id-ID')}</p>
                  <p className="admin-stat-note">{stats.hadirOrang.toLocaleString('id-ID')} orang</p>
                </div>
                <div className="admin-stat">
                  <p className="admin-stat-label">Belum hadir</p>
                  <p className="admin-stat-value">{stats.belumKeluarga.toLocaleString('id-ID')}</p>
                  <p className="admin-stat-note">keluarga</p>
                </div>
              </div>

              <div className="card admin-table-card">
                <div className="admin-toolbar">
                  <div className="admin-search-wrap">
                    <label className="field-label" htmlFor="admin-search">Cari peserta</label>
                    <input id="admin-search" className="input" type="text" placeholder="Cari NIK, nama, department, atau Registration ID..." value={query} onChange={(e) => setQuery(e.target.value)} />
                  </div>
                  <div className="admin-filter-wrap">
                    <span className="field-label">Filter status</span>
                    <div className="admin-filters">
                      <button type="button" className={`filter-chip ${filter === 'all' ? 'filter-chip-active' : ''}`} onClick={() => setFilter('all')}>Semua</button>
                      <button type="button" className={`filter-chip ${filter === 'present' ? 'filter-chip-active' : ''}`} onClick={() => setFilter('present')}>Sudah hadir</button>
                      <button type="button" className={`filter-chip ${filter === 'pending' ? 'filter-chip-active' : ''}`} onClick={() => setFilter('pending')}>Belum hadir</button>
                    </div>
                  </div>
                  <div className="admin-filter-wrap">
                    <label className="field-label" htmlFor="admin-dept">Department</label>
                    <select id="admin-dept" className="input input-select" value={deptFilter} onChange={(e) => setDeptFilter(e.target.value)}>
                      <option value="all">Semua department</option>
                      {departmentOptions.map((d) => <option key={d} value={d}>{d}</option>)}
                    </select>
                  </div>
                  <div className="admin-sort-wrap">
                    <label className="field-label" htmlFor="admin-sort">Urutkan</label>
                    <div className="admin-sort-controls">
                      <select id="admin-sort" className="input input-select" value={sortBy} onChange={(e) => setSortBy(e.target.value)}>
                        <option value="nama">Nama</option>
                        <option value="nik">NIK</option>
                        <option value="department">Department</option>
                        <option value="total">Total keluarga</option>
                        <option value="status">Status</option>
                        <option value="waktu">Waktu check-in</option>
                      </select>
                      <button type="button" className="btn-ghost-admin sort-dir-btn" onClick={() => setSortDir((d) => d === 'asc' ? 'desc' : 'asc')}>
                        {sortDir === 'asc' ? 'Naik' : 'Turun'}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="admin-result-meta">
                  <span>Menampilkan {pagedRows.length.toLocaleString('id-ID')} dari {rows.length.toLocaleString('id-ID')} hasil ({families.length.toLocaleString('id-ID')} keluarga)</span>
                  {canManageData ? <button type="button" className="link-btn" onClick={resetToDefault}>Kosongkan data</button> : <span />}
                </div>

                <div className="admin-table-wrap">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>Nama Karyawan</th>
                        <th>NIK</th>
                        <th>Registration ID</th>
                        <th>Department</th>
                        <th>Total</th>
                        <th>Status</th>
                        <th>Gate / Petugas</th>
                        <th>Waktu Check-in</th>
                        {canOperate ? <th>Aksi</th> : null}
                      </tr>
                    </thead>
                    <tbody>
                      {pagedRows.map((f) => {
                        const rec = attendance[f.nik];
                        return (
                          <tr key={f.nik}>
                            <td><span className="td-name">{f.namaKaryawan}</span></td>
                            <td className="td-mono">{f.nik}</td>
                            <td className="td-mono" title={f.registrationId || ''}>{f.registrationId || '-'}</td>
                            <td>{f.department || '-'}</td>
                            <td>{f.totalKeluarga} orang</td>
                            <td>
                              <span className={`status-pill ${rec ? 'status-pill-present' : 'status-pill-pending'}`}>
                                <span className="status-dot" aria-hidden="true" />
                                {rec ? 'Sudah hadir' : 'Belum'}
                              </span>
                              {rec ? (
                                <span className="td-sub">
                                  {getRecordCount(f, rec)} org{rec.table ? ` · Meja ${rec.table}` : ''}{rec.souvenir ? ' · Souvenir ✓' : ''}
                                </span>
                              ) : null}
                            </td>
                                                        <td className="td-sub">
                              {rec ? (<>
                                <div>{rec.gate ? `Gate ${rec.gate}` : '-'}</div>
                                <div>{rec.byName || rec.by || '-'}</div>
                              </>) : '-'}
                            </td>
                            <td className="td-time">{rec ? formatTime(rec.time) : '-'}</td>
                            {canOperate ? (
                              <td>
                                <div className="row-actions">
                                  {rec ? (
                                    <button type="button" className="btn-small btn-small-muted" onClick={() => resetPresent(f.nik)}>Batalkan</button>
                                  ) : (
                                    <button type="button" className="btn-small" onClick={() => markPresent(f.nik)}>Hadirkan</button>
                                  )}
                                  {rec ? (
                                    <button type="button" className="btn-small btn-small-muted" onClick={() => openAttModal(f)}>Detail</button>
                                  ) : null}
                                  {rec ? (
                                    <button type="button" className={`btn-small ${rec.souvenir ? '' : 'btn-small-muted'}`} onClick={() => toggleSouvenir(f)}>
                                      {rec.souvenir ? 'Souvenir ✓' : 'Souvenir'}
                                    </button>
                                  ) : null}
                                  {canManageData ? <button type="button" className="btn-small btn-small-muted" onClick={() => openEdit(f)}>Edit</button> : null}
                                  {canManageData ? <button type="button" className="btn-small btn-small-danger" onClick={() => deleteFamily(f.nik)}>Hapus</button> : null}
                                </div>
                              </td>
                            ) : null}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  {rows.length === 0 ? <div className="admin-empty">{families.length === 0 ? 'Belum ada data peserta. Silakan import CSV/XLS.' : 'Tidak ada data yang cocok.'}</div> : null}
                </div>

                <div className="pagination">
                  <div className="pagination-left">
                    <span className="pagination-info">Halaman {safePage} dari {totalPages}</span>
                    <label className="page-size-label">
                      <span>Tampil</span>
                      <select className="input input-select page-size-select" value={pageSize} onChange={(e) => setPageSize(Number(e.target.value))}>
                        <option value={10}>10</option>
                        <option value={20}>20</option>
                        <option value={50}>50</option>
                        <option value={100}>100</option>
                      </select>
                    </label>
                  </div>
                  <div className="pagination-right">
                    <button type="button" className="btn-ghost-admin" onClick={() => setPage(1)} disabled={safePage === 1}>Awal</button>
                    <button type="button" className="btn-ghost-admin" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={safePage === 1}>Sebelumnya</button>
                    <button type="button" className="btn-ghost-admin" onClick={() => setPage((p) => Math.min(totalPages, p + 1))} disabled={safePage === totalPages}>Berikutnya</button>
                    <button type="button" className="btn-ghost-admin" onClick={() => setPage(totalPages)} disabled={safePage === totalPages}>Akhir</button>
                  </div>
                </div>
              </div>

              <div className="card admin-log-card">
                <div className="panel-header">
                  <p className="panel-label">Aktivitas</p>
                  <h2 className="panel-title">Log aktivitas</h2>
                </div>
                {logs.length === 0 ? (
                  <p className="admin-empty-inline">Belum ada aktivitas.</p>
                ) : (
                  <ul className="log-list">
                    {logs.slice(0, 20).map((log, i) => (
                      <li className="log-item log-item-wide" key={i}>
                        <span className="log-time">{formatTime(log.time)}</span>
                        <span className="log-action">{log.action}</span>
                        <span className="log-detail">{log.actor ? `${log.actor} - ${log.detail}` : log.detail}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {canManageUsers ? (
                <div className="card admin-log-card">
                  <div className="panel-header">
                    <p className="panel-label">Akun</p>
                  <h2 className="panel-title" data-section="petugas">Daftar Petugas / Akun</h2>
                  <p className="panel-desc">Atur akses pengguna dashboard: Admin, Petugas, atau Viewer.</p>
                </div>

                <div className="card" style={{marginBottom:16}}>
                  <p className="panel-label">Gate</p>
                  <h3 className="panel-title" style={{fontSize:18}}>Daftar Gate Petugas</h3>
                  <div className="detail-rows">
                    {[1,2,3,4,5,6].map((g) => {
                      const u = users.find((x) => x.role === 'petugas' && String(x.gate) === String(g));
                      return (
                        <div key={g} className="detail-row">
                          <span className="detail-key">Gate {g}</span>
                          <span className="detail-val">{u ? <><strong>{u.name}</strong> <span className="td-muted">({u.username})</span></> : <span className="td-muted">Belum ada petugas</span>}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>

                  <form className="user-form" onSubmit={addUser}>
                    <label className="field">
                      <span className="field-label">Nama</span>
                      <input className="input" value={userForm.name} onChange={(e) => setUserForm((p) => ({ ...p, name: e.target.value }))} placeholder="Nama pengguna" />
                    </label>
                    <label className="field">
                      <span className="field-label">Username</span>
                      <input className="input" value={userForm.username} onChange={(e) => setUserForm((p) => ({ ...p, username: e.target.value }))} placeholder="username" />
                    </label>
                    <label className="field">
                      <span className="field-label">Password</span>
                      <input className="input" type="text" value={userForm.password} onChange={(e) => setUserForm((p) => ({ ...p, password: e.target.value }))} placeholder="Password" />
                    </label>
                    <label className="field">
                      <span className="field-label">Role</span>
                      <select className="input input-select" value={userForm.role} onChange={(e) => setUserForm((p) => ({ ...p, role: e.target.value, gate: e.target.value === 'petugas' ? p.gate : '' }))}>
                        <option value="admin">Admin</option>
                        <option value="petugas">Petugas</option>
                        <option value="viewer">Viewer</option>
                      </select>
                    </label>
                    {userForm.role === 'petugas' ? (
                      <label className="field">
                        <span className="field-label">Gate (petugas)</span>
                        <select className="input input-select" value={userForm.gate} onChange={(e) => setUserForm((p) => ({ ...p, gate: e.target.value }))}>
                          <option value="">Pilih gate</option>
                          <option value="1">Gate 1</option>
                          <option value="2">Gate 2</option>
                          <option value="3">Gate 3</option>
                          <option value="4">Gate 4</option>
                          <option value="5">Gate 5</option>
                          <option value="6">Gate 6</option>
                        </select>
                      </label>
                    ) : null}
                    <div className="user-form-action">
                      <button type="submit" className="btn-primary btn-primary-sm">Tambah akun</button>
                    </div>
                  </form>

                  <div className="admin-table-wrap user-table-wrap">
                    <table className="admin-table user-table">
                      <thead>
                        <tr>
                          <th>Nama</th>
                          <th>Username</th>
                          <th>Role</th>
                          <th>Gate</th>
                          <th>Aksi</th>
                        </tr>
                      </thead>
                      <tbody>
                        {users.map((u) => (
                          <tr key={u.username}>
                            <td><span className="td-name">{u.name}</span>{u.username === session?.username ? <span className="self-tag" style={{marginLeft:8}}>Aktif</span> : null}</td>
                            <td className="td-mono">{u.username}</td>
                            <td>
                              <select className="input input-select role-select" value={u.role} onChange={(e) => updateUserRole(u.username, e.target.value)}>
                                <option value="admin">Admin</option>
                                <option value="petugas">Petugas</option>
                                <option value="viewer">Viewer</option>
                              </select>
                            </td>
                            <td>{u.role === 'petugas' ? <strong>{u.gate ? `Gate ${u.gate}` : '-'}</strong> : <span className="td-muted">-</span>}</td>
                            <td>
                              <div className="row-actions">
                                <button type="button" className="btn-small btn-small-muted" onClick={() => openPwModal(u)}>Reset Password</button>
                                <button type="button" className="btn-small btn-small-danger" onClick={() => deleteUser(u.username)} disabled={u.username === session?.username}>Hapus</button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="admin-empty-inline" style={{marginTop:12}}>Password akun disimpan dalam bentuk hash dan tidak dapat dilihat lagi. Gunakan tombol <strong>Reset Password</strong> untuk mengganti password pengguna.</p>
                </div>
              ) : null}
            </div>
          )}
        </div>
      </main>

      {showForm ? (
        <div className="qr-modal" role="dialog" aria-modal="true" aria-label="Form data keluarga" onClick={closeForm}>
          <div className="qr-modal-inner admin-modal-inner" onClick={(e) => e.stopPropagation()}>
            <div className="qr-modal-head">
              <div>
                <p className="qr-modal-title">{editingNik ? 'Edit data keluarga' : 'Tambah data keluarga'}</p>
                <p className="qr-modal-sub">Isi NIK/nomor induk karyawan, nama, department, total anggota keluarga, dan Registration ID (opsional).</p>
              </div>
              <button type="button" className="qr-modal-close" onClick={closeForm} aria-label="Tutup">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
              </button>
            </div>
            <form className="form" onSubmit={saveForm}>
              <label className="field">
                <span className="field-label">NIK / Nomor Induk Karyawan</span>
                <input className="input" value={form.nik} onChange={(e) => setForm((p) => ({ ...p, nik: formatNik(e.target.value) }))} placeholder="Contoh: EMP001" maxLength={30} />
              </label>
              <label className="field">
                <span className="field-label">Registration ID (opsional)</span>
                <input className="input" value={form.registrationId || ''} onChange={(e) => setForm((p) => ({ ...p, registrationId: e.target.value }))} placeholder="Contoh: FD27-00001" />
                <span className="field-help">ID registrasi yang ditampilkan ke peserta (contoh: FD27-00001).</span>
              </label>
              <label className="field">
                <span className="field-label">Token QR lama / QR Code (opsional)</span>
                <input className="input" value={form.qrToken || ''} onChange={(e) => setForm((p) => ({ ...p, qrToken: e.target.value }))} placeholder="Contoh: F443266493DC43F383569B3A2B7A77FB" />
                <span className="field-help">Jika peserta sudah punya QR dari sistem sebelumnya, tempel isi/token QR-nya di sini agar QR lama tetap bisa divalidasi saat scan.</span>
              </label>
              <label className="field">
                <span className="field-label">Nama karyawan</span>
                <input className="input" value={form.namaKaryawan} onChange={(e) => setForm((p) => ({ ...p, namaKaryawan: e.target.value }))} placeholder="Nama karyawan" />
              </label>
              <label className="field">
                <span className="field-label">Department</span>
                <input className="input" value={form.department} onChange={(e) => setForm((p) => ({ ...p, department: e.target.value }))} placeholder="Contoh: Produksi" />
              </label>
              <label className="field">
                <span className="field-label">Total keluarga (termasuk karyawan)</span>
                <input className="input" type="number" min="1" value={form.totalKeluarga} onChange={(e) => setForm((p) => ({ ...p, totalKeluarga: e.target.value }))} placeholder="Contoh: 4" />
              </label>
              <div className="form-actions">
                <button type="button" className="btn-secondary" onClick={closeForm}>Batal</button>
                <button type="submit" className="btn-primary">Simpan</button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {importPreview ? (
        <div className="qr-modal" role="dialog" aria-modal="true" aria-label="Preview import data" onClick={() => setImportPreview(null)}>
          <div className="qr-modal-inner admin-modal-inner import-modal-inner" onClick={(e) => e.stopPropagation()}>
            <div className="qr-modal-head">
              <div>
                <p className="qr-modal-title">Preview import</p>
                <p className="qr-modal-sub">{importPreview.fileName} · {importPreview.valid.length} valid · {importPreview.issues.length} bermasalah</p>
              </div>
              <button type="button" className="qr-modal-close" onClick={() => setImportPreview(null)} aria-label="Tutup">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
              </button>
            </div>
            <div className="import-summary">
              <span className="import-chip import-chip-ok">{importPreview.valid.length.toLocaleString('id-ID')} siap diimport</span>
              <span className={`import-chip ${importPreview.issues.length ? 'import-chip-bad' : ''}`}>{importPreview.issues.length.toLocaleString('id-ID')} baris dilewati</span>
            </div>
            <p className="import-warning">Data peserta lama akan diganti seluruhnya. Status kehadiran keluarga dengan NIK yang sama tetap dipertahankan.</p>
            {importPreview.issues.length > 0 ? (
              <div className="import-section">
                <p className="panel-label">Baris bermasalah</p>
                <div className="admin-table-wrap import-issues-wrap">
                  <table className="admin-table import-table">
                    <thead>
                      <tr><th>Baris</th><th>NIK</th><th>Nama</th><th>Keterangan</th></tr>
                    </thead>
                    <tbody>
                      {importPreview.issues.slice(0, 50).map((it, i) => (
                        <tr key={`${it.row}-${i}`}>
                          <td>{it.row}</td>
                          <td className="td-mono">{it.nik}</td>
                          <td>{it.nama}</td>
                          <td>{it.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {importPreview.issues.length > 50 ? <p className="admin-empty-inline">+{(importPreview.issues.length - 50).toLocaleString('id-ID')} baris bermasalah lainnya tidak ditampilkan.</p> : null}
              </div>
            ) : null}
            {importPreview.valid.length > 0 ? (
              <div className="import-section">
                <p className="panel-label">Contoh data valid (pertama 10)</p>
                <div className="admin-table-wrap import-valid-wrap">
                  <table className="admin-table import-table">
                    <thead>
                      <tr><th>NIK</th><th>Nama</th><th>Department</th><th>Total</th></tr>
                    </thead>
                    <tbody>
                      {importPreview.valid.slice(0, 10).map((it, i) => (
                        <tr key={`${it.nik}-${i}`}>
                          <td className="td-mono">{it.nik}</td>
                          <td>{it.namaKaryawan}</td>
                          <td>{it.department || '-'}</td>
                          <td>{it.totalKeluarga} orang</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {importPreview.valid.length > 10 ? <p className="admin-empty-inline">+{(importPreview.valid.length - 10).toLocaleString('id-ID')} data valid lainnya.</p> : null}
              </div>
            ) : null}
            <div className="form-actions">
              <button type="button" className="btn-secondary" onClick={() => setImportPreview(null)}>Batal</button>
              <button type="button" className="btn-primary" onClick={applyImport} disabled={importPreview.valid.length === 0}>
                Import {importPreview.valid.length.toLocaleString('id-ID')} data
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {attModal ? (
        <div className="qr-modal" role="dialog" aria-modal="true" aria-label="Detail kehadiran" onClick={() => setAttModal(null)}>
          <div className="qr-modal-inner admin-modal-inner" onClick={(e) => e.stopPropagation()}>
            <div className="qr-modal-head">
              <div>
                <p className="qr-modal-title">Detail kehadiran</p>
                <p className="qr-modal-sub">{attModal.nama} · NIK {attModal.nik}</p>
              </div>
              <button type="button" className="qr-modal-close" onClick={() => setAttModal(null)} aria-label="Tutup">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
              </button>
            </div>
            <form className="form" onSubmit={saveAttModal}>
              <label className="field">
                <span className="field-label">Jumlah hadir aktual (maks. {attModal.total} orang)</span>
                <input className="input" type="number" min="1" max={attModal.total} value={attModal.count} onChange={(e) => setAttModal((p) => ({ ...p, count: e.target.value }))} />
              </label>
              <label className="field">
                <span className="field-label">Nomor meja</span>
                <input className="input" value={attModal.table} onChange={(e) => setAttModal((p) => ({ ...p, table: e.target.value }))} placeholder="Contoh: 12" maxLength={20} />
              </label>
              <label className="check-field">
                <input type="checkbox" checked={attModal.souvenir} onChange={(e) => setAttModal((p) => ({ ...p, souvenir: e.target.checked }))} />
                <span>Sudah mengambil souvenir</span>
              </label>
              <div className="form-actions">
                <button type="button" className="btn-secondary" onClick={() => setAttModal(null)}>Batal</button>
                <button type="submit" className="btn-primary">Simpan</button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {pwModal ? (
        <div className="qr-modal" role="dialog" aria-modal="true" aria-label="Ganti password" onClick={closePwModal}>
          <div className="qr-modal-inner admin-modal-inner" onClick={(e) => e.stopPropagation()}>
            <div className="qr-modal-head">
              <div>
                <p className="qr-modal-title">{pwModal.self ? 'Ganti password' : 'Reset password'}</p>
                <p className="qr-modal-sub">Akun {pwModal.name} ({pwModal.username})</p>
              </div>
              <button type="button" className="qr-modal-close" onClick={closePwModal} aria-label="Tutup">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
              </button>
            </div>
            <form className="form" onSubmit={submitPw}>
              {pwModal.self ? (
                <label className="field">
                  <span className="field-label">Password saat ini</span>
                  <input className="input" type="password" value={pwForm.current} onChange={(e) => setPwForm((p) => ({ ...p, current: e.target.value }))} autoComplete="current-password" />
                </label>
              ) : null}
              <label className="field">
                <span className="field-label">Password baru (min. 6 karakter)</span>
                <input className="input" type="password" value={pwForm.next} onChange={(e) => setPwForm((p) => ({ ...p, next: e.target.value }))} autoComplete="new-password" />
              </label>
              <label className="field">
                <span className="field-label">Ulangi password baru</span>
                <input className="input" type="password" value={pwForm.confirm} onChange={(e) => setPwForm((p) => ({ ...p, confirm: e.target.value }))} autoComplete="new-password" />
              </label>
              <div className="form-actions">
                <button type="button" className="btn-secondary" onClick={closePwModal}>Batal</button>
                <button type="submit" className="btn-primary">Simpan Password</button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {eventModal ? (
        <div className="qr-modal" role="dialog" aria-modal="true" aria-label="Pengaturan acara" onClick={() => setEventModal(false)}>
          <div className="qr-modal-inner admin-modal-inner event-modal-inner" onClick={(e) => e.stopPropagation()}>
            <div className="qr-modal-head">
              <div>
                <p className="qr-modal-title">Pengaturan acara</p>
                <p className="qr-modal-sub">Informasi ini tampil di halaman peserta, layar Display, dan judul dashboard.</p>
              </div>
              <button type="button" className="qr-modal-close" onClick={() => setEventModal(false)} aria-label="Tutup">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
              </button>
            </div>
            <form className="form" onSubmit={saveEventForm}>
              <label className="field">
                <span className="field-label">Nama acara</span>
                <input className="input" value={eventForm.name} onChange={(e) => setEventForm((p) => ({ ...p, name: e.target.value }))} placeholder="Nama acara" />
              </label>
              <div className="field-grid-2">
                <label className="field">
                  <span className="field-label">Tanggal</span>
                  <input className="input" value={eventForm.date} onChange={(e) => setEventForm((p) => ({ ...p, date: e.target.value }))} placeholder="Contoh: Sabtu, 20 Juni 2027" />
                </label>
                <label className="field">
                  <span className="field-label">Waktu</span>
                  <input className="input" value={eventForm.time} onChange={(e) => setEventForm((p) => ({ ...p, time: e.target.value }))} placeholder="Contoh: 08.00 - 15.00 WIB" />
                </label>
              </div>
              <label className="field">
                <span className="field-label">Lokasi</span>
                <input className="input" value={eventForm.venue} onChange={(e) => setEventForm((p) => ({ ...p, venue: e.target.value }))} placeholder="Contoh: Gedung Serbaguna, Jakarta" />
              </label>
              <label className="field">
                <span className="field-label">Link Google Maps</span>
                <input className="input" type="url" value={eventForm.mapUrl} onChange={(e) => setEventForm((p) => ({ ...p, mapUrl: e.target.value }))} placeholder="https://maps.app.goo.gl/..." />
              </label>
              <div className="field-grid-2">
                <label className="field">
                  <span className="field-label">Nama kontak panitia</span>
                  <input className="input" value={eventForm.contactName} onChange={(e) => setEventForm((p) => ({ ...p, contactName: e.target.value }))} placeholder="Contoh: Panitia Acara" />
                </label>
                <label className="field">
                  <span className="field-label">Nomor WhatsApp panitia</span>
                  <input className="input" value={eventForm.contactPhone} onChange={(e) => setEventForm((p) => ({ ...p, contactPhone: e.target.value }))} placeholder="Contoh: 081234567890" />
                </label>
              </div>
              <label className="field">
                <span className="field-label">Rundown acara (satu baris satu kegiatan, format: Jam | Kegiatan)</span>
                <textarea className="input input-textarea" rows={4} value={eventForm.rundown} onChange={(e) => setEventForm((p) => ({ ...p, rundown: e.target.value }))} placeholder={'08.00 | Registrasi & Welcome Drink\n09.00 | Pembukaan'} />
              </label>
              <label className="field">
                <span className="field-label">Pengumuman untuk layar Display (opsional)</span>
                <textarea className="input input-textarea" rows={2} value={eventForm.announcement} onChange={(e) => setEventForm((p) => ({ ...p, announcement: e.target.value }))} placeholder="Contoh: Silakan menuju area registrasi di pintu utama." />
              </label>

              <div className="field">
                <span className="field-label">Background layar Display (opsional)</span>
                <div className="event-upload-row">
                  <label className="btn-ghost-admin file-btn">
                    Upload gambar
                    <input type="file" accept="image/*" onChange={handleEventBgChange} hidden />
                  </label>
                  {eventForm.displayBg ? <button type="button" className="btn-ghost-admin" onClick={() => setEventForm((p) => ({ ...p, displayBg: '' }))}>Hapus</button> : null}
                </div>
                {eventForm.displayBg ? <img src={eventForm.displayBg} alt="Preview background display" className="event-bg-preview" /> : <p className="field-hint">Kosongkan untuk memakai background default. Maks. 2 MB.</p>}
              </div>

              <div className="field">
                <span className="field-label">Sound scan berhasil (opsional)</span>
                <div className="event-upload-row">
                  <label className="btn-ghost-admin file-btn">
                    Upload audio
                    <input type="file" accept="audio/*" onChange={handleEventSoundChange} hidden />
                  </label>
                  <button type="button" className="btn-ghost-admin" onClick={testEventSound}>Tes suara</button>
                  {eventForm.successSound ? <button type="button" className="btn-ghost-admin" onClick={() => setEventForm((p) => ({ ...p, successSound: '' }))}>Hapus</button> : null}
                </div>
                <p className="field-hint">{eventForm.successSound ? 'Sound custom aktif. "Tes suara" akan memutar sound yang dipilih.' : 'Kosongkan untuk memakai sound default. Maks. 1 MB.'}</p>
              </div>
              <div className="form-actions">
                <button type="button" className="btn-secondary" onClick={() => setEventModal(false)}>Batal</button>
                <button type="submit" className="btn-primary">Simpan</button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      <footer className="footer">
        <div className="shell shell-wide footer-inner">
          <p className="footer-brand"><span className="footer-mark" aria-hidden="true" />Hadir</p>
          <p className="footer-note">&copy; 2026 Prasasti Group</p>
        </div>
      </footer>
    </div>
  );
}

export default function App() {
  const path = window.location.pathname.replace(/\/+$/, '');
  const hash = window.location.hash;
  const isAdmin = path.endsWith('/admin') || hash === '#/admin';
  const isScan = path.endsWith('/scan') || hash === '#/scan';
  const isDisplay = path.endsWith('/display') || hash === '#/display';
  if (isDisplay) return <DisplayApp />;
  if (isScan) return <ScanApp />;
  return isAdmin ? <AdminApp /> : <ParticipantApp />;
}





























