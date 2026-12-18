import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './PrintReadyBatch.css';
import { detectApiBase } from '../utils/apiConfig';
import { authFetch, apiError } from '../utils/authFetch';

// ── Print Ready Batch ───────────────────────────────────────────────────────
// Runs Vault artworks through Print Ready (standard settings: 10.75" wide,
// 300 PPI) and the PhotoCraft QA API before and after, one batch at a time.
// Everything runs on the server and is saved there, so this page can be closed
// and reopened; it only starts batches and shows the stored results.

const POLL_MS = 4000;
// The Vault's own tabs and statuses (src/components/vault/vaultShared.jsx, vaultKit.js).
const CATEGORIES = [
  { key: '', label: 'All Assets', stat: 'total_assets' },
  { key: 'reference', label: 'Reference' },
  { key: 'source', label: 'Source' },
  { key: 'wrk', label: 'Ai-Gen Wrk' },
  { key: 'fnl', label: 'Ai-Gen Fnl' },
  { key: 'mockup', label: 'Mock-ups' },
  { key: 'pr', label: 'PR Artworks' },
  { key: 'gangsheet', label: 'Gangsheets' },
];
const STATUSES = [{ value: '', label: 'Any status' }, { value: 'Approved', label: 'Finalized' }, { value: 'Added', label: 'Added' }];
const categoryLabel = (k) => CATEGORIES.find((c) => c.key === (k || ''))?.label || k;
const STATUS_LABEL = { pending: 'Waiting', running: 'Running', done: 'Done', failed: 'Failed', skipped: 'Skipped' };
const BAND_TONE = (score) => (score === null || score === undefined ? 'none' : score >= 85 ? 'good' : score >= 60 ? 'mid' : 'bad');
const ICON = { pass: '✓', warn: '!', fail: '✕' };

