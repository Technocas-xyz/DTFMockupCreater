import React, { useCallback, useEffect, useMemo, useState } from 'react';
import './SizeGenerator.css';
import { detectApiBase } from '../utils/apiConfig';
import { garmentSavedAt } from '../utils/garmentPick';
import {
  CHART_SIZES, SIZE_GROUPS, aspectMismatch, fitFamily, groupOf, majority, measurementsOf, nameForSize, newestPerSize,
  outputPixels, planTargets, round2, stepSummary, suggestFamily, varianceRows,
} from '../utils/sizeVariance';

// ── Garment Size Generator ──────────────────────────────────────────────────
// Takes one garment from the Garment Manager library and creates the other
// sizes of it: the photo is stretched to each size's own length and width, and
// each result is saved to the library as an ordinary garment, so Mockup Preview
// and the multi-size previews pick it up with no extra step.
//
// The length and width of every size come from the pattern the library's own
// sizes follow (see utils/sizeVariance.js), not from a straight copy of the base.

const MAX_GARMENTS = 500;
const fmt = (n, d = 2) => (n === null || n === undefined || Number.isNaN(n) ? '—' : Number(n).toFixed(d));
const signed = (n) => (n === null || n === undefined ? '—' : `${n > 0 ? '+' : ''}${fmt(n)}`);
const label = (g) => `${g.description || g.name || 'Untitled'} · ${g.size || '?'}${g.brand ? ` · ${g.brand}` : ''}${g.side ? ` · ${g.side}` : ''}`;

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('The garment image could not be loaded'));
    img.src = url;
  });
}

// Resize to exactly w × h. Large reductions go down in halves so fine detail
// (seams, the collar) is averaged instead of skipped.
function renderResized(img, w, h) {
  let source = img;
  let sw = img.naturalWidth;
  let sh = img.naturalHeight;
  while (sw >= w * 2 || sh >= h * 2) {
    const nw = sw >= w * 2 ? Math.ceil(sw / 2) : sw;
    const nh = sh >= h * 2 ? Math.ceil(sh / 2) : sh;
    const step = document.createElement('canvas');
    step.width = nw; step.height = nh;
    const sctx = step.getContext('2d');
    sctx.imageSmoothingEnabled = true; sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(source, 0, 0, sw, sh, 0, 0, nw, nh);
    source = step; sw = nw; sh = nh;
  }
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, sw, sh, 0, 0, w, h);
  return canvas;
}

