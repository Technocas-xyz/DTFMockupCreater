import { detectApiBase } from '../../utils/apiConfig';

/**
 * Artwork Vault, Design Studio side (2026-11-20). A port of Printshop's
 * components/artwork/vaultKit.ts: the same helpers, plus the one data layer that
 * reaches Printshop through api/central-artwork.php.
 *
 * Printshop's per-view routes are not all reachable with the studio's vault token
 * yet (docs/vault-studio-endpoints.md). Each read tries the per-view route first;
 * when Printshop answers that the route does not exist, it falls back to the
 * general studio list (which already filters by category, status, QA, dates,
 * customer and folder) and remembers the answer, so the missing route is asked
 * once per page load. Writes have no fallback: they say the route is missing.
 */

// ── Bridge ───────────────────────────────────────────────────────────────────
let basePromise = null;
export const apiBase = () => (basePromise ||= detectApiBase().catch(() => '/api'));

const qs = (params = {}) => {
  const p = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') p.set(k, String(v)); });
  return p.toString();
};
export async function bridgeUrl(action, params) {
  const q = qs(params);
  return `${await apiBase()}/central-artwork.php?action=${action}${q ? `&${q}` : ''}`;
}

export class BridgeError extends Error {
  constructor(message, status, missing) { super(message); this.status = status; this.missing = missing; }
}
/**
 * Printshop answers a route it does not have with 404 "No such endpoint" — or, for a
 * path under /artworks that is not a studio route, its staff gate's 401
 * "No token provided" (the studio never sends a Bearer token).
 */
export const isMissingRoute = (status, message = '') =>
  (status === 404 && /no such endpoint/i.test(message)) || (status === 401 && /no token provided/i.test(message));

async function call(action, params, init) {
  const res = await fetch(await bridgeUrl(action, params), { cache: 'no-store', ...init });
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    const msg = body?.message || body?.detail || `Request failed (${res.status})`;
    const missing = isMissingRoute(res.status, msg);
    throw new BridgeError(missing ? `Printshop has no studio route for "${action}" yet` : msg, res.status, missing);
  }
  return body && 'data' in body ? body.data : body;
}
export const getJson = (action, params) => call(action, params);
export const sendJson = (action, params, method, payload) =>
  call(action, params, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload ?? {}) });

// Which per-view routes Printshop has turned out not to have, this page load.
const missingRoutes = new Set();
export const routeMissing = action => missingRoutes.has(action);
async function tryRoute(action, params) {
  if (missingRoutes.has(action)) return { missing: true };
  try { return { data: await getJson(action, params) }; } catch (e) {
    if (e.missing) { missingRoutes.add(action); return { missing: true }; }
    throw e;
  }
}

// The general studio list: one page is 12–60 rows. A screen page of another size is
// cut out of the server pages that cover it.
const STUDIO_PAGE = 60;
export function studioPagesFor(page, limit) {
  const start = (page - 1) * limit, end = start + limit;
  const first = Math.floor(start / STUDIO_PAGE) + 1, last = Math.floor((end - 1) / STUDIO_PAGE) + 1;
  return { first, last, offset: start - (first - 1) * STUDIO_PAGE, limit };
}
// Only the filters the general list honours go to it.
const LIST_FILTERS = ['category', 'exclude_thumbs', 'status', 'qa', 'ready', 'from', 'to', 'search', 'entity_search', 'entity_key', 'folder', 'order_type', 'agent_search', 'designer_search'];
export const listFilters = params => Object.fromEntries(Object.entries(params).filter(([k]) => LIST_FILTERS.includes(k)));

async function listViaStudio(params) {
  const { first, last, offset, limit } = studioPagesFor(params.page || 1, params.limit || 10);
  // Printshop's Vault never lists the "-THUMB" copies (exclude_thumbs on list, stats and export); the general list honours the same flag.
  const base = { ...listFilters(params), exclude_thumbs: true };
  const pages = [];
  for (let p = first; p <= last; p++) pages.push(getJson('vault', { ...base, page: p, limit: STUDIO_PAGE }));
  const got = await Promise.all(pages);
  const rows = got.flatMap(g => g?.rows || []).slice(offset, offset + limit);
  return { rows, total: Number(got[0]?.total || 0), page: params.page || 1, limit, partial: true };
}

/** One page of a view. `partial` says the rows came from the general list (no agent, sizes, details …). */
export async function listView(params) {
  const r = await tryRoute('view', params);
  if (!r.missing) return { ...r.data, rows: r.data?.rows || [], partial: false };
  return listViaStudio(params);
}

