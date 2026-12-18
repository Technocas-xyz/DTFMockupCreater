import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './PrintReady.css';
import { detectApiBase } from '../utils/apiConfig';
import { authFetch, apiError } from '../utils/authFetch';

// ── Print Ready ─────────────────────────────────────────────────────────────
// Takes the artwork the same way the other tools do (Vault hand-off, upload,
// paste, or the Artwork Editor's current result), sends it to the server-side
// print-ready service, and shows each of the eight steps as it runs. The work
// itself happens on the server at full resolution: the browser only uploads,
// polls, and displays reports and previews.

const DEFAULT_WIDTH_IN = 10.75;
const POLL_MS = 1500;
const JOB_KEY = 'printReady.lastJob';

const STEPS = [
  { id: 'inspect', n: 1, label: 'Image inspection' },
  { id: 'upscale', n: 2, label: 'AI upscaling' },
  { id: 'restore', n: 3, label: 'Image restoration' },
  { id: 'edges', n: 4, label: 'Edge refinement' },
  { id: 'color', n: 5, label: 'Color optimization' },
  { id: 'sizing', n: 6, label: 'Print sizing' },
  { id: 'dtf', n: 7, label: 'DTF preparation' },
  { id: 'export', n: 8, label: 'Final export' },
];

const DEFAULT_SETTINGS = {
  ppi: 300,
  trim: true,
  upscale: 'auto',
  restore: 'auto',
  restore_engine: 'opencv',
  sharpen: 'auto',
  edge_halo: true,
  edge_smooth: 'auto',
  edge_clean: true,
  speck_mm: 0.2,
  brightness: 0,
  contrast: 0,
  saturation: 0,
  vibrance: 0,
  auto_color: false,
  printer_profile: '',
  underbase: true,
  choke_mm: 0.15,
  spread_mm: 0,
  min_line_mm: 0.5,
  min_dot_mm: 0.5,
  export_tiff: false,
  output_type: 'dtf',
  max_file_mb: 10,
};

const SIZE_METHOD = {
  none: 'already under the limit, kept as it is',
  lossless: 'maximum lossless compression (pixels unchanged)',
  '8-bit': 'saved as 8-bit (256 colours + transparency), like Photoshop "Smaller File (8-bit)"',
};

const STATUS_ICON = { pending: '○', running: '◐', done: '✓', warn: '!', skipped: '–', failed: '✕' };

const fmt = (n, d = 2) => (n === null || n === undefined || Number.isNaN(n) ? '—' : Number(n).toFixed(d).replace(/\.?0+$/, ''));
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const fingerprint = (name, size) => `${name || 'artwork'}:${size}`;

function readStoredJob() {
  try {
    const value = JSON.parse(sessionStorage.getItem(JOB_KEY) || 'null');
    return value && /^[0-9a-f]{32}$/.test(value.id) ? value : null;
  } catch { return null; }
}

