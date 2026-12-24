import React from 'react';
import { detectApiBase } from '../../utils/apiConfig';
import { authFetch, apiError } from '../../utils/authFetch';

/** GET (or POST when `body` is given) to api/collage.php. Throws Error with the server's message. */
export async function collageApi(query, body) {
  const base = await detectApiBase();
  const options = body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
  const res = await authFetch(base, `/collage.php?${query}`, options);
  if (!res.ok) throw await apiError(res, 'Request failed');
  return res.json();
}

let cachedBase = null;
/** URL of a stored image (ai_files id). <img> cannot send headers, so the session token goes in the query. */
export function useFileUrl() {
  const [base, setBase] = React.useState(cachedBase);
  React.useEffect(() => {
    if (!cachedBase) detectApiBase().then((b) => { cachedBase = b; setBase(b); });
  }, []);
  return React.useCallback((fileId, download = false) => {
    if (!fileId || !base) return null;
    const token = encodeURIComponent(localStorage.getItem('auth_token') || '');
    return `${base}/collage.php?action=file&id=${fileId}&token=${token}${download ? '&download=1' : ''}`;
  }, [base]);
}

export function usd(value, digits = 2) {
  if (value === null || value === undefined || value === '') return null;
  return `$${Number(value).toFixed(digits)}`;
}

export function when(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function seconds(ms) {
  if (!ms) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}