/** The eight cards' counts. Without the stats route, one small count per view. */
export async function viewStats(filters) {
  const r = await tryRoute('stats', filters);
  if (!r.missing) return r.data || {};
  const base = { ...listFilters(filters), exclude_thumbs: true };
  const keys = ['', ...CATEGORY_KEYS];
  const totals = await Promise.all(keys.map(c => getJson('vault', { ...base, category: c || undefined, page: 1, limit: 12 }).then(d => Number(d?.total || 0)).catch(() => null)));
  const out = {};
  keys.forEach((c, i) => { if (totals[i] != null) out[c ? `cat_${c}` : 'total_assets'] = totals[i]; });
  return out;
}

export async function listReferences(params) {
  const r = await tryRoute('references', params);
  if (!r.missing) return { ...r.data, rows: r.data?.rows || [], partial: false };
  // Without it, the reference *files* still list (the REF/SRC rows); the word-only briefs cannot.
  const list = await listViaStudio({ ...params, category: 'reference' });
  return { ...list, rows: list.rows.map(fileAsReference) };
}
/** A vault file shown as a row of the Reference screen, with only what the file itself says. */
export function fileAsReference(a) {
  return {
    ...a, kind: 'file', asset_id: a.id, ref_id: null, reference_code: assetCode(a),
    added_at: a.source_modified_at || a.created_at, ref_type: 'image', summary: null, customer_text: null, themes: [], added_by_name: a.sender_name || null,
  };
}

export const facets = filters => getJson('facets', filters);
export const revision = () => getJson('revision');
// Without the route, the panel draws from the row it was opened with (null here).
export const assetDetail = id => tryRoute('detail', { id }).then(r => (r.missing ? null : r.data));
export const assetLinks = id => tryRoute('links', { id }).then(r => (r.missing ? null : r.data));
export const saveDetails = (id, body) => sendJson('details', { id }, 'PUT', body);
export const markFinal = ids => sendJson('final', {}, 'POST', { ids });
export const moveAsset = (id, body) => sendJson('move', { id }, 'POST', body);
export const createReference = body => sendJson('ref_create', {}, 'POST', body);
export const saveReference = body => sendJson('ref_save', {}, 'PUT', body);
export const moveReference = id => sendJson('ref_move', { id }, 'POST', {});
export const trashAssets = ids => sendJson('trash', {}, 'POST', { ids });

// ── Files: thumbnails, bytes, and the 404 memory ────────────────────────────
// A file Nextcloud no longer has is marked once and never asked for again this session.
const goneFiles = new Set();
export const isGone = id => goneFiles.has(id);
export const markGone = id => { if (id) goneFiles.add(id); };

export async function thumbUrl(asset, w = 320, h = 240) {
  const id = asset.asset_id || asset.id;
  return bridgeUrl('thumb', { id, w, h, v: asset.preview_key || asset.etag || asset.version_no || '' });
}
export async function fetchAssetBlob(asset) {
  const id = asset.asset_id || asset.id;
  if (isGone(id)) throw new BridgeError('File not found in Nextcloud', 404, false);
  const res = await fetch(await bridgeUrl('content', { id }));
  if (res.status === 404) { markGone(id); throw new BridgeError('File not found in Nextcloud', 404, false); }
  if (!res.ok) throw new BridgeError('Download failed', res.status, false);
  return res.blob();
}
/**
 * The whole file, with what its header says reported as soon as the first bytes
 * arrive (a 7 MB PNG takes seconds; its size and DPI are in the first few KB).
 */
export async function fetchAssetWithHeader(asset, onHead) {
  const id = asset.asset_id || asset.id;
  if (isGone(id)) throw new BridgeError('File not found in Nextcloud', 404, false);
  const res = await fetch(await bridgeUrl('content', { id }));
  if (res.status === 404) { markGone(id); throw new BridgeError('File not found in Nextcloud', 404, false); }
  if (!res.ok) throw new BridgeError('Download failed', res.status, false);
  if (!res.body?.getReader) { const blob = await res.blob(); onHead(readHeader(await blob.slice(0, 262144).arrayBuffer())); return blob; }
  const reader = res.body.getReader();
  const parts = [];
  let size = 0, told = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); size += value.length;
    if (!told && size >= 65536) { told = true; onHead(readHeader(await new Blob(parts).arrayBuffer())); }
  }
  const blob = new Blob(parts, { type: res.headers.get('content-type') || '' });
  if (!told) onHead(readHeader(await blob.arrayBuffer()));
  return blob;
}
export async function downloadAsset(asset, open = false) {
  const blobUrl = URL.createObjectURL(await fetchAssetBlob(asset));
  if (open) window.open(blobUrl, '_blank', 'noopener,noreferrer');
  else { const a = document.createElement('a'); a.href = blobUrl; a.download = asset.file_name || 'artwork'; a.click(); }
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
}
export const blobToDataUrl = blob => new Promise((resolve, reject) => {
  const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = reject; r.readAsDataURL(blob);
});