const fmtDate = (s) => (s ? new Date(s * 1000).toLocaleString() : '—');
const fmtDur = (s) => (s === undefined || s === null ? '—' : s < 90 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`);

async function api(path, options) {
  const base = await detectApiBase();
  const res = await authFetch(base, `/print-ready.php?${path}`, options);
  if (!res.ok) throw await apiError(res, 'Request failed');
  return res;
}

// Print files can be many GB as a ZIP, so they are plain browser downloads
// (straight to disk, with the browser's own progress) rather than fetch()ed
// into memory. The session token goes in the URL; the API accepts it there.
// `check` is a cheap authenticated call made first, so a stale token is
// refreshed before the browser takes over.
async function browserDownload(query, check) {
  await api(check);
  const base = await detectApiBase();
  const token = localStorage.getItem('auth_token') || '';
  const a = document.createElement('a');
  a.href = `${base}/print-ready.php?${query}&token=${encodeURIComponent(token)}`;
  a.download = '';
  document.body.appendChild(a); a.click(); a.remove();
}
const fmtBytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e7 ? `${Math.round(n / 1048576)} MB` : `${(n / 1048576).toFixed(1)} MB`);

function PrintReadyBatch() {
  const [batches, setBatches] = useState([]);
  const [runningId, setRunningId] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [batch, setBatch] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [stats, setStats] = useState(null);
  const [form, setForm] = useState({ name: '', category: '', status: '', search: '', chunk_size: 25, output_type: 'dtf', max_file_mb: 10 });
  const printType = () => ({
    output_type: form.output_type,
    max_file_mb: Math.min(500, Math.max(1, Number(form.max_file_mb) || 10)),
  });
  const [statusFilter, setStatusFilter] = useState('');
  const [chunkFilter, setChunkFilter] = useState('');
  const [detailIdx, setDetailIdx] = useState(null);
  const [mode, setMode] = useState('upload');           // 'upload' | 'vault'
  const [files, setFiles] = useState([]);
  const [upload, setUpload] = useState(null);           // { done, total, name, failed: [] }
  const [autoStart, setAutoStart] = useState(true);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef(null);
  const pollRef = useRef(null);

  // ── data ──
  const loadList = useCallback(async () => {
    try {
      const data = await (await api('action=batch_list')).json();
      setBatches(data.batches || []);
      setRunningId(data.running || null);
      setError('');
      return data;
    } catch (e) { setError(e.message); return null; }
  }, []);

  const loadBatch = useCallback(async (id) => {
    if (!id) return null;
    try {
      const data = await (await api(`action=batch_get&id=${id}`)).json();
      setBatch(data);
      return data;
    } catch (e) { setError(e.message); return null; }
  }, []);

  useEffect(() => { loadList(); }, [loadList]);

  // Live counts per Vault tab for the chosen status/search, as the Vault shows them.
  useEffect(() => {
    let active = true;
    const t = setTimeout(async () => {
      try {
        const base = await detectApiBase();
        const q = new URLSearchParams({ action: 'stats' });
        if (form.status) q.set('status', form.status);
        if (form.search.trim()) q.set('search', form.search.trim());
        const res = await fetch(`${base}/nc-vault.php?${q}`, { cache: 'no-store' });
        const data = res.ok ? await res.json() : null;
        if (active) setStats(data?.data || null);
      } catch { if (active) setStats(null); }
    }, 300);
    return () => { active = false; clearTimeout(t); };
  }, [form.status, form.search]);

  useEffect(() => {
    if (!selectedId) { setBatch(null); return undefined; }
    loadBatch(selectedId);
    return undefined;
  }, [selectedId, loadBatch]);

  // Poll while something is running or the asset list is being read.
  useEffect(() => {
    clearTimeout(pollRef.current);
    const active = batch && (batch.status === 'running' || batch.status === 'listing');
    if (!active && !runningId) return undefined;
    pollRef.current = setTimeout(async () => {
      await loadList();
      if (selectedId) await loadBatch(selectedId);
    }, POLL_MS);
    return () => clearTimeout(pollRef.current);
  }, [batch, runningId, selectedId, loadList, loadBatch]);

  // ── actions ──
  const create = async () => {
    setBusy(true);
    try {
      const data = await (await api('action=batch_create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...form, chunk_size: Number(form.chunk_size) || 25, ...printType() }),
      })).json();
      await loadList();
      setSelectedId(data.id);
      setForm((f) => ({ ...f, name: '' }));
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };

  // Uploaded files: one request per file (each can be tens of MB), then finish.
  const addFiles = (list) => {
    const picked = Array.from(list || []).filter((f) => /\.(png|jpe?g|webp|tiff?)$/i.test(f.name));
    setFiles((prev) => {
      const seen = new Set(prev.map((f) => `${f.name}:${f.size}`));
      return [...prev, ...picked.filter((f) => !seen.has(`${f.name}:${f.size}`))];
    });
  };

  const createFromUploads = async () => {
    if (!files.length || upload) return;
    setBusy(true); setError('');
    const failed = [];
    try {
      const created = await (await api('action=batch_upload_create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: form.name, chunk_size: Number(form.chunk_size) || 25, ...printType() }),
      })).json();
      setSelectedId(created.id);
      for (let i = 0; i < files.length; i += 1) {
        const f = files[i];
        setUpload({ done: i, total: files.length, name: f.name, failed });
        const body = new FormData();
        body.append('file', f, f.name);
        try {
          await api(`action=batch_upload_file&id=${created.id}`, { method: 'POST', body });
        } catch (e) { failed.push(`${f.name}: ${e.message}`); }
      }
      setUpload({ done: files.length, total: files.length, name: '', failed });
      await api(`action=batch_upload_done&id=${created.id}`, { method: 'POST' });
      const b = await loadBatch(created.id);
      await loadList();
      if (autoStart && b && b.counts?.pending > 0 && !runningId) {
        await api(`action=batch_run&id=${created.id}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chunk: null }),
        });
        await loadBatch(created.id); await loadList();
      }
      setFiles([]);
      setForm((f) => ({ ...f, name: '' }));
      if (failed.length) setError(`${failed.length} file(s) could not be uploaded: ${failed.join(' · ')}`);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); setUpload(null); }
  };

  const run = async (chunk = null, retryFailed = false) => {
    if (!batch) return;
    setBusy(true);
    try {
      await api(`action=batch_run&id=${batch.id}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chunk, retry_failed: retryFailed }),
      });
      await loadList(); await loadBatch(batch.id);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };

  const pause = async () => {
    try { await api(`action=batch_pause&id=${batch.id}`, { method: 'POST' }); await loadBatch(batch.id); } catch (e) { setError(e.message); }
  };

  const remove = async () => {
    if (!batch || !window.confirm(`Delete "${batch.name}" and all of its saved reports?`)) return;
    try {
      await api(`action=batch_delete&id=${batch.id}`, { method: 'POST' });
      setSelectedId(null); await loadList();
    } catch (e) { setError(e.message); }
  };

  const exportCsv = async () => {
    try {
      const blob = await (await api(`action=batch_export&id=${batch.id}`)).blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `${batch.name.replace(/[^\w.-]+/g, '-')}-qa-report.csv`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) { setError(e.message); }
  };

  const downloadAll = async () => {
    try { await browserDownload(`action=batch_download&id=${batch.id}`, `action=batch_get&id=${batch.id}`); } catch (e) { setError(e.message); }
  };
  const downloadOne = async (it, kind = 'print') => {
    try { await browserDownload(`action=batch_print&id=${batch.id}&idx=${it.idx}&kind=${kind}`, `action=batch_item&id=${batch.id}&idx=${it.idx}`); } catch (e) { setError(e.message); }
  };

  // ── derived ──
  const checkColumns = useMemo(() => {
    const cols = [];
    const seen = new Set();
    for (const it of batch?.items || []) {
      for (const side of ['qa_before', 'qa_after']) {
        for (const [id, c] of Object.entries(it[side]?.checks || {})) {
          if (!seen.has(id)) { seen.add(id); cols.push({ id, label: c.label || id }); }
        }
      }
    }
    return cols;
  }, [batch]);

  const rows = useMemo(() => {
    let items = batch?.items || [];
    if (statusFilter) items = items.filter((it) => it.status === statusFilter);
    if (chunkFilter !== '') {
      const n = Number(chunkFilter), size = batch.chunk_size;
      items = items.filter((it) => Math.floor(it.idx / size) === n);
    }
    return items;
  }, [batch, statusFilter, chunkFilter]);

  const averages = useMemo(() => {
    const done = (batch?.items || []).filter((it) => it.qa_before?.score !== undefined && it.qa_after?.score !== undefined);
    if (!done.length) return null;
    const avg = (k) => done.reduce((s, it) => s + it[k].score, 0) / done.length;
    return { n: done.length, before: avg('qa_before'), after: avg('qa_after') };
  }, [batch]);

  const nextChunk = batch?.chunks?.find((c) => c.status === 'pending' || c.status === 'partial');
  const isRunning = batch?.status === 'running';
  const otherRunning = runningId && runningId !== batch?.id;
  const countFor = (c) => (stats ? stats[c.stat || `cat_${c.key}`] : undefined);

  return (
    <div className="prb-page">
      <header className="prb-header">
        <div>
          <h1>Print Ready Batch</h1>
          <p>Runs Vault artworks through Print Ready (10.75&quot; wide, 300 PPI) with a QA report before and after. Results and the full-size print files are saved on the server until the batch is deleted.</p>
        </div>
      </header>
      {error && <div className="prb-banner">{error}<button onClick={() => setError('')}>×</button></div>}

      <div className="prb-layout">
        <aside className="prb-side">
          <section className="prb-card">
            <h3>New batch</h3>
            <div className="prb-mode">
              <button className={mode === 'upload' ? 'active' : ''} onClick={() => setMode('upload')}>Upload files</button>
              <button className={mode === 'vault' ? 'active' : ''} onClick={() => setMode('vault')}>From Vault</button>
            </div>
            <label>Name<input value={form.name} placeholder={mode === 'upload' ? 'e.g. Client finals — check' : 'e.g. All finals — December'} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
            <div className="prb-type-field">
              <span>Print type</span>
              <div className="prb-mode prb-type">
                {[['dtf', 'DTF'], ['dtg', 'DTG']].map(([v, label]) => (
                  <button key={v} className={form.output_type === v ? 'active' : ''} onClick={() => setForm({ ...form, output_type: v })}>{label}</button>
                ))}
              </div>
            </div>
            {form.output_type === 'dtg' && (
              <label>Max file size (MB)<input type="number" min="1" max="500" step="1" value={form.max_file_mb} onChange={(e) => setForm({ ...form, max_file_mb: e.target.value })} /></label>
            )}
            <p className="prb-hint">
              {form.output_type === 'dtg'
                ? 'Same processing as DTF. A file over the limit is re-saved with maximum lossless compression, then as 8-bit (256 colours + transparency) if still too big. Pixel size and PPI do not change.'
                : 'Full-quality PNG, exactly as before.'}
            </p>
            {mode === 'upload' && (
              <>
                <div className={`prb-drop ${dragging ? 'dragging' : ''}`}
                  onClick={() => fileInputRef.current?.click()}
                  onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}>
                  {files.length
                    ? <span><b>{files.length}</b> file(s) · {(files.reduce((s, f) => s + f.size, 0) / 1e6).toFixed(1)} MB<br /><small>Click or drop to add more</small></span>
                    : <span>Drop artworks here or click to choose<br /><small>PNG, JPEG, WebP, TIFF · many at once</small></span>}
                </div>
                <input ref={fileInputRef} type="file" multiple hidden accept="image/png,image/jpeg,image/webp,image/tiff,.tif,.tiff"
                  onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
                {files.length > 0 && (
                  <ul className="prb-files">
                    {files.slice(0, 50).map((f, i) => (
                      <li key={`${f.name}:${f.size}`}>
                        <span title={f.name}>{f.name}</span><small>{(f.size / 1e6).toFixed(1)} MB</small>
                        <button onClick={() => setFiles((prev) => prev.filter((_, j) => j !== i))} disabled={!!upload} aria-label="Remove">×</button>
                      </li>
                    ))}
                    {files.length > 50 && <li className="prb-muted">…and {files.length - 50} more</li>}
                  </ul>
                )}
                <label>Images per batch<input type="number" min="1" max="200" value={form.chunk_size} onChange={(e) => setForm({ ...form, chunk_size: e.target.value })} /></label>
                <label className="prb-check"><input type="checkbox" checked={autoStart} onChange={(e) => setAutoStart(e.target.checked)} />Start batch 1 as soon as the upload finishes</label>
                {upload && (
                  <div className="prb-upload">
                    <span>Uploading {Math.min(upload.done + 1, upload.total)} of {upload.total}{upload.name ? ` · ${upload.name}` : ''}</span>
                    <span className="prb-bar"><span style={{ width: `${(upload.done / upload.total) * 100}%` }} /></span>
                  </div>
                )}
                <p className="prb-hint">Uploaded files skip the Vault download. Keep this page open until the upload finishes; processing then runs on the server. Each original is deleted once its image is done.</p>
                <button className="prb-btn prb-btn-primary" onClick={createFromUploads} disabled={busy || !files.length}>
                  {upload ? 'Uploading…' : `Upload ${files.length || ''} and create batch`}
                </button>
              </>
            )}
            {mode === 'vault' && (<>
            <label>Vault tab
              <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                {CATEGORIES.map((c) => {
                  const n = countFor(c);
                  return <option key={c.key} value={c.key}>{c.label}{n !== undefined ? ` (${n})` : ''}</option>;
                })}
              </select>
            </label>
            <label>Status
              <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
                {STATUSES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
              </select>
            </label>
            <label>Search (optional)<input value={form.search} placeholder="customer, artwork ID…" onChange={(e) => setForm({ ...form, search: e.target.value })} /></label>
            <label>Images per batch<input type="number" min="1" max="200" value={form.chunk_size} onChange={(e) => setForm({ ...form, chunk_size: e.target.value })} /></label>
            <p className="prb-hint">The file list is fixed when you create it. Batches run one at a time when you press Run. Allow about 1–3 minutes per image. Only PNG, JPEG, WebP and TIFF files are processed; other files are listed as skipped.</p>
            <button className="prb-btn prb-btn-primary" onClick={create} disabled={busy}>Create batch</button>
            </>)}
          </section>

          <section className="prb-card prb-list">
            <h3>Saved batches</h3>
            {!batches.length && <p className="prb-hint">None yet.</p>}
            {batches.map((b) => {
              const c = b.counts || {};
              const finished = (c.done || 0) + (c.failed || 0) + (c.skipped || 0);
              return (
                <button key={b.id} className={`prb-list-item ${selectedId === b.id ? 'active' : ''}`} onClick={() => { setSelectedId(b.id); setDetailIdx(null); }}>
                  <span className="prb-list-name">{b.output_type === 'dtg' && <span className="prb-type-tag">DTG</span>}{b.name}</span>
                  <span className={`prb-pill prb-pill-${b.status}`}>{b.status}</span>
                  <span className="prb-list-meta">{finished}/{b.total} · {fmtDate(b.created)}</span>
                  <span className="prb-bar"><span style={{ width: `${b.total ? (finished / b.total) * 100 : 0}%` }} /></span>
                </button>
              );
            })}
          </section>
        </aside>

        <section className="prb-main">
          {!batch && <div className="prb-empty">Create a batch, or pick a saved one on the left.</div>}
          {batch && (
            <>
              <div className="prb-card prb-summary">
                <div className="prb-summary-head">
                  <div>
                    <h2>{batch.name}</h2>
                    <p className="prb-hint">
                      Created {fmtDate(batch.created)} · {batch.filters?.source === 'upload' ? 'Uploaded files' : categoryLabel(batch.filters?.category)}
                      {batch.filters?.status ? ` · ${STATUSES.find((s) => s.value === batch.filters.status)?.label || batch.filters.status}` : ''}
                      {batch.filters?.search ? ` · “${batch.filters.search}”` : ''} · {batch.chunk_size} per batch
                      {' · '}{batch.options?.output_type === 'dtg' ? `DTG (files under ${batch.options.max_file_mb} MB)` : 'DTF'}
                    </p>
                  </div>
                  <div className="prb-actions">
                    {!isRunning && nextChunk && (
                      <button className="prb-btn prb-btn-primary" disabled={busy || otherRunning || batch.status === 'listing'} onClick={() => run(null)}>
                        Run batch {nextChunk.n + 1} ({nextChunk.from}–{nextChunk.to})
                      </button>
                    )}
                    {!isRunning && batch.counts?.failed > 0 && <button className="prb-btn" disabled={busy || otherRunning} onClick={() => run(null, true)}>Retry failed</button>}
                    {isRunning && <button className="prb-btn" onClick={pause}>Pause after current image</button>}
                    <button className="prb-btn prb-btn-primary" onClick={downloadAll} disabled={!batch.print_files?.count}
                      title="Every kept print file of this batch, full size, in one ZIP">
                      Download print files{batch.print_files?.count ? ` (${batch.print_files.count} · ${fmtBytes(batch.print_files.bytes)})` : ''}
                    </button>
                    <button className="prb-btn" onClick={exportCsv} disabled={!batch.items?.length}>Export CSV</button>
                    <button className="prb-btn prb-btn-danger" onClick={remove} disabled={isRunning}>Delete</button>
                  </div>
                </div>
                {otherRunning && <p className="prb-note">Another batch is running. Only one runs at a time.</p>}
                {batch.status === 'listing' && <p className="prb-note">Reading the file list from the Vault…</p>}
                {batch.status === 'uploading' && <p className="prb-note">Files are being uploaded to this batch…</p>}
                {batch.error && <p className="prb-note prb-note-error">{batch.error}</p>}
                {batch.note && <p className="prb-note">{batch.note}</p>}
                {(() => {
                  const missing = (batch.counts?.done || 0) - (batch.print_files?.count || 0);
                  return missing > 0 ? (
                    <p className="prb-note">
                      {missing} finished image{missing === 1 ? ' has' : 's have'} no print file to download: {missing === 1 ? 'it was' : 'they were'} made before print files were kept, or the server disk was nearly full.
                      {batch.filters?.source === 'upload' ? ' Upload those artworks again in a new batch to get their files.' : ' Create the batch again to get their files.'}
                    </p>
                  ) : null;
                })()}

                <div className="prb-stats">
                  <Stat label="Total" value={batch.total} />
                  <Stat label="Done" value={batch.counts?.done} tone="good" />
                  <Stat label="Failed" value={batch.counts?.failed} tone={batch.counts?.failed ? 'bad' : ''} />
                  <Stat label="Skipped" value={batch.counts?.skipped} />
                  <Stat label="Waiting" value={(batch.counts?.pending || 0) + (batch.counts?.running || 0)} />
                  {averages && <Stat label={`Avg QA (${averages.n})`} value={`${Math.round(averages.before)} → ${Math.round(averages.after)}`} tone={BAND_TONE(averages.after)} />}
                </div>

                <div className="prb-chunks">
                  {(batch.chunks || []).map((c) => (
                    <button key={c.n} className={`prb-chunk prb-chunk-${c.status} ${batch.current_chunk === c.n ? 'current' : ''} ${String(c.n) === chunkFilter ? 'selected' : ''}`}
                      title={`Batch ${c.n + 1}: images ${c.from}–${c.to} · ${c.done} done · ${c.failed} failed`}
                      onClick={() => setChunkFilter(String(c.n) === chunkFilter ? '' : String(c.n))}>
                      {c.n + 1}
                    </button>
                  ))}
                </div>
                {chunkFilter !== '' && !isRunning && (() => {
                  const c = batch.chunks[Number(chunkFilter)];
                  return c && c.status !== 'done' ? (
                    <button className="prb-btn prb-btn-small" disabled={busy || otherRunning} onClick={() => run(c.n, c.status === 'failed')}>
                      Run batch {c.n + 1} now
                    </button>
                  ) : null;
                })()}
              </div>

              <div className="prb-card prb-table-card">
                <div className="prb-table-tools">
                  <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                    <option value="">All statuses</option>
                    {Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                  </select>
                  {chunkFilter !== '' && <span className="prb-chip">Batch {Number(chunkFilter) + 1}<button onClick={() => setChunkFilter('')}>×</button></span>}
                  <span className="prb-hint">{rows.length} image(s). Each QA column shows before → after; hover for values. Click a row for the full report.</span>
                </div>
                <div className="prb-table-wrap">
                  <table className="prb-table">
                    <thead>
                      <tr>
                        <th>#</th><th>Artwork</th><th>Customer</th><th>Status</th><th>Output</th>
                        <th>QA before</th><th>QA after</th>
                        {checkColumns.map((c) => <th key={c.id} className="prb-th-check" title={c.label}>{c.label}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((it) => (
                        <tr key={it.idx} className={`prb-row-${it.status}`} onClick={() => setDetailIdx(it.idx)}>
                          <td>{it.idx + 1}</td>
                          <td className="prb-td-name" title={it.file_name}><b>{it.artwork_code || '—'}</b><span>{it.file_name}</span></td>
                          <td>{it.customer || '—'}</td>
                          <td>
                            <span className={`prb-pill prb-pill-${it.status}`}>{STATUS_LABEL[it.status]}</span>
                            {it.status === 'running' && (
                              <div className="prb-stage">
                                {it.stage || 'Starting'} · {fmtDur(it.started ? Date.now() / 1000 - it.started : 0)}
                                {it.job_progress > 0 && <span className="prb-bar"><span style={{ width: `${Math.round(it.job_progress * 100)}%` }} /></span>}
                              </div>
                            )}
                            {it.status === 'done' && it.seconds && <div className="prb-muted">{fmtDur(it.seconds)}</div>}
                            {it.error && <div className="prb-err" title={it.error}>{it.error}</div>}
                          </td>
                          <td>
                            {it.output_in ? `${it.output_in[0].toFixed(2)}" × ${it.output_in[1].toFixed(2)}"` : '—'}
                            {it.file_bytes && (
                              <div className="prb-muted" title={it.size_method === '8-bit' ? 'Saved as 8-bit (256 colours + transparency) to meet the DTG limit' : it.size_method === 'lossless' ? 'Maximum lossless compression to meet the DTG limit' : ''}>
                                {fmtBytes(it.file_bytes)}{it.size_method === '8-bit' ? ' · 8-bit' : it.size_method === 'lossless' ? ' · lossless' : ''}
                              </div>
                            )}
                            {it.print_file && (
                              <div className="prb-dl">
                                <button className="prb-btn prb-btn-small" title={`${it.print_file.name} · ${fmtBytes(it.print_file.bytes)}`}
                                  onClick={(e) => { e.stopPropagation(); downloadOne(it); }}>PNG</button>
                                {it.print_file.underbase_bytes && (
                                  <button className="prb-btn prb-btn-small" title="White underbase"
                                    onClick={(e) => { e.stopPropagation(); downloadOne(it, 'underbase'); }}>Underbase</button>
                                )}
                              </div>
                            )}
                          </td>
                          <td><Score qa={it.qa_before} /></td>
                          <td><Score qa={it.qa_after} /></td>
                          {checkColumns.map((c) => {
                            const b = it.qa_before?.checks?.[c.id];
                            const a = it.qa_after?.checks?.[c.id];
                            return (
                              <td key={c.id} className="prb-td-check" title={`Before: ${b ? `${b.status} — ${b.value}` : '—'}\nAfter: ${a ? `${a.status} — ${a.value}` : '—'}`}>
                                <span className={`prb-ic ${b?.status || 'none'}`}>{b ? ICON[b.status] || '·' : '·'}</span>
                                <span className="prb-arrow">→</span>
                                <span className={`prb-ic ${a?.status || 'none'}`}>{a ? ICON[a.status] || '·' : '·'}</span>
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </section>
      </div>

      {batch && detailIdx !== null && <ItemDetail batchId={batch.id} idx={detailIdx} onClose={() => setDetailIdx(null)}
        onNav={(d) => setDetailIdx((i) => Math.max(0, Math.min((batch.items?.length || 1) - 1, i + d)))} />}
    </div>
  );
}

function Stat({ label, value, tone = '' }) {
  return <div className={`prb-stat ${tone}`}><span>{label}</span><b>{value ?? 0}</b></div>;
}

function Score({ qa }) {
  if (!qa) return <span className="prb-muted">—</span>;
  if (qa.error) return <span className="prb-err" title={qa.error}>QA error</span>;
  return <span className={`prb-score ${BAND_TONE(qa.score)}`}>{qa.score}<small>{String(qa.band || '').replace(/_/g, ' ')}</small></span>;
}

// ── One image: previews + full QA before/after ──────────────────────────────
function ItemDetail({ batchId, idx, onClose, onNav }) {
  const [data, setData] = useState(null);
  const [imgs, setImgs] = useState({});
  const [err, setErr] = useState('');
  // The parent re-renders on every poll; keep the handlers out of the effect's
  // dependencies so the report is not reloaded every few seconds.
  const handlers = useRef({ onClose, onNav });
  handlers.current = { onClose, onNav };

  useEffect(() => {
    let active = true;
    const urls = [];
    setData(null); setImgs({}); setErr('');
    (async () => {
      try {
        const d = await (await api(`action=batch_item&id=${batchId}&idx=${idx}`)).json();
        if (!active) return;
        setData(d);
        for (const kind of ['before', 'after']) {
          try {
            const blob = await (await api(`action=batch_preview&id=${batchId}&idx=${idx}&kind=${kind}`)).blob();
            const u = URL.createObjectURL(blob); urls.push(u);
            if (active) setImgs((m) => ({ ...m, [kind]: u }));
          } catch { /* no preview for this image */ }
        }
      } catch (e) { if (active) setErr(e.message); }
    })();
    const onKey = (e) => {
      if (e.key === 'Escape') handlers.current.onClose();
      if (e.key === 'ArrowRight') handlers.current.onNav(1);
      if (e.key === 'ArrowLeft') handlers.current.onNav(-1);
    };
    window.addEventListener('keydown', onKey);
    return () => { active = false; urls.forEach((u) => URL.revokeObjectURL(u)); window.removeEventListener('keydown', onKey); };
  }, [batchId, idx]);

  const it = data?.item;
  const before = data?.qa_before, after = data?.qa_after;
  const ids = [];
  for (const qa of [before, after]) for (const c of qa?.checks || []) if (!ids.includes(c.id)) ids.push(c.id);
  const find = (qa, id) => (qa?.checks || []).find((c) => c.id === id);
  const pr = data?.print_ready || {};
  const sizing = pr.sizing?.report;

  return (
    <div className="prb-modal" onClick={onClose}>
      <div className="prb-modal-body" onClick={(e) => e.stopPropagation()}>
        <div className="prb-modal-head">
          <div>
            <h2>#{idx + 1} · {it?.artwork_code || it?.file_name || '…'}</h2>
            <p className="prb-hint">{it?.file_name} · {it?.customer || '—'} · {it?.lifecycle || ''} · {fmtDur(it?.seconds)}</p>
          </div>
          <div className="prb-actions">
            <button className="prb-btn" onClick={() => onNav(-1)}>← Prev</button>
            <button className="prb-btn" onClick={() => onNav(1)}>Next →</button>
            <button className="prb-btn" onClick={onClose}>Close</button>
          </div>
        </div>
        {err && <p className="prb-note prb-note-error">{err}</p>}
        {it?.error && <p className="prb-note prb-note-error">{it.error}</p>}

        <div className="prb-previews">
          <figure><figcaption>Before</figcaption>{imgs.before ? <img src={imgs.before} alt="Before" /> : <span className="prb-muted">No preview</span>}</figure>
          <figure><figcaption>After (print ready)</figcaption>{imgs.after ? <img src={imgs.after} alt="After" /> : <span className="prb-muted">No preview</span>}</figure>
        </div>

        {it?.output_px && (
          <dl className="prb-facts">
            <dt>Source</dt><dd>{(it.source_px || []).join(' × ')}px{it.trimmed ? ' (empty margins trimmed)' : ''}</dd>
            <dt>Output</dt><dd>{it.output_px.join(' × ')}px · {it.output_in[0].toFixed(3)}&quot; × {it.output_in[1].toFixed(3)}&quot; at {Number(it.ppi).toFixed(1)} PPI</dd>
            <dt>Upscale</dt><dd>{it.upscale || '—'}{sizing?.scale ? ` (×${sizing.scale})` : ''}</dd>
            <dt>DTF checks</dt><dd>{it.dtf_status}</dd>
            {it.warnings?.length > 0 && <><dt>Warnings</dt><dd>{it.warnings.join(' · ')}</dd></>}
          </dl>
        )}

        <div className="prb-qa-compare">
          <div className="prb-qa-scores">
            <div><span>QA before</span><Score qa={before} /></div>
            <div><span>QA after</span><Score qa={after} /></div>
          </div>
          {(before?.error || after?.error) && <p className="prb-note prb-note-error">{before?.error || ''} {after?.error || ''}</p>}
          <table className="prb-qa-table">
            <thead><tr><th>Check</th><th>Before</th><th>After</th><th>Limit</th></tr></thead>
            <tbody>
              {ids.map((id) => {
                const b = find(before, id), a = find(after, id);
                return (
                  <tr key={id}>
                    <td><b>{(a || b).label}</b><div className="prb-muted">{(a || b).detail}</div></td>
                    <td className={b?.status}>{b ? <><span className="prb-ic-s">{ICON[b.status]}</span>{b.value_str}</> : '—'}</td>
                    <td className={a?.status}>{a ? <><span className="prb-ic-s">{ICON[a.status]}</span>{a.value_str}</> : '—'}</td>
                    <td className="prb-muted">{(a || b).threshold}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export default PrintReadyBatch;