function readImageSize(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function PrintReady({ sharedArtwork, currentArtwork, onArtworkChange, onSendToMockup }) {
  const [source, setSource] = useState(null);         // { file, url, width, height }
  const [widthIn, setWidthIn] = useState('');
  const [heightIn, setHeightIn] = useState('');
  const [sizeFrom, setSizeFrom] = useState(null);      // 'width' | 'height' | null
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [caps, setCaps] = useState(null);
  const [capsError, setCapsError] = useState('');
  const [job, setJob] = useState(null);
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [previews, setPreviews] = useState({});
  const [finalUrl, setFinalUrl] = useState(null);
  const [view, setView] = useState('compare');
  const [split, setSplit] = useState(50);
  const [openStep, setOpenStep] = useState('inspect');
  const [dragging, setDragging] = useState(false);
  const [qa, setQa] = useState(null);
  const [qaLoading, setQaLoading] = useState(false);
  const [qaError, setQaError] = useState('');
  const fileInputRef = useRef(null);
  const pollRef = useRef(null);
  const loadedSharedRef = useRef(null);
  const resumedRef = useRef(false);
  const urlsRef = useRef([]);

  const track = (url) => { urlsRef.current.push(url); return url; };
  useEffect(() => () => {
    clearTimeout(pollRef.current);
    urlsRef.current.forEach((u) => URL.revokeObjectURL(u));
  }, []);

  const set = (key, value) => setSettings((s) => ({ ...s, [key]: value }));

  // ── Server capabilities ──
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const base = await detectApiBase();
        const res = await authFetch(base, '/print-ready.php?action=capabilities');
        if (!res.ok) throw await apiError(res, 'The print-ready service is unavailable');
        const data = await res.json();
        if (active) { setCaps(data); setCapsError(''); }
      } catch (e) { if (active) setCapsError(e.message); }
    })();
    return () => { active = false; };
  }, []);

  // ── Source artwork ──
  const resetResult = () => {
    clearTimeout(pollRef.current);
    setJob(null); setPreviews({}); setFinalUrl(null); setMessage('');
    setQa(null); setQaError('');
  };

  // `keepJob`: the artwork is the one the remembered job was run on, so its
  // progress/results stay on screen instead of being cleared.
  const loadBlob = useCallback(async (blob, name, keepJob = false) => {
    const file = blob instanceof File ? blob : new File([blob], name || 'artwork.png', { type: blob.type || 'image/png' });
    const url = track(URL.createObjectURL(file));
    const size = await readImageSize(url);
    if (!size) {
      // The browser cannot preview every format (TIFF, for one); the server still can.
      setSource({ file, url: null, width: null, height: null });
    } else {
      setSource({ file, url, ...size });
    }
    if (!keepJob) { resetResult(); sessionStorage.removeItem(JOB_KEY); }
  }, []);

  const loadFromUrl = useCallback(async (url, name, keepJob = false) => {
    try {
      const blob = await fetch(url).then((r) => r.blob());
      await loadBlob(blob, name, keepJob);
    } catch { setMessage('That artwork could not be read.'); }
  }, [loadBlob]);

  // On arrival: load the handed-over artwork, and resume the last job if it
  // was run on that same artwork (the user switched pages while it ran).
  useEffect(() => {
    const key = sharedArtwork?.dataUrl;
    const stored = readStoredJob();
    const sameSource = stored && key && stored.source === fingerprint(sharedArtwork.filename, key.length);
    if (key && loadedSharedRef.current !== key) {
      loadedSharedRef.current = key;
      loadFromUrl(key, sharedArtwork.filename || 'artwork.png', Boolean(sameSource));
    }
    if (stored && (sameSource || !key) && !resumedRef.current) {
      resumedRef.current = true;
      detectApiBase().then((base) => poll(base, stored.id, 0));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sharedArtwork, loadFromUrl]);

  useEffect(() => {
    const onPaste = (e) => {
      const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
      if (item) loadBlob(item.getAsFile(), 'pasted-artwork.png');
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [loadBlob]);

  const onFile = (file) => { if (file) loadBlob(file, file.name); };

  // ── Size (aspect always locked) ──
  const aspect = source?.width && source?.height ? source.width / source.height : null;
  const onWidth = (v) => {
    setWidthIn(v);
    setSizeFrom(v === '' ? null : 'width');
    setHeightIn(v === '' || !aspect ? '' : fmt(Number(v) / aspect, 3));
  };
  const onHeight = (v) => {
    setHeightIn(v);
    setSizeFrom(v === '' ? null : 'height');
    setWidthIn(v === '' || !aspect ? '' : fmt(Number(v) * aspect, 3));
  };

  // Client-side preview of the plan the server will make (it decides for real).
  const plan = useMemo(() => {
    if (!aspect) return null;
    const ppi = Number(settings.ppi) || 300;
    let w;
    if (sizeFrom === 'width' && Number(widthIn) > 0) w = Number(widthIn);
    else if (sizeFrom === 'height' && Number(heightIn) > 0) w = Number(heightIn) * aspect;
    else w = DEFAULT_WIDTH_IN;
    const h = w / aspect;
    const pxW = Math.round(w * ppi);
    const scale = pxW / source.width;
    return { w, h, pxW, pxH: Math.round(h * ppi), scale, sourcePpi: source.width / w, isDefault: !sizeFrom };
  }, [aspect, settings.ppi, sizeFrom, widthIn, heightIn, source]);

  // ── Run ──
  const fetchFile = async (base, id, name) => {
    const res = await authFetch(base, `/print-ready.php?action=file&id=${id}&name=${encodeURIComponent(name)}`);
    if (!res.ok) throw await apiError(res, `Could not load ${name}`);
    return res.blob();
  };

  const loadResults = async (base, data) => {
    const f = data.files || {};
    const out = {};
    for (const key of ['preview_before', 'preview_after', 'preview_underbase', 'preview_detail']) {
      if (f[key]) {
        try { out[key] = track(URL.createObjectURL(await fetchFile(base, data.id, f[key]))); } catch { /* preview only */ }
      }
    }
    setPreviews(out);
    if (f.png) {
      const blob = await fetchFile(base, data.id, f.png);
      // Deliberately not tracked for revoking: the studio's Save FNL and the
      // Mockup page keep using this URL after the user leaves this page.
      const url = URL.createObjectURL(blob);
      setFinalUrl(url);
      // The studio's Save button saves whatever this page reports as current.
      onArtworkChange?.(url);
    }
  };

  const poll = (base, id, delay = POLL_MS) => {
    pollRef.current = setTimeout(async () => {
      try {
        const res = await authFetch(base, `/print-ready.php?action=status&id=${id}`);
        // Finished jobs expire on the server after a day.
        if (res.status === 404) { sessionStorage.removeItem(JOB_KEY); setJob(null); return; }
        if (!res.ok) throw await apiError(res, 'Could not read progress');
        const data = await res.json();
        setJob(data);
        if (data.status === 'done') {
          setMessage('Print-ready file finished. Loading results…');
          await loadResults(base, data);
          setMessage('');
          setView('compare');
        } else if (data.status === 'failed') {
          setMessage(data.error || 'Processing failed.');
          if (data.files?.preview_before) loadResults(base, data).catch(() => {});
        } else {
          poll(base, id);
        }
      } catch (e) {
        setMessage(`${e.message} — retrying…`);
        poll(base, id);
      }
    }, delay);
  };


  const run = async () => {
    if (!source || submitting) return;
    const limit = caps?.limits?.max_upload_mb;
    if (limit && source.file.size > limit * 1024 * 1024) {
      setMessage(`The file is ${mb(source.file.size)}; the server accepts up to ${limit} MB.`);
      return;
    }
    resetResult();
    setSubmitting(true);
    setMessage('Uploading…');
    try {
      const options = { ...settings, printer_profile: settings.printer_profile || null };
      options.ppi = Number(options.ppi);
      if (sizeFrom === 'width' && Number(widthIn) > 0) options.target_width_in = Number(widthIn);
      if (sizeFrom === 'height' && Number(heightIn) > 0) options.target_height_in = Number(heightIn);
      for (const k of ['speck_mm', 'choke_mm', 'spread_mm', 'min_line_mm', 'min_dot_mm', 'brightness', 'contrast', 'saturation', 'vibrance']) {
        options[k] = Number(options[k]) || 0;
      }
      options.min_line_mm = options.min_line_mm || 0.5;
      options.min_dot_mm = options.min_dot_mm || 0.5;
      options.max_file_mb = Math.min(500, Math.max(1, Number(options.max_file_mb) || 10));

      const form = new FormData();
      form.append('file', source.file, source.file.name);
      form.append('options', JSON.stringify(options));
      const base = await detectApiBase();
      const res = await authFetch(base, '/print-ready.php?action=create', { method: 'POST', body: form });
      if (!res.ok) throw await apiError(res, 'The job could not be started');
      const data = await res.json();
      // Same fingerprint the arrival effect computes for a Vault hand-off.
      const shared = sharedArtwork?.dataUrl && loadedSharedRef.current === sharedArtwork.dataUrl;
      sessionStorage.setItem(JOB_KEY, JSON.stringify({
        id: data.id,
        source: shared ? fingerprint(sharedArtwork.filename, sharedArtwork.dataUrl.length) : fingerprint(source.file.name, source.file.size),
      }));
      setJob({ id: data.id, status: data.status, steps: {} });
      setMessage('');
      setOpenStep('inspect');
      poll(base, data.id);
    } catch (e) {
      setMessage(e.message);
    } finally { setSubmitting(false); }
  };

  const download = async (key) => {
    if (!job?.files?.[key]) return;
    try {
      const base = await detectApiBase();
      const blob = await fetchFile(base, job.id, job.files[key]);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = job.files[key];
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) { setMessage(e.message); }
  };

  // QA of the finished PNG. The server fetches the file and calls the QA API,
  // so the key stays server-side and the big file is not re-uploaded.
  const runQa = async () => {
    if (!job?.files?.png || qaLoading) return;
    setQaLoading(true); setQaError('');
    try {
      const base = await detectApiBase();
      const res = await authFetch(base, `/print-ready.php?action=qa&id=${job.id}&name=${encodeURIComponent(job.files.png)}`, { method: 'POST' });
      if (!res.ok) throw await apiError(res, 'QA could not be run');
      setQa(await res.json());
      setOpenStep(null);
    } catch (e) { setQaError(e.message); } finally { setQaLoading(false); }
  };

  const running = job && (job.status === 'queued' || job.status === 'running');
  const done = job?.status === 'done';
  const result = job?.result;
  const aiCaps = caps?.ai_upscale;

  // ── Render ──
  return (
    <div className="pr-page">
      <header className="pr-header">
        <div>
          <h1>Print Ready</h1>
          <p>Prepares an artwork for DTF printing: inspects it, enlarges it to print size, restores and refines it, then exports a validated file.</p>
        </div>
        <div className="pr-header-actions">
          {done && job.files?.png && (
            <button className="pr-btn pr-btn-qa" onClick={runQa} disabled={qaLoading}>
              {qaLoading ? 'Running QA…' : qa ? 'Re-run QA' : 'Run QA'}
            </button>
          )}
          {done && <button className="pr-btn" onClick={() => download('png')}>Download PNG</button>}
          {done && job.files?.tiff && <button className="pr-btn" onClick={() => download('tiff')}>Download TIFF</button>}
          {done && job.files?.underbase && <button className="pr-btn pr-btn-ghost" onClick={() => download('underbase')}>Underbase</button>}
          {done && finalUrl && onSendToMockup && <button className="pr-btn pr-btn-ghost" onClick={() => onSendToMockup(finalUrl)}>Send to Mockup</button>}
        </div>
      </header>

      {capsError && <div className="pr-banner pr-banner-error">Print-ready service: {capsError}</div>}
      {caps && aiCaps && !aiCaps.available && (
        <div className="pr-banner">AI upscaling is unavailable on the server ({aiCaps.error || 'model not loaded'}). Lanczos resampling will be used.</div>
      )}

      <div className="pr-layout">
        {/* ═══ SETTINGS ═══ */}
        <aside className="pr-panel pr-settings">
          <section className="pr-card">
            <h3>Artwork</h3>
            <div
              className={`pr-drop ${dragging ? 'dragging' : ''}`}
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => { e.preventDefault(); setDragging(false); onFile(e.dataTransfer.files[0]); }}
            >
              {source?.url ? <img src={source.url} alt="Source artwork" /> : <span>{source ? source.file.name : 'Drop, paste, or click to choose an image'}</span>}
            </div>
            <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/tiff,.tif,.tiff" hidden onChange={(e) => { onFile(e.target.files[0]); e.target.value = ''; }} />
            {currentArtwork && currentArtwork !== finalUrl && (
              <button className="pr-btn pr-btn-ghost pr-btn-full" onClick={() => loadFromUrl(currentArtwork, sharedArtwork?.filename || 'artwork.png')}>
                Use current editor artwork
              </button>
            )}
            {source && (
              <dl className="pr-facts">
                <dt>File</dt><dd title={source.file.name}>{source.file.name}</dd>
                <dt>Pixels</dt><dd>{source.width ? `${source.width} × ${source.height}` : 'read on server'}</dd>
                <dt>Size</dt><dd>{mb(source.file.size)}</dd>
              </dl>
            )}
          </section>

          <section className="pr-card">
            <h3>Print type</h3>
            <div className="pr-type">
              {[['dtf', 'DTF'], ['dtg', 'DTG']].map(([v, label]) => (
                <button key={v} className={settings.output_type === v ? 'active' : ''} onClick={() => set('output_type', v)}>{label}</button>
              ))}
            </div>
            {settings.output_type === 'dtg' ? (
              <>
                <NumberField label="Max file size (MB)" value={settings.max_file_mb} step={1} min={1} max={500} onChange={(v) => set('max_file_mb', v)} />
                <p className="pr-hint">Same processing as DTF. If the PNG is larger than this, it is re-saved with maximum lossless compression, then as 8-bit (256 colours + transparency) if still too big. Pixel size and PPI do not change.</p>
              </>
            ) : <p className="pr-hint">Full-quality PNG, exactly as before.</p>}
          </section>

          <section className="pr-card">
            <h3>6 · Print size</h3>
            <div className="pr-row2">
              <label>Width (in)<input type="number" min="0.1" step="0.01" value={widthIn} placeholder={plan ? fmt(plan.w, 2) : String(DEFAULT_WIDTH_IN)} onChange={(e) => onWidth(e.target.value)} /></label>
              <label>Height (in)<input type="number" min="0.1" step="0.01" value={heightIn} placeholder={plan ? fmt(plan.h, 2) : 'auto'} onChange={(e) => onHeight(e.target.value)} /></label>
            </div>
            <Toggle label="Size the artwork, not the canvas (trim empty margins)" value={settings.trim} onChange={(v) => set('trim', v)} />
            <label>Resolution
              <select value={settings.ppi} onChange={(e) => set('ppi', Number(e.target.value))}>
                {[150, 200, 300, 360, 600].map((p) => <option key={p} value={p}>{p} PPI{p === 300 ? ' (standard)' : ''}</option>)}
              </select>
            </label>
            {plan && (
              <p className="pr-hint">
                {settings.trim && <>Empty transparent margins are trimmed first, so this size is the artwork&apos;s own size; the final height and pixels appear in step 6. </>}
                {plan.isDefault ? 'No size set: width locked to 10.75", height proportional. ' : 'Proportions are locked. '}
                Output {fmt(plan.w)}" × {fmt(plan.h)}" = {plan.pxW} × {plan.pxH}px.{' '}
                {Math.abs(plan.scale - 1) <= 0.01 ? 'Pixels already match; no resampling.'
                  : plan.scale < 1 ? `Reduced from ${Math.round(plan.sourcePpi)} PPI.`
                    : `Needs ×${fmt(plan.scale)} enlargement (source is ${Math.round(plan.sourcePpi)} PPI at this size).`}
              </p>
            )}
          </section>

          <section className="pr-card">
            <h3>2 · Upscaling · 3 · Restoration</h3>
            <label>AI upscaling
              <select value={settings.upscale} onChange={(e) => set('upscale', e.target.value)}>
                <option value="auto">Auto (only when needed)</option>
                <option value="2x">2× super-resolution</option>
                <option value="4x">4× super-resolution</option>
                <option value="off">Off (Lanczos)</option>
              </select>
            </label>
            <label>Noise &amp; compression clean-up
              <select value={settings.restore} onChange={(e) => set('restore', e.target.value)}>
                <option value="auto">Auto (from inspection)</option>
                <option value="light">Light</option>
                <option value="strong">Strong</option>
                <option value="off">Off</option>
              </select>
            </label>
            <label>Restoration engine
              <select value={settings.restore_engine} onChange={(e) => set('restore_engine', e.target.value)}>
                <option value="opencv">OpenCV (fast)</option>
                <option value="swinir" disabled={caps && !caps.swinir?.available}>SwinIR JPEG repair (slow; small images only){caps && !caps.swinir?.available ? ' — not installed' : ''}</option>
              </select>
            </label>
            <label>Detail definition (sharpen)
              <select value={settings.sharpen} onChange={(e) => set('sharpen', e.target.value)}>
                <option value="auto">Auto (from inspection)</option>
                <option value="light">Light</option>
                <option value="strong">Strong</option>
                <option value="off">Off</option>
              </select>
            </label>
          </section>

          <section className="pr-card">
            <h3>4 · Edges</h3>
            <Toggle label="Remove halos" value={settings.edge_halo} onChange={(v) => set('edge_halo', v)} />
            <Toggle label="Clean transparent boundary" value={settings.edge_clean} onChange={(v) => set('edge_clean', v)} />
            <label>Smooth jagged edges
              <select value={settings.edge_smooth} onChange={(e) => set('edge_smooth', e.target.value)}>
                <option value="auto">Auto (only if jagged)</option>
                <option value="on">Always</option>
                <option value="off">Off</option>
              </select>
            </label>
            <NumberField label="Remove specks smaller than (mm)" value={settings.speck_mm} step={0.05} min={0} max={2} onChange={(v) => set('speck_mm', v)} disabled={!settings.edge_clean} />
          </section>

          <section className="pr-card">
            <h3>5 · Color</h3>
            <Slider label="Brightness" value={settings.brightness} onChange={(v) => set('brightness', v)} />
            <Slider label="Contrast" value={settings.contrast} onChange={(v) => set('contrast', v)} />
            <Slider label="Saturation" value={settings.saturation} onChange={(v) => set('saturation', v)} />
            <Slider label="Vibrance" value={settings.vibrance} onChange={(v) => set('vibrance', v)} />
            <Toggle label="Auto levels (washed-out art only)" value={settings.auto_color} onChange={(v) => set('auto_color', v)} />
            <label>Printer profile (soft-proof)
              <select value={settings.printer_profile} onChange={(e) => set('printer_profile', e.target.value)}>
                <option value="">None — export sRGB</option>
                {(caps?.printer_profiles || []).map((p) => <option key={p.file} value={p.file}>{p.description || p.file}</option>)}
              </select>
            </label>
            {caps && !(caps.printer_profiles || []).length && <p className="pr-hint">No printer profiles installed. Output is tagged sRGB, the standard RIP input.</p>}
          </section>

          <section className="pr-card">
            <h3>7 · DTF · 8 · Export</h3>
            <Toggle label="Generate white underbase" value={settings.underbase} onChange={(v) => set('underbase', v)} />
            <div className="pr-row2">
              <NumberField label="Choke (mm)" value={settings.choke_mm} step={0.05} min={0} max={2} onChange={(v) => set('choke_mm', v)} />
              <NumberField label="Spread (mm)" value={settings.spread_mm} step={0.05} min={0} max={2} onChange={(v) => set('spread_mm', v)} />
            </div>
            <div className="pr-row2">
              <NumberField label="Min line (mm)" value={settings.min_line_mm} step={0.05} min={0.05} max={5} onChange={(v) => set('min_line_mm', v)} />
              <NumberField label="Min dot (mm)" value={settings.min_dot_mm} step={0.05} min={0.05} max={5} onChange={(v) => set('min_dot_mm', v)} />
            </div>
            <Toggle label="Also export TIFF" value={settings.export_tiff} onChange={(v) => set('export_tiff', v)} />
            <button className="pr-btn pr-btn-text" onClick={() => setSettings(DEFAULT_SETTINGS)}>Reset to standard settings</button>
          </section>

          <button className="pr-btn pr-btn-primary pr-btn-full pr-run" onClick={run} disabled={!source || submitting || running || !!capsError}>
            {submitting ? 'Uploading…' : running ? 'Processing…' : done ? 'Process again' : 'Make print ready'}
          </button>
          {message && <p className={`pr-message ${job?.status === 'failed' ? 'error' : ''}`}>{message}</p>}
        </aside>

        {/* ═══ PREVIEW ═══ */}
        <section className="pr-stage">
          <div className="pr-tabs">
            {[
              ['compare', 'Before / after', previews.preview_before && previews.preview_after],
              ['after', 'Result', previews.preview_after],
              ['underbase', 'White underbase', previews.preview_underbase],
              ['detail', 'Detail check', previews.preview_detail],
            ].map(([id, label, ok]) => (
              <button key={id} className={view === id ? 'active' : ''} disabled={!ok} onClick={() => setView(id)}>{label}</button>
            ))}
          </div>
          <div className={`pr-canvas ${view === 'underbase' ? 'dark' : 'checker'}`}>
            {!previews.preview_after && source?.url && !running && <img className="pr-img" src={source.url} alt="Source" />}
            {!source && <p className="pr-empty">Open an artwork from the Vault, the Artwork Editor, or drop a file on the left.</p>}
            {running && (
              <div className="pr-running">
                <div className="pr-spinner" />
                <p>{job.status === 'queued' ? `Waiting in queue${job.queue_position ? ` (position ${job.queue_position + 1})` : ''}…` : `${STEPS.find((s) => s.id === job.current_step)?.label || 'Working'}…`}</p>
                <div className="pr-progress"><span style={{ width: `${Math.round((job.progress || 0) * 100)}%` }} /></div>
              </div>
            )}
            {!running && view === 'compare' && previews.preview_before && previews.preview_after && (
              <div className="pr-compare">
                <img className="pr-img" src={previews.preview_before} alt="Before" />
                <img className="pr-img pr-after" src={previews.preview_after} alt="After" style={{ clipPath: `inset(0 0 0 ${split}%)` }} />
                <div className="pr-split" style={{ left: `${split}%` }} />
                <input className="pr-split-input" type="range" min="0" max="100" value={split} onChange={(e) => setSplit(Number(e.target.value))} aria-label="Before and after split" />
                <span className="pr-tag pr-tag-left">Before</span><span className="pr-tag pr-tag-right">After</span>
              </div>
            )}
            {!running && view === 'after' && previews.preview_after && <img className="pr-img" src={previews.preview_after} alt="Result" />}
            {!running && view === 'underbase' && previews.preview_underbase && <img className="pr-img" src={previews.preview_underbase} alt="White underbase" />}
            {!running && view === 'detail' && previews.preview_detail && (
              <>
                <img className="pr-img" src={previews.preview_detail} alt="Detail check" />
                <div className="pr-legend"><span className="thin" />Thinner than min line <span className="small" />Smaller than min dot <span className="lost" />No underbase after choke</div>
              </>
            )}
          </div>
          {done && result?.output && (
            <div className={`pr-final ${result.output.valid ? 'ok' : 'bad'}`}>
              <strong>{result.output.valid ? '✓ Validated' : '✕ Validation failed'}</strong>
              <span>{result.output.width_px} × {result.output.height_px}px</span>
              <span>{fmt(result.output.width_in)}" × {fmt(result.output.height_in)}" at {fmt(result.output.ppi, 1)} PPI</span>
              <span>{result.output.file_size?.method === '8-bit' ? '8-bit PNG · sRGB · transparency kept' : 'RGBA PNG · sRGB · alpha preserved'}</span>
              {result.output.output_type === 'dtg' && result.output.file_size && (
                <span className={result.output.file_size.under_limit ? '' : 'pr-dtf pr-dtf-warn'}>
                  DTG · {mb(result.output.file_size.final_bytes)} (limit {fmt(result.output.file_size.limit_mb)} MB)
                </span>
              )}
              <span className={`pr-dtf pr-dtf-${result.dtf_status}`}>DTF checks: {result.dtf_status}</span>
            </div>
          )}
        </section>

        {/* ═══ STEP REPORTS ═══ */}
        <aside className="pr-panel pr-steps">
          {(qa || qaError || qaLoading) && <QaReport qa={qa} error={qaError} loading={qaLoading} onClose={() => { setQa(null); setQaError(''); }} />}
          {STEPS.map((s) => {
            const st = job?.steps?.[s.id] || { status: 'pending' };
            const isOpen = openStep === s.id;
            return (
              <div key={s.id} className={`pr-step pr-step-${st.status}`}>
                <button className="pr-step-head" onClick={() => setOpenStep(isOpen ? null : s.id)}>
                  <span className="pr-step-icon">{STATUS_ICON[st.status] || '○'}</span>
                  <span className="pr-step-title">{s.n}. {s.label}</span>
                  {st.status === 'running' && st.progress > 0 && st.progress < 1 && <span className="pr-step-meta">{Math.round(st.progress * 100)}%</span>}
                  {st.seconds !== undefined && <span className="pr-step-meta">{fmt(st.seconds, 1)}s</span>}
                </button>
                {isOpen && st.report && <div className="pr-step-body"><StepReport id={s.id} report={st.report} /></div>}
                {isOpen && !st.report && <div className="pr-step-body pr-muted">{st.status === 'pending' ? 'Not run yet.' : 'Running…'}</div>}
              </div>
            );
          })}
          {done && result?.warnings?.length > 0 && (
            <div className="pr-card pr-warnings">
              <h3>Things to review</h3>
              <ul>{result.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

// ── Small controls ──────────────────────────────────────────────────────────
function Toggle({ label, value, onChange }) {
  return (
    <label className="pr-toggle">
      <span>{label}</span>
      <button type="button" className={value ? 'on' : ''} onClick={() => onChange(!value)} aria-pressed={value}>{value ? 'On' : 'Off'}</button>
    </label>
  );
}

function Slider({ label, value, onChange }) {
  return (
    <label className="pr-slider">
      <span>{label} <b>{value > 0 ? `+${value}` : value}</b></span>
      <input type="range" min="-100" max="100" value={value} onChange={(e) => onChange(Number(e.target.value))} onDoubleClick={() => onChange(0)} />
    </label>
  );
}

function NumberField({ label, value, onChange, step, min, max, disabled }) {
  return (
    <label>{label}
      <input type="number" value={value} step={step} min={min} max={max} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

// ── QA report (PhotoCraft QA API) ───────────────────────────────────────────
const QA_ORDER = { fail: 0, warn: 1, pass: 2 };

function QaReport({ qa, error, loading, onClose }) {
  if (loading && !qa) {
    return <div className="pr-card pr-qa"><h3>QA report</h3><p className="pr-muted">Checking the print-ready file…</p></div>;
  }
  if (error) {
    return (
      <div className="pr-card pr-qa pr-qa-error">
        <div className="pr-qa-head"><h3>QA report</h3><button className="pr-btn-text pr-btn" onClick={onClose}>Close</button></div>
        <p>{error}</p>
      </div>
    );
  }
  const checks = [...(qa.checks || [])].sort((a, b) => (QA_ORDER[a.status] ?? 3) - (QA_ORDER[b.status] ?? 3));
  const counts = checks.reduce((acc, c) => ({ ...acc, [c.status]: (acc[c.status] || 0) + 1 }), {});
  const img = qa.image || {};
  const tone = qa.score >= 85 ? 'good' : qa.score >= 60 ? 'mid' : 'bad';
  return (
    <div className="pr-card pr-qa">
      <div className="pr-qa-head">
        <h3>QA report</h3>
        <button className="pr-btn-text pr-btn" onClick={onClose}>Close</button>
      </div>
      <div className={`pr-qa-score ${tone}`}>
        <strong>{qa.score}</strong><span>/100</span>
        <em>{String(qa.band || '').replace(/_/g, ' ')}</em>
      </div>
      <p className="pr-muted">
        {img.width} × {img.height}px · {img.dpi ? `${fmt(img.dpi, 1)} DPI` : 'no DPI'}
        {img.print_in ? ` · ${fmt(img.print_in[0])}" × ${fmt(img.print_in[1])}"` : ''}
        {' · '}{counts.pass || 0} pass, {counts.warn || 0} warn, {counts.fail || 0} fail
      </p>
      <ul className="pr-checks">
        {checks.map((c) => (
          <li key={c.id} className={c.status}>
            <span>{c.status === 'pass' ? '✓' : c.status === 'warn' ? '!' : '✕'}</span>
            <div>
              <b>{c.label}</b> {c.value_str}
              {(c.detail || (c.threshold && c.threshold !== 'informational')) && (
                <div className="pr-qa-detail">{[c.detail, c.threshold && c.threshold !== 'informational' ? `limit: ${c.threshold}` : ''].filter(Boolean).join(' · ')}</div>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ── Step reports ────────────────────────────────────────────────────────────
function Facts({ rows }) {
  return (
    <dl className="pr-facts">
      {rows.filter(Boolean).map(([k, v]) => (<React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>))}
    </dl>
  );
}

function Notes({ warnings = [], notes = [] }) {
  if (!warnings.length && !notes.length) return null;
  return (
    <ul className="pr-notes">
      {warnings.map((w, i) => <li key={`w${i}`} className="warn">{w}</li>)}
      {notes.map((n, i) => <li key={`n${i}`}>{n}</li>)}
    </ul>
  );
}

function StepReport({ id, report: r }) {
  if (id === 'inspect') {
    const t = r.transparency, e = r.edges;
    return (
      <>
        <Facts rows={[
          ['Pixels', `${r.dimensions.width} × ${r.dimensions.height} (${r.dimensions.megapixels} MP)`],
          ['File', `${r.file.format} · ${r.file.mode} · ${r.file.bit_depth}-bit${r.file.dpi ? ` · ${r.file.dpi[0]} DPI tag` : ''}`],
          ['Color profile', `${r.file.icc_profile || 'none (sRGB assumed)'}${r.file.icc_converted_to_srgb ? ' → converted to sRGB' : ''}`],
          ['Transparency', t.alpha_used ? `${fmt(t.transparent_pct, 1)}% transparent, ${fmt(t.semi_transparent_pct, 1)}% semi` : (t.has_alpha_channel ? 'alpha channel present but unused' : 'none')],
          ['Canvas edge clear', `${fmt(t.border_transparent_pct, 1)}%`],
          ['Sharpness', `${r.sharpness.rating} (${fmt(r.sharpness.laplacian_variance, 0)})`],
          ['Noise', `${r.noise.rating} (σ ${fmt(r.noise.sigma, 1)})`],
          ['Compression', `${r.compression.artifacts} (${fmt(r.compression.blockiness, 2)})`],
          ['Edges', e.quality + (e.antialiased !== null ? ` · AA ${fmt(e.antialiased, 2)}` : '')],
          (e.light_halo_pct || e.dark_halo_pct) ? ['Halo', `light ${e.light_halo_pct}% · dark ${e.dark_halo_pct}% of edge pixels`] : null,
          r.detail.min_stroke_px !== null ? ['Finest stroke', `${r.detail.min_stroke_px}px · ${r.detail.thin_stroke_pct}% under 3px`] : null,
        ]} />
        <Notes warnings={r.warnings} notes={r.notes} />
      </>
    );
  }
  if (id === 'sizing') {
    return (
      <>
        <Facts rows={[
          r.trim ? ['Trimmed', `${r.trim.from_px.join(' × ')} → ${r.trim.to_px.join(' × ')}px (empty margins removed)`] : null,
          ['Size from', r.size_source],
          ['Print size', `${fmt(r.width_in)}" × ${fmt(r.height_in)}"`],
          ['Pixels', `${r.source_px.join(' × ')} → ${r.target_px.join(' × ')}`],
          ['Resolution', `${fmt(r.output_ppi, 1)} PPI (source gives ${fmt(r.source_ppi_at_size, 0)} PPI at this size)`],
          ['Scale', `×${fmt(r.scale, 3)} · ${r.resample}`],
          ['Method', r.method === 'ai' ? `AI ${r.ai_factor}× then exact fit` : r.method],
        ]} />
        <Notes warnings={r.warnings} notes={r.notes} />
      </>
    );
  }
  if (id === 'upscale') {
    return (
      <>
        <Facts rows={[
          ['Engine', r.engine],
          ['Pixels', `${(r.from_px || []).join(' × ')} → ${(r.to_px || []).join(' × ')}`],
          r.factor ? ['Super-resolution', `${r.factor}×, denoise ${r.denoise_strength}`] : null,
          r.model_seconds !== undefined ? ['Model time', `${r.model_seconds}s`] : null,
          r.guarded_pct !== undefined ? ['Preservation guard', `${r.guarded_pct}% of the artwork fell back to the original`] : null,
          r.mean_color_shift !== undefined ? ['Color shift', `${r.mean_color_shift} / 255`] : null,
          r.alpha ? ['Alpha', r.alpha] : null,
        ]} />
        {r.reason && <p className="pr-muted">{r.reason}</p>}
      </>
    );
  }
  if (id === 'restore') {
    const b = r.before_resize || {}, a = r.after_resize || {};
    return (
      <Facts rows={[
        ['Clean-up', b.applied ? `${b.engine}${b.strength ? ` (h ${b.strength})` : ''}` : 'not needed'],
        ['', b.reason],
        b.note ? ['', b.note] : null,
        ['Detail definition', a.applied ? `amount ${a.amount}, radius ${a.radius_px}px` : 'not applied'],
        ['', a.reason],
      ]} />
    );
  }
  if (id === 'edges') {
    return (
      <>
        <Facts rows={[
          ['Halo pixels fixed', `${(r.halo_light_fixed + r.halo_dark_fixed).toLocaleString()} (light ${r.halo_light_fixed}, dark ${r.halo_dark_fixed})`],
          ['Jagged edges', r.smoothed ? `smoothed · ${r.outline_pixels_protected} outline pixels protected` : 'not smoothed'],
          ['Alpha dust cleared', r.dust_cleared.toLocaleString()],
          ['Specks removed', r.specks_removed.toLocaleString()],
        ]} />
        <Notes notes={r.steps} />
      </>
    );
  }
  if (id === 'color') {
    const p = r.soft_proof;
    return (
      <Facts rows={[
        ['Adjustments', r.applied.join(', ')],
        ['Source profile', `${r.source_profile}${r.converted_to_srgb ? ' → sRGB' : ''}`],
        ['Output profile', r.output_profile],
        p ? ['Soft-proof', p.error ? p.error : `${p.description}: ${p.out_of_gamut_pct}% out of gamut (mean ΔE ${p.mean_delta_e})`] : ['Printer profiles', `${r.printer_profiles_installed} installed`],
      ]} />
    );
  }
  if (id === 'dtf') {
    return (
      <>
        <Facts rows={[
          ['Underbase', `${r.underbase}${r.choke_px ? ` (${r.choke_px}px choke)` : ''}`],
          ['Spread', r.spread_px ? `${r.spread_px}px` : 'none'],
        ]} />
        <ul className="pr-checks">
          {r.checks.map((c) => (
            <li key={c.id} className={c.status}><span>{c.status === 'pass' ? '✓' : c.status === 'warn' ? '!' : '✕'}</span><div><b>{c.label}</b> {c.message}</div></li>
          ))}
        </ul>
      </>
    );
  }
  if (id === 'export') {
    return (
      <ul className="pr-checks">
        {Object.entries(r.validation || {}).map(([kind, v]) => (
          <li key={kind} className={v.valid ? 'pass' : 'fail'}>
            <span>{v.valid ? '✓' : '✕'}</span>
            <div>
              <b>{kind.toUpperCase()}</b> {r.files?.[kind]}<br />
              {v.width_px} × {v.height_px}px · {v.mode} · {fmt(v.ppi?.[0], 1)} PPI · {mb(v.bytes)}
              {!v.valid && <> · failed: {Object.entries(v.checks).filter(([, ok]) => !ok).map(([k]) => k).join(', ')}</>}
              {v.size_reduction && (
                <>
                  <br />DTG limit {fmt(v.size_reduction.limit_mb)} MB: {mb(v.size_reduction.original_bytes)} → {mb(v.size_reduction.final_bytes)}, {SIZE_METHOD[v.size_reduction.method] || v.size_reduction.method}
                  {!v.size_reduction.under_limit && <> · <b>still above the limit</b></>}
                </>
              )}
              {v.difference && (
                <><br />Difference from the full file: colour {fmt(v.difference.colour_mean)} / 255 on average{v.difference.psnr_db ? ` (PSNR ${fmt(v.difference.psnr_db, 1)} dB)` : ''}, transparency {fmt(v.difference.alpha_mean)} / 255</>
              )}
            </div>
          </li>
        ))}
      </ul>
    );
  }
  return <pre className="pr-raw">{JSON.stringify(r, null, 2)}</pre>;
}

export default PrintReady;