/**
 * What the file's own header says: pixel size, resolution and whether it can be
 * transparent. PNG (IHDR, pHYs), JPEG (SOF, JFIF), WebP (VP8X/VP8L/VP8) and GIF.
 * Fields the header does not carry stay null.
 */
export function readHeader(buf) {
  const out = { width: null, height: null, dpi: null, alpha: null };
  try {
    const v = new DataView(buf);
    if (v.byteLength > 33 && v.getUint32(0) === 0x89504e47) {
      out.width = v.getUint32(16); out.height = v.getUint32(20);
      const colorType = v.getUint8(25);
      out.alpha = colorType === 4 || colorType === 6;
      let o = 8;
      while (o + 12 <= v.byteLength) {
        const len = v.getUint32(o), type = v.getUint32(o + 4);
        if (type === 0x74524e53) out.alpha = true; // tRNS
        if (type === 0x70485973 && o + 17 <= v.byteLength) { const ppm = v.getUint32(o + 8); out.dpi = v.getUint8(o + 16) === 1 && ppm ? Math.round(ppm * 0.0254) : null; }
        if (type === 0x49444154) break; // IDAT: no more header chunks
        o += 12 + len;
      }
    } else if (v.byteLength > 20 && v.getUint16(0) === 0xffd8) {
      out.alpha = false;
      let o = 2;
      while (o + 4 < v.byteLength && v.getUint8(o) === 0xff) {
        const marker = v.getUint8(o + 1), len = v.getUint16(o + 2);
        if (marker === 0xe0 && o + 14 <= v.byteLength && v.getUint32(o + 4) === 0x4a464946) {
          const units = v.getUint8(o + 11), x = v.getUint16(o + 12);
          out.dpi = units === 1 ? x || null : units === 2 ? Math.round(x * 2.54) || null : null;
        }
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && o + 9 <= v.byteLength) {
          out.height = v.getUint16(o + 5); out.width = v.getUint16(o + 7); break;
        }
        if (marker === 0xda) break;
        o += 2 + len;
      }
    } else if (v.byteLength > 30 && v.getUint32(0) === 0x52494646 && v.getUint32(8) === 0x57454250) {
      const chunk = v.getUint32(12);
      if (chunk === 0x56503858) { // VP8X
        out.alpha = Boolean(v.getUint8(20) & 0x10);
        out.width = 1 + (v.getUint8(24) | (v.getUint8(25) << 8) | (v.getUint8(26) << 16));
        out.height = 1 + (v.getUint8(27) | (v.getUint8(28) << 8) | (v.getUint8(29) << 16));
      } else if (chunk === 0x5650384c) { // VP8L
        const b = v.getUint32(21, true);
        out.width = (b & 0x3fff) + 1; out.height = ((b >> 14) & 0x3fff) + 1; out.alpha = Boolean((b >> 28) & 1);
      } else if (chunk === 0x56503820) { // VP8
        out.width = v.getUint16(26, true) & 0x3fff; out.height = v.getUint16(28, true) & 0x3fff; out.alpha = false;
      }
    } else if (v.byteLength > 10 && v.getUint32(0) === 0x47494638) {
      out.width = v.getUint16(6, true); out.height = v.getUint16(8, true);
    }
  } catch { /* unreadable header */ }
  return out;
}

// ── Helpers ported from Printshop vaultKit.ts ───────────────────────────────
export const CATEGORY_KEYS = ['reference', 'source', 'wrk', 'fnl', 'mockup', 'pr', 'gangsheet'];