function SizeGenerator({ onOpenGarmentManager }) {
  const [library, setLibrary] = useState([]);
  const [apiBase, setApiBase] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [baseId, setBaseId] = useState('');
  const [memberIds, setMemberIds] = useState(new Set());
  const [selected, setSelected] = useState(new Set());
  const [baseImg, setBaseImg] = useState(null);
  const [thumbs, setThumbs] = useState({});
  const [progress, setProgress] = useState(null);       // { done, total, size }
  const [results, setResults] = useState([]);

  // ── library ──
  const loadLibrary = useCallback(async () => {
    setLoading(true);
    try {
      const base = await detectApiBase();
      setApiBase(base);
      const res = await fetch(`${base}/garments.php`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`The garment library could not be read (HTTP ${res.status})`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error('The garment library returned unexpected data');
      const withUrls = data
        .map((g) => ({ ...g, dataUrl: g.dataUrl || (g.imageFile ? `${base}/serve-image.php?file=${g.imageFile}` : null) }))
        .filter((g) => g.dataUrl);
      setLibrary(withUrls);
      setError('');
      return withUrls;
    } catch (e) { setError(e.message); return []; } finally { setLoading(false); }
  }, []);

  useEffect(() => { loadLibrary(); }, [loadLibrary]);

  const base = useMemo(() => library.find((g) => g.id === baseId) || null, [library, baseId]);

  // The garments this base is compared with: same product, view, colour, gender and maker.
  const candidates = useMemo(() => (base
    ? library.filter((g) => (g.type || '') === (base.type || '') && (g.side || 'front') === (base.side || 'front'))
    : []), [library, base]);

  useEffect(() => {
    if (!base) { setMemberIds(new Set()); return; }
    setMemberIds(new Set(suggestFamily(base, library).map((g) => g.id)));
  }, [base, library]);

  // One record per size, the newest, so an old duplicate cannot skew the pattern.
  const members = useMemo(() => {
    if (!base) return [];
    const picked = candidates.filter((g) => g.id === base.id || memberIds.has(g.id));
    return newestPerSize(picked, garmentSavedAt);
  }, [base, candidates, memberIds]);

  // Sizes made by this page lie on the pattern by construction; the pattern is
  // read from the measured ones, so generating never reinforces itself.
  const measured = useMemo(() => {
    const real = members.filter((g) => !g.generated);
    return (real.length ? real : members).map(measurementsOf);
  }, [members]);
  const model = useMemo(() => fitFamily(measured), [measured]);
  const rows = useMemo(() => (model ? varianceRows(measured, model) : []), [measured, model]);
  const summary = useMemo(() => stepSummary(rows), [rows]);
  const existingSizes = useMemo(() => new Set(members.map((g) => g.size)), [members]);
  const plan = useMemo(() => (base && model ? planTargets(base, model, CHART_SIZES, existingSizes) : []), [base, model, existingSizes]);
  const planBySize = useMemo(() => Object.fromEntries(plan.map((p) => [p.size, p])), [plan]);

  // A new base: tick the missing sizes of its own group.
  useEffect(() => {
    if (!base) { setSelected(new Set()); return; }
    const g = groupOf(base.size);
    setSelected(new Set(CHART_SIZES.filter((s) => groupOf(s) === g && !existingSizes.has(s))));
    setResults([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseId]);

  // A size the family has cannot stay ticked once its record is added to it.
  useEffect(() => {
    setSelected((prev) => new Set([...prev].filter((s) => !existingSizes.has(s))));
  }, [existingSizes]);

  useEffect(() => {
    let active = true;
    setBaseImg(null); setThumbs({});
    if (base?.dataUrl) loadImage(base.dataUrl).then((img) => { if (active) setBaseImg(img); }).catch((e) => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [base?.dataUrl]);

  // Small previews of every size, drawn the same way the saved images will be.
  useEffect(() => {
    if (!baseImg || !plan.length) return;
    const out = {};
    for (const p of plan) {
      const px = outputPixels(baseImg.naturalWidth, baseImg.naturalHeight, p.rW, p.rL);
      const k = 120 / Math.max(px.w, px.h);
      out[p.size] = renderResized(baseImg, Math.max(1, Math.round(px.w * k)), Math.max(1, Math.round(px.h * k))).toDataURL('image/png');
    }
    setThumbs(out);
  }, [baseImg, plan]);

  // Sizes are drawn at one common scale in the table, so the differences show.
  const maxWidthIn = useMemo(() => Math.max(1, ...plan.map((p) => p.width)), [plan]);
  // Generated sizes take the brand most of the family carries (one stray
  // spelling on the base, such as "Gilden", must not spread).
  const familyBrand = useMemo(() => majority(members.map((g) => g.brand)) ?? base?.brand ?? '', [members, base]);

  const bm = base?.bodyMapping || {};
  const mismatch = baseImg && aspectMismatch(baseImg.naturalWidth, baseImg.naturalHeight, bm.shirtWidthInches, bm.shirtHeightInches);
  const toMake = CHART_SIZES.filter((s) => selected.has(s) && planBySize[s] && !existingSizes.has(s));
  const overLimit = library.length + toMake.length > MAX_GARMENTS;
  const busy = Boolean(progress);

  const toggleMember = (id) => setMemberIds((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const toggleSize = (s) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(s)) next.delete(s); else next.add(s);
    return next;
  });
  const setGroup = (group, on) => setSelected((prev) => {
    const next = new Set(prev);
    for (const s of group.sizes) {
      if (existingSizes.has(s)) continue;
      if (on) next.add(s); else next.delete(s);
    }
    return next;
  });

  // ── generate and save ──
  const generate = async () => {
    if (!base || !baseImg || !toMake.length || busy || overLimit) return;
    setResults([]); setError('');
    const done = [];
    for (let i = 0; i < toMake.length; i += 1) {
      const size = toMake[i];
      const p = planBySize[size];
      setProgress({ done: i, total: toMake.length, size });
      try {
        const px = outputPixels(baseImg.naturalWidth, baseImg.naturalHeight, p.rW, p.rL);
        const dataUrl = renderResized(baseImg, px.w, px.h).toDataURL('image/png');
        const name = nameForSize(base.description || base.name, base.size, size);
        const body = {
          name, description: name,
          gender: base.gender, brand: familyBrand, styleNo: base.styleNo, type: base.type,
          size, side: base.side, color: base.color, colorHex: base.colorHex, autoTrim: base.autoTrim,
          dataUrl, width: px.w, height: px.h,
          fileName: `${name.replace(/[^\w.-]+/g, '-')}.png`,
          bodyMapping: p.bodyMapping,
          generated: true, generatedFrom: base.id, generatedAt: new Date().toISOString(),
        };
        const res = await fetch(`${apiBase}/garments.php`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const saved = await res.json().catch(() => ({}));
        if (!res.ok || saved.error) throw new Error(saved.error || `Server error ${res.status}`);
        done.push({ size, name, ok: true, length: p.length, width: p.width, id: saved.id });
      } catch (e) {
        done.push({ size, ok: false, message: e.message });
      }
      setResults([...done]);
    }
    setProgress(null);
    await loadLibrary();
  };

  const failed = results.filter((r) => !r.ok);

  // ── render ──
  return (
    <div className="sg-page">
      <header className="sg-header">
        <div>
          <h1>Garment Size Generator</h1>
          <p>Pick one garment and create its other sizes with the right length and width. Results are saved to the Garment Manager library.</p>
        </div>
        {onOpenGarmentManager && <button className="sg-btn" onClick={onOpenGarmentManager}>Open Garment Manager</button>}
      </header>
      {error && <div className="sg-banner">{error}<button onClick={() => setError('')}>×</button></div>}

      <div className="sg-layout">
        <aside className="sg-side">
          <section className="sg-card">
            <h3>1 · Base garment</h3>
            <select value={baseId} onChange={(e) => setBaseId(e.target.value)} disabled={loading || busy}>
              <option value="">{loading ? 'Loading the library…' : `Choose a garment (${library.length})`}</option>
              {[...new Set(library.map((g) => g.type || 'Other'))].sort().map((type) => (
                <optgroup key={type} label={type}>
                  {library.filter((g) => (g.type || 'Other') === type).map((g) => <option key={g.id} value={g.id}>{label(g)}</option>)}
                </optgroup>
              ))}
            </select>
            {base && (
              <div className="sg-base">
                <div className="sg-thumb sg-thumb-big"><img src={base.dataUrl} alt={base.description || base.name} /></div>
                <dl className="sg-facts">
                  <dt>Size</dt><dd>{base.size}</dd>
                  <dt>Length</dt><dd>{fmt(bm.shirtHeightInches)}&quot;</dd>
                  <dt>Width</dt><dd>{fmt(bm.shirtWidthInches)}&quot;</dd>
                  <dt>Print area</dt><dd>{fmt(bm.widthInches)}&quot; × {fmt(bm.heightInches)}&quot;, {fmt(bm.topOffsetInches)}&quot; down</dd>
                </dl>
              </div>
            )}
            {base && familyBrand && (base.brand || '') !== familyBrand && (
              <p className="sg-hint">New sizes will use the brand <b>{familyBrand}</b>, as most of this family does (the base says &ldquo;{base.brand || 'blank'}&rdquo;).</p>
            )}
            {mismatch && (
              <p className="sg-warn">The photo&apos;s own proportions ({baseImg.naturalWidth} × {baseImg.naturalHeight}px) do not match the saved {fmt(bm.shirtWidthInches)}&quot; × {fmt(bm.shirtHeightInches)}&quot;. Generated sizes keep the photo&apos;s proportions and change them by the size ratio, as Mockup Preview does.</p>
            )}
          </section>

          {base && (
            <section className="sg-card">
              <h3>Sizes used to find the pattern</h3>
              <p className="sg-hint">Garments of the same type and view. Tick the ones that are the same garment in other sizes; the base is always included. The newest record of each size is used.</p>
              <ul className="sg-members">
                {[...candidates].sort((a, b) => CHART_SIZES.indexOf(a.size) - CHART_SIZES.indexOf(b.size)).map((g) => {
                  const m = measurementsOf(g);
                  const dup = candidates.some((o) => o.id !== g.id && o.size === g.size && garmentSavedAt(o) > garmentSavedAt(g) && memberIds.has(o.id));
                  return (
                    <li key={g.id} className={dup ? 'sg-dup' : ''}>
                      <label>
                        <input type="checkbox" checked={g.id === base.id || memberIds.has(g.id)} disabled={g.id === base.id || busy} onChange={() => toggleMember(g.id)} />
                        <span className="sg-size">{g.size}</span>
                        <span className="sg-member-name" title={label(g)}>{g.description || g.name}</span>
                        <small>{fmt(m.length)} × {fmt(m.width)}</small>
                      </label>
                      {dup && <small className="sg-muted">older copy, ignored</small>}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </aside>

        <section className="sg-main">
          {!base && <div className="sg-empty">{loading ? 'Loading the garment library…' : 'Choose a base garment on the left.'}</div>}
          {base && !model && <div className="sg-empty">None of the ticked garments has a standard size (2T to 5XL) and saved measurements, so no pattern can be worked out.</div>}

          {base && model && !plan.length && <div className="sg-empty">The base garment&apos;s size ({base.size || 'none'}) is not on the standard size chart (2T to 5XL). Edit it in Garment Manager first.</div>}
          {base && model && plan.length > 0 && (
            <>
              <section className="sg-card">
                <h3>2 · Size variance</h3>
                <p className="sg-lead">
                  Length grows <b>{fmt(summary?.lengthPerSize)}&quot;</b> per size and width <b>{fmt(summary?.widthPerSize)}&quot;</b> per size on average.
                  {' '}Length is <b>{fmt(model.a)}×</b> the standard chart length, width is <b>{fmt(model.k, 3)}×</b> the chart body width (the sleeves add the rest).
                  {summary?.widthStepMin !== null && summary?.widthStepMin !== undefined && <> The measured width steps vary from {fmt(summary.widthStepMin)}&quot; to {fmt(summary.widthStepMax)}&quot;.</>}
                </p>
                <div className="sg-table-wrap">
                  <table className="sg-table">
                    <thead>
                      <tr><th>Size</th><th>Length</th><th>Width</th><th>Δ length</th><th>Δ width</th><th>Width ÷ chart</th><th>Pattern width</th><th>Off pattern</th></tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => (
                        <tr key={r.id || r.size} className={r.flag ? 'sg-flag' : ''}>
                          <td><b>{r.size}</b></td>
                          <td>{fmt(r.length)}&quot;</td>
                          <td>{fmt(r.width)}&quot;</td>
                          <td>{r.dLength === null ? '—' : `${signed(r.dLength)}${r.gap > 1 ? ` (${r.gap} sizes)` : ''}`}</td>
                          <td>{r.dWidth === null ? '—' : `${signed(r.dWidth)}${r.gap > 1 ? ` (${r.gap} sizes)` : ''}`}</td>
                          <td>{fmt(r.widthRatio, 3)}</td>
                          <td>{fmt(r.modelWidth)}&quot;</td>
                          <td>{signed(r.widthError)}&quot;{r.flag ? ' ⚠' : ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {rows.some((r) => r.flag) && <p className="sg-hint">⚠ marks a photo whose width or length is more than 0.3&quot; off the pattern the other sizes follow. These are not changed here; generated sizes follow the pattern.</p>}
              </section>

              <section className="sg-card">
                <h3>3 · Sizes to generate</h3>
                <div className="sg-groups">
                  {SIZE_GROUPS.map((g) => (
                    <span key={g.id} className="sg-group-btns">
                      <b>{g.label}</b>
                      <button onClick={() => setGroup(g, true)} disabled={busy}>all</button>
                      <button onClick={() => setGroup(g, false)} disabled={busy}>none</button>
                    </span>
                  ))}
                </div>
                <div className="sg-table-wrap">
                  <table className="sg-table sg-targets">
                    <thead>
                      <tr><th /><th>Size</th><th>Preview</th><th>Length</th><th>Width</th><th>Δ vs previous</th><th>Print area</th><th>Note</th></tr>
                    </thead>
                    <tbody>
                      {SIZE_GROUPS.map((group) => (
                        <React.Fragment key={group.id}>
                          <tr className="sg-group-row"><td colSpan={8}>{group.label}{group.id !== groupOf(base.size) ? ' · a different cut from the base; treat these as approximate' : ''}</td></tr>
                          {group.sizes.map((s, i) => {
                            const p = planBySize[s];
                            if (!p) return null;
                            const prev = i > 0 ? planBySize[group.sizes[i - 1]] : null;
                            const exists = existingSizes.has(s);
                            // A size the library has shows what it really holds, not the pattern.
                            const have = exists ? members.find((m) => m.size === s) : null;
                            const hbm = have?.bodyMapping || p.bodyMapping;
                            return (
                              <tr key={s} className={exists ? 'sg-exists' : selected.has(s) ? 'sg-on' : ''}>
                                <td><input type="checkbox" checked={selected.has(s) && !exists} disabled={exists || busy} onChange={() => toggleSize(s)} aria-label={`Generate ${s}`} /></td>
                                <td><b>{s}</b></td>
                                <td>
                                  <div className="sg-thumb sg-thumb-scaled">
                                    {(have?.dataUrl || thumbs[s]) ? (
                                      <img src={have?.dataUrl || thumbs[s]} alt={s}
                                        style={{ width: `${Math.max(12, ((have ? Number(hbm.shirtWidthInches) || p.width : p.width) / maxWidthIn) * 100)}%` }} />
                                    ) : null}
                                  </div>
                                </td>
                                <td>{fmt(have ? hbm.shirtHeightInches : p.length)}&quot;</td>
                                <td>{fmt(have ? hbm.shirtWidthInches : p.width)}&quot;</td>
                                <td>{prev ? `${signed(round2(p.length - prev.length))} / ${signed(round2(p.width - prev.width))}` : '—'}</td>
                                <td>{fmt(hbm.widthInches)}&quot; × {fmt(hbm.heightInches)}&quot;</td>
                                <td>{exists ? <span className="sg-pill sg-pill-have">In library</span> : <span className={`sg-pill sg-pill-${p.confidence.replace(/\s+/g, '-')}`}>{p.confidence}</span>}</td>
                              </tr>
                            );
                          })}
                        </React.Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="sg-actions">
                  <button className="sg-btn sg-btn-primary" onClick={generate} disabled={!toMake.length || busy || overLimit || !baseImg}>
                    {busy ? `Generating ${progress.size}… (${progress.done + 1} of ${progress.total})` : `Generate ${toMake.length} size${toMake.length === 1 ? '' : 's'}`}
                  </button>
                  {overLimit && <span className="sg-warn-inline">The library holds at most {MAX_GARMENTS} garments; delete some first.</span>}
                  {!toMake.length && !busy && <span className="sg-muted">Tick the sizes to create. Sizes the family already has are not touched.</span>}
                  {busy && <span className="sg-bar"><span style={{ width: `${(progress.done / progress.total) * 100}%` }} /></span>}
                </div>

                {results.length > 0 && (
                  <div className="sg-results">
                    <h4>{failed.length ? `${results.length - failed.length} saved, ${failed.length} failed` : `${results.length} saved to the library`}</h4>
                    <ul>
                      {results.map((r) => (
                        <li key={r.size} className={r.ok ? 'ok' : 'bad'}>
                          <span>{r.ok ? '✓' : '✕'}</span><b>{r.size}</b>
                          {r.ok ? <>{r.name} · {fmt(r.length)}&quot; × {fmt(r.width)}&quot;</> : <>{r.message}</>}
                        </li>
                      ))}
                    </ul>
                    {!busy && !failed.length && onOpenGarmentManager && <button className="sg-btn" onClick={onOpenGarmentManager}>View them in Garment Manager</button>}
                  </div>
                )}
              </section>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

export default SizeGenerator;
