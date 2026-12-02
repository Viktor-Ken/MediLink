import { API_BASE } from './apiBase.js';

const TOKEN_KEY = 'medilink_token';

async function handleLicenseLock() {
  try {
    const { signalLicenseLocked } = await import('./components/LicenseLocked.jsx');
    signalLicenseLocked();
  } catch { /* noop */ }
}

export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token) {
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

export async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${API_BASE}/api${path}`, { ...options, headers });

  if (res.status === 401 && !options.noSessionRedirect) {
    clearToken();
    if (window.location.pathname !== '/login') window.location.replace('/login');
    // Reject the request so AuthProvider can finish loading and render the login route.
    throw new Error('Session expired; please sign in again.');
  }

  const data = await res.json().catch(() => ({}));

  if (res.status === 403 && data.code === 'LICENSE_LOCKED') {
    await handleLicenseLock();
    return new Promise(() => {});
  }

  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Multipart upload — deliberately does not set a Content-Type header so the
// browser can add its own multipart boundary; api() above always forces
// application/json, which would break a file upload.
export async function apiUpload(path, formData) {
  const headers = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${API_BASE}/api${path}`, { method: 'POST', body: formData, headers });

  if (res.status === 401) {
    clearToken();
    if (window.location.pathname !== '/login') window.location.replace('/login');
    throw new Error('Session expired; please sign in again.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 403 && data.code === 'LICENSE_LOCKED') {
    await handleLicenseLock();
    return new Promise(() => {});
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Authenticated binary download — fetch() + a Bearer header can't be done
// with a plain <a href>, so this returns a Blob plus the filename the server
// chose (from Content-Disposition) for the caller to save.
export async function apiDownloadBlob(path) {
  const token = getToken();
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API_BASE}/api${path}`, { headers });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  const disposition = res.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename="([^"]+)"/);
  const filename = match ? match[1] : 'download';
  const blob = await res.blob();
  return { blob, filename };
}