export function fileTypeOf(a) {
  switch (a.lifecycle_code) {
    case 'REF': return 'Reference';
    case 'SRC': return 'Source';
    case 'WRK': return a.production_ready ? 'Ai-Gen Fnl' : 'Ai-Gen Wrk';
    case 'FNLA': return 'Ai-Gen Fnl';
    case 'FNL': return a.production_ready ? 'Ai-Gen Fnl' : 'Ai-Gen Wrk';
    case 'MOCK': case 'MU': return 'Mock-up';
    case 'OUT': return 'Source';
    case 'GS': return 'Gangsheet';
    default: return '—';
  }
}
export const orderTypeLabel = value => (value === 'apparel' ? 'Custom Apparel' : value === 'dtf' ? 'DTF Transfers' : value === 'gangsheet' ? 'Gangsheet' : '—');
export function assetCode(a) {
  if (a.artwork_code) return `${a.artwork_code}${a.lifecycle_code ? `-${a.lifecycle_code}` : ''}`;
  return a.asset_number ? `ART-${String(a.asset_number).padStart(6, '0')}` : `ART-${String(a.id || '').slice(0, 6).toUpperCase()}`;
}
export const extOf = (name = '') => (name.includes('.') ? name.split('.').pop().toUpperCase() : '—');
export const baseName = (name = '') => name.replace(/\.[A-Za-z0-9]{2,5}$/, '');
export function artworkName(name = '') {
  const rest = baseName(name).replace(/AW-[A-Z0-9]+-\d{4,6}(-[A-Z]{2,4}\d{0,3})?/i, '').replace(/-THUMB$/i, '').replace(/[_]+/g, ' ').trim();
  return /[A-Za-z]{3,}/.test(rest) && !/^[\d .-]+$/.test(rest) ? rest : '';
}
export const titleOf = a => a.artwork_name || artworkName(a.file_name);
export function printSize(a) {
  if (!a.width_px || !a.height_px || !a.dpi) return '';
  const f = n => String(Math.round((n / a.dpi) * 10) / 10).replace(/\.0$/, '');
  return `${f(a.width_px)} × ${f(a.height_px)} in`;
}
export function fileSize(bytes = 0) {
  if (!bytes) return '—';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
export const isImageFile = a => /image\//i.test(a.mime_type || '') || /\.(png|jpe?g|webp|gif|svg)$/i.test(a.file_name || '');
export const statusLabel = (status = '') => (status === 'Approved' ? 'Finalized' : /^(Source|Reference) Received$|^Mockup Ready$|^In Design$/.test(status) ? 'Added' : status);
export const statusValue = label => (label === 'Finalized' ? 'Approved' : label);
const gcd = (a, b) => (b ? gcd(b, a % b) : a);
export function ratioOf(w, h) {
  if (!w || !h) return '';
  const g = gcd(w, h);
  return `${w / g}:${h / g}`;
}
export function statusTone(status = '') {
  if (/^sent to customer$|approved|finalized|production ready|smart studio|ready to send|passed/i.test(status)) return 'green';
  if (/sent to (ds|design studio|ai studio)/i.test(status)) return 'blue';
  if (/pending|changes|in design/i.test(status)) return 'amber';
  if (/archived/i.test(status)) return 'grey';
  return 'violet';
}
export const REF_TYPE_LABEL = { image: 'Image', mockup: 'Mockups', text: 'Text', text_image: 'Text + Image', design_request: 'Design Request' };
export const refKey = r => r.asset_id || r.ref_id || '';

// ── Dates: Printshop's shop day is Asia/Karachi ─────────────────────────────
export function shopNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return new Date(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
}
export const toIsoDate = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const dayShift = (d, back) => { const n = new Date(d); n.setDate(d.getDate() - back); return n; };
export const shownDate = iso => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "18 Sep 2026, 3:30 PM" in the viewer's own time, as Printshop's utils/dates.ts fmtDateTime prints it. */
export function fmtDateTime(value) {
  if (value === null || value === undefined || value === '') return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  const h = d.getHours(), h12 = h % 12 === 0 ? 12 : h % 12;
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${h12}:${String(d.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

// ── CSV (used only when Printshop has no export route) ─────────────────────
const csvCell = v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export function rowsToCsv(rows) {
  const head = ['Date Created', 'Lead / Customer', 'Artwork ID', 'Lifecycle', 'File Name', 'File Type', 'Status', 'Version', 'QA Approved', 'Production Ready', 'Folder'];
  const lines = rows.map(a => [a.source_modified_at || a.created_at, a.entity_name, assetCode(a), a.lifecycle_code, a.file_name, fileTypeOf(a), a.status, a.version_no ? `V${a.version_no}` : '',
    a.qa_approved ? 'Yes' : 'No', a.production_ready ? 'Yes' : 'No', a.folder]);
  return '﻿' + [head, ...lines].map(r => r.map(csvCell).join(',')).join('\n');
}
