const TOKEN_KEY = 'hadir_api_token_v1';

export function getApiToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}
export function setApiToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {}
}

async function request(path, options = {}) {
  const token = getApiToken();
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(path, { ...options, headers });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = data?.error || `Request gagal (${res.status})`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const api = {
  get: (path) => request(path),
  post: (path, body) => request(path, { method: 'POST', body: JSON.stringify(body ?? {}) }),
  put: (path, body) => request(path, { method: 'PUT', body: JSON.stringify(body ?? {}) }),
  del: (path) => request(path, { method: 'DELETE' }),
};

export function subscribeEvents(onMessage) {
  const es = new EventSource('/api/events/stream');
  es.addEventListener('checkin', (e) => {
    try { onMessage({ type: 'checkin', payload: JSON.parse(e.data) }); } catch {}
  });
  es.addEventListener('state', (e) => {
    try { onMessage({ type: 'state', payload: JSON.parse(e.data) }); } catch {}
  });
  es.addEventListener('event', (e) => {
    try { onMessage({ type: 'event', payload: JSON.parse(e.data) }); } catch {}
  });
  es.onerror = () => {};
  return () => es.close();
}
