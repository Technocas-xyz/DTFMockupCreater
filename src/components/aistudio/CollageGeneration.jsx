import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { collageApi, seconds, usd, useFileUrl, when } from './api';
import ImageViewer from './ImageViewer';
import FlareQueue, { FlarePanel } from './FlareQueue';
import { Modal, Notice, Pager, StatusPill, useDebounced } from './kit';

const ACTIVE = ['Sunburst Queued', 'Sunburst Processing', 'Sunburst Completed', 'Cropping'];
const SORTS = [['created', 'Newest'], ['code', 'Job ID'], ['niche', 'Niche'], ['state', 'Status'], ['cost', 'Cost'], ['duration', 'Processing time']];

function summarize(results, verb) {
  const ok = results.filter((r) => r.ok);
  const bad = results.filter((r) => !r.ok);
  const parts = [];
  if (ok.length) parts.push(`${ok.length} job(s) ${verb}`);
  bad.forEach((r) => parts.push(`${r.code || `#${r.id}`}: ${r.error}`));
  return { kind: bad.length ? (ok.length ? 'warn' : 'error') : 'ok', text: parts.join('. ') };
}

function Cost({ row }) {
  if (row.actual_cost_usd != null) {
    return <span>{usd(row.actual_cost_usd, 4)}{row.priced === false && <span className="ais-pill ais-tone-warn" title="A price was missing">price not set</span>}</span>;
  }
  if (row.estimated_cost_usd != null) return <span className="ais-muted" title="Estimate">~{usd(row.estimated_cost_usd)}</span>;
  return <span className="ais-muted">—</span>;
}

export default function CollageGeneration({ boot }) {
  const fileUrl = useFileUrl();
  const [filters, setFilters] = useState({ q: '', state: '', model: '', quality: '', density: '', sort: 'created', dir: 'desc', deleted: false, hideTest: true });
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(25);
  const [data, setData] = useState({ items: [], total: 0, facets: { state: [], model: [], quality: [], density: [] }, counts: {} });
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(() => new Set());
  const [activeId, setActiveId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [flareId, setFlareId] = useState(null);
  const [flareKey, setFlareKey] = useState(0);
  const q = useDebounced(filters.q);
  const timer = useRef(null);

  const query = useMemo(() => {
    const p = new URLSearchParams({ action: 'sunburst_list', page, per_page: perPage, sort: filters.sort, dir: filters.dir, deleted: filters.deleted ? '1' : '0', q });
    ['state', 'model', 'quality', 'density'].forEach((k) => filters[k] && p.set(k, filters[k]));
    if (filters.hideTest) p.set('test', 'hide');
    return p.toString();
  }, [filters, q, page, perPage]);

  const load = useCallback(async (quiet) => {
    if (!quiet) setLoading(true);
    try {
      const d = await collageApi(query);
      setData(d);
      return d;
    } catch (e) {
      setNotice({ kind: 'error', text: e.message });
      return null;
    } finally {
      setLoading(false);
    }
  }, [query]);

  const openJob = useCallback(async (id) => {
    setActiveId(id);
    setFlareId(null);
    try { setDetail(await collageApi(`action=sunburst_get&id=${id}`)); } catch (e) { setNotice({ kind: 'error', text: e.message }); }
  }, []);

  // Refresh every 20 s while anything is queued or at OpenAI.
  useEffect(() => {
    let stop = false;
    const tick = async (first) => {
      const d = await load(!first);
      if (stop || !d) return;
      if (ACTIVE.some((s) => d.counts?.[s] > 0)) timer.current = setTimeout(() => tick(false), 20000);
    };
    tick(true);
    return () => { stop = true; clearTimeout(timer.current); };
  }, [load]);
  useEffect(() => { setPage(1); }, [q, filters.state, filters.model, filters.quality, filters.density, filters.deleted, filters.hideTest]);
  useEffect(() => {
    if (activeId && data.items.some((r) => r.id === activeId)) openJob(activeId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const toggle = (id) => setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const allOnPage = data.items.length > 0 && data.items.every((r) => selected.has(r.id));
  const toggleAll = () => setSelected((s) => { const n = new Set(s); data.items.forEach((r) => (allOnPage ? n.delete(r.id) : n.add(r.id))); return n; });
  const set = (k, v) => setFilters((f) => ({ ...f, [k]: v }));
  const can = boot?.can || {};
  const ids = [...selected];

  const act = async (action, list, verb, extra = {}) => {
    if (!list.length || busy) return;
    setBusy(true);
    try {
      const res = await collageApi(`action=${action}`, { ids: list, ...extra });
      setNotice(summarize(res.results, verb));
      setSelected(new Set());
      await load(true);
    } catch (e) {
      setNotice({ kind: 'error', text: e.message });
    } finally {
      setBusy(false);
    }
  };
  const sendToFlare = async (list, individual) => {
    const per = individual ? 'one design per request' : `${boot?.settings?.flare?.group_size || 8} designs per Flare collage`;
    if (!window.confirm(`Send the accepted crops of ${list.length} collage(s) to Flare (${per})? Generation is paid and starts automatically.`)) return;
    setBusy(true);
    try {
      const res = await collageApi('action=flare_send', { ids: list, individual });
      const bad = res.results.filter((r) => !r.ok);
      const ok = res.results.filter((r) => r.ok);
      const held = ok.reduce((n, r) => n + (r.in_review || 0), 0);
      setNotice({
        kind: bad.length ? (ok.length ? 'warn' : 'error') : 'ok',
        text: [ok.length ? `${ok.reduce((n, r) => n + r.ready, 0)} crop(s) from ${ok.length} collage(s) will be queued for Flare within a few seconds` : '',
          held ? `${held} crop(s) still in review were left out` : '', ...bad.map((r) => `${r.code || r.id}: ${r.error}`)].filter(Boolean).join('. '),
      });
      setSelected(new Set());
      setTimeout(() => setFlareKey((k) => k + 1), 8000);
    } catch (e) { setNotice({ kind: 'error', text: e.message }); } finally { setBusy(false); }
  };

  // Failed before an image existed: generate again (paid). Collages that were generated are
  // refused by the server unless regenerate is set, so a cropping problem never costs a new image.
  const retry = (list) => {
    if (window.confirm(`Generate ${list.length} collage(s) again? Each one is a new paid request. Collages that were already generated are skipped; use Re-crop for those.`)) {
      act('sunburst_retry', list, 'queued again');
    }
  };
  const regenerate = (id) => {
    if (window.confirm('Pay for a NEW image for this collage? The current image and its crops are kept. If only the cropping failed, use Re-crop instead (free).')) {
      act('sunburst_retry', [id], 'queued for a new image', { regenerate: true });
    }
  };
  const recrop = (id) => act('crop_rerun', [id], 'queued for re-cropping (no charge)');

  const eff = boot?.effective?.sunburst;
  const counts = data.counts || {};

  return (
    <div className="ais-split">
      <div className="ais-main">
        <Notice notice={notice} onClose={() => setNotice(null)} />
        <div className="ais-row-between">
          <h2 className="ais-section">Sunburst Concept Queue</h2>
          <span className="ais-muted">
            Model {eff?.model || '—'}{eff?.fallback_used ? ` (fallback for ${eff.requested})` : ''} · Batch ·{' '}
            {['Sunburst Queued', 'Sunburst Processing', 'Sunburst Completed', 'Failed', 'Manual Review Required']
              .map((s) => `${s.replace('Sunburst ', '')}: ${counts[s] || 0}`).join(' · ')}
          </span>
        </div>

        <div className="ais-bar">
          <input className="ais-search" placeholder="Search job, plan, niche…" value={filters.q} onChange={(e) => set('q', e.target.value)} />
          <select value={filters.state} onChange={(e) => set('state', e.target.value)}>
            <option value="">All statuses</option>{data.facets.state.map((s) => <option key={s}>{s}</option>)}
          </select>
          <select value={filters.model} onChange={(e) => set('model', e.target.value)}>
            <option value="">All models</option>{data.facets.model.map((s) => <option key={s}>{s}</option>)}
          </select>
          <select value={filters.quality} onChange={(e) => set('quality', e.target.value)}>
            <option value="">All qualities</option>{data.facets.quality.map((s) => <option key={s}>{s}</option>)}
          </select>
          <select value={filters.density} onChange={(e) => set('density', e.target.value)}>
            <option value="">All densities</option>{data.facets.density.map((s) => <option key={s} value={s}>{s} per collage</option>)}
          </select>
          <select value={filters.sort} onChange={(e) => set('sort', e.target.value)}>{SORTS.map(([v, l]) => <option key={v} value={v}>Sort: {l}</option>)}</select>
          <button className="ais-btn" onClick={() => set('dir', filters.dir === 'asc' ? 'desc' : 'asc')}>{filters.dir === 'asc' ? '↑' : '↓'}</button>
          <label className="ais-check"><input type="checkbox" checked={filters.deleted} onChange={(e) => set('deleted', e.target.checked)} /> Deleted</label>
          <label className="ais-check"><input type="checkbox" checked={filters.hideTest} onChange={(e) => set('hideTest', e.target.checked)} /> Hide test</label>
          <button className="ais-btn" onClick={() => load()}>Refresh</button>
        </div>

        <div className="ais-bar ais-bulk">
          <strong>{selected.size} selected</strong>
          {!filters.deleted ? (
            <>
              <button className="ais-btn ais-primary" disabled={!can.write || !selected.size || busy} onClick={() => retry(ids)}
                title="Generates again only collages that never produced an image">Retry failed</button>
              <button className="ais-btn" disabled={!can.write || !selected.size || busy} onClick={() => act('crop_rerun', ids, 'queued for re-cropping (no charge)')}
                title="Crop stored collages again. No API cost.">Re-crop</button>
              <button className="ais-btn" disabled={!can.write || !selected.size || busy || !boot?.effective?.flare?.model}
                title="Send the accepted crops of the selected collages to Flare. Crops still in review are left out."
                onClick={() => sendToFlare(ids, false)}>Send to Flare</button>
              <button className="ais-btn" disabled={!can.write || !selected.size || busy || !boot?.effective?.flare?.model}
                title="One design per Flare request, for designs that need more accuracy"
                onClick={() => sendToFlare(ids, true)}>Send individually</button>
              <button className="ais-btn ais-danger" disabled={!can.write || !selected.size || busy} onClick={() => act('sunburst_delete', ids, 'deleted')}>Delete</button>
            </>
          ) : (
            <button className="ais-btn" disabled={!can.write || !selected.size || busy} onClick={() => act('sunburst_restore', ids, 'restored')}>Restore</button>
          )}
          <span className="ais-muted">New collages are queued by approving plans in Weekly Niche Plan.</span>
        </div>

        <div className="ais-tablewrap">
          <table className="ais-table ais-rows">
            <thead>
              <tr>
                <th><input type="checkbox" checked={allOnPage} onChange={toggleAll} /></th>
                <th>S.No.</th><th>Thumbnail</th><th>Job ID</th><th>Category</th><th>Niche</th><th>Sub-niche</th><th>Trend</th>
                <th>Model</th><th>Quality</th><th>Density</th><th>Status</th><th>Cost</th><th>Time</th><th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading && !data.items.length && <tr><td colSpan={15} className="ais-muted">Loading…</td></tr>}
              {!loading && !data.items.length && <tr><td colSpan={15} className="ais-muted">No collages yet. Approve a plan in Weekly Niche Plan to queue them.</td></tr>}
              {data.items.map((r, i) => (
                <tr key={r.id} className={r.id === activeId ? 'ais-active' : ''} onClick={() => openJob(r.id)}>
                  <td onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} /></td>
                  <td>{(page - 1) * perPage + i + 1}</td>
                  <td>{r.thumb_id ? <img className="ais-thumb" src={fileUrl(r.thumb_id)} alt="" loading="lazy" /> : <div className="ais-thumb ais-thumb-empty">{r.density}</div>}</td>
                  <td><strong>{r.code}</strong>{r.is_test && <span className="ais-pill ais-tone-test">TEST</span>}{r.is_regeneration && <span className="ais-pill" title="Regeneration">re</span>}<div className="ais-muted">{r.plan_code} · #{r.board_no}</div></td>
                  <td>{r.category}</td>
                  <td>{r.niche}</td>
                  <td>{r.sub_niche}</td>
                  <td>{r.trend_type}</td>
                  <td className="ais-nowrap">{r.model}</td>
                  <td>{r.quality}</td>
                  <td>{r.density} ({r.grid_cols}×{r.grid_rows})</td>
                  <td>
                    <StatusPill status={r.state} />
                    {r.state === 'Sunburst Processing' && r.batch_status && <div className="ais-muted">OpenAI: {r.batch_status}</div>}
                    {['Failed', 'Manual Review Required'].includes(r.state) && r.last_error && <div className="ais-error ais-reason">{r.last_error}</div>}
                  </td>
                  <td><Cost row={r} /></td>
                  <td>{seconds(r.duration_ms)}</td>
                  <td onClick={(e) => e.stopPropagation()} className="ais-nowrap">
                    {['Failed', 'Manual Review Required'].includes(r.state) && can.write && (r.collage_id ? (
                      <>
                        <button className="ais-btn ais-primary" disabled={busy} onClick={() => recrop(r.id)} title="Crop the stored collage again. No API cost.">Re-crop</button>
                        <button className="ais-btn" disabled={busy} onClick={() => regenerate(r.id)} title="Generate a new image. Paid.">Regenerate</button>
                      </>
                    ) : <button className="ais-btn" disabled={busy} onClick={() => retry([r.id])} title="Generate again. Paid.">Retry</button>)}
                    {r.collage_id && <a className="ais-btn" href={fileUrl(r.collage_id, true)}>Download</a>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Pager page={page} perPage={perPage} total={data.total} onPage={setPage} onPerPage={(n) => { setPerPage(n); setPage(1); }} />

        <FlareQueue boot={boot} reloadKey={flareKey} activeId={flareId}
          onSelect={(id) => { setFlareId(id); setActiveId(null); setDetail(null); }} />
      </div>

      <aside className="ais-side">
        <h2 className="ais-section">Preview &amp; Details</h2>
        {!activeId && !flareId && <p className="ais-muted">Select a collage to preview it.</p>}
        {flareId && <FlarePanel id={flareId} />}
        {!flareId && detail && <JobPanel detail={detail} fileUrl={fileUrl} can={can} onNotice={setNotice}
          onChanged={() => { load(true); openJob(detail.job.id); }} />}
      </aside>
    </div>
  );
}

const FLAG_TEXT = {
  empty: 'Empty cell', off_center: 'Off centre',
  clipped_left: 'Cut off at left', clipped_right: 'Cut off at right', clipped_top: 'Cut off at top', clipped_bottom: 'Cut off at bottom',
  overlap_left: 'Runs into left cell', overlap_right: 'Runs into right cell', overlap_top: 'Runs into cell above', overlap_bottom: 'Runs into cell below',
};
const flagText = (f) => FLAG_TEXT[f] || f;

function CropReview({ job, fileUrl, can, onChanged, onNotice }) {
  const [items, setItems] = useState(null);
  const [view, setView] = useState(null);
  const [busy, setBusy] = useState(false);
  const [opts, setOpts] = useState({ padding_pct: '', bg_tolerance: '' });

  const load = useCallback(async () => {
    try { setItems((await collageApi(`action=crops&job=${job.id}`)).items); } catch (e) { onNotice({ kind: 'error', text: e.message }); }
  }, [job.id, onNotice]);
  useEffect(() => { load(); }, [load, job.state]);

  const review = async (ids, decision) => {
    const note = decision === 'exclude' ? window.prompt('Why exclude? (optional)') : '';
    if (note === null) return;
    setBusy(true);
    try {
      const res = await collageApi('action=artwork_review', { ids, decision, note });
      const bad = res.results.filter((r) => !r.ok);
      onNotice(bad.length ? { kind: 'error', text: bad.map((r) => `${r.code || r.id}: ${r.error}`).join('. ') } : { kind: 'ok', text: `${ids.length} artwork(s) ${decision}ed` });
      await load();
    } catch (e) { onNotice({ kind: 'error', text: e.message }); } finally { setBusy(false); }
  };
  const recrop = async () => {
    const options = {};
    if (opts.padding_pct !== '') options.padding_pct = Number(opts.padding_pct) / 100;
    if (opts.bg_tolerance !== '') options.bg_tolerance = Number(opts.bg_tolerance);
    setBusy(true);
    try {
      const res = await collageApi('action=crop_rerun', { ids: [job.id], options });
      const r = res.results[0];
      onNotice(r.ok ? { kind: 'ok', text: 'Re-crop queued. Earlier crops are kept as older versions.' } : { kind: 'error', text: r.error });
      onChanged();
    } catch (e) { onNotice({ kind: 'error', text: e.message }); } finally { setBusy(false); }
  };

  if (!items) return <p className="ais-muted">Loading crops…</p>;
  const cropped = items.filter((a) => a.crop_id);
  if (!cropped.length && !['Cropped', 'Manual Review Required'].includes(job.state)) {
    return <p className="ais-muted">Crops appear here after the collage is generated.</p>;
  }
  const flagged = items.filter((a) => a.stage === 'Manual Review Required');
  const canRecrop = can.write && ['Cropped', 'Manual Review Required'].includes(job.state);

  return (
    <div>
      <p className="ais-muted">
        {cropped.length} of {items.length} cropped · {items.filter((a) => a.stage === 'Cropped').length} ready ·{' '}
        {flagged.length} need review · {items.filter((a) => a.stage === 'Excluded').length} excluded
      </p>
      <div className="ais-crops">
        {items.map((a) => (
          <div key={a.id} className={`ais-crop ais-crop-${a.stage === 'Cropped' ? 'ok' : a.stage === 'Excluded' ? 'off' : a.stage === 'Manual Review Required' ? 'bad' : 'wait'}`}
            onClick={() => a.crop_id && setView(a)} title={a.name}>
            {a.thumb_id ? <img src={fileUrl(a.thumb_id)} alt={a.code} loading="lazy" /> : <div className="ais-thumb-empty ais-crop-empty">{a.cell_index}</div>}
            <div className="ais-crop-cap"><strong>{a.cell_index}. {a.code}</strong></div>
            {(a.flags || []).length > 0 && <div className="ais-crop-flags">{a.flags.map(flagText).join(', ')}</div>}
          </div>
        ))}
      </div>
      {can.write && flagged.length > 0 && (
        <div className="ais-actions">
          <button className="ais-btn" disabled={busy} onClick={() => review(flagged.filter((a) => a.crop_id).map((a) => a.id), 'accept')}>Accept all flagged with a crop</button>
        </div>
      )}
      {canRecrop && (
        <div className="ais-form ais-form-row">
          <label>Padding %<input type="number" min={0} max={25} step={1} placeholder="4" value={opts.padding_pct} onChange={(e) => setOpts({ ...opts, padding_pct: e.target.value })} /></label>
          <label>Background tolerance<input type="number" min={4} max={120} placeholder="24" value={opts.bg_tolerance} onChange={(e) => setOpts({ ...opts, bg_tolerance: e.target.value })} /></label>
          <button className="ais-btn" disabled={busy} onClick={recrop}>Re-crop</button>
        </div>
      )}

      {view && (
        <Modal title={`${view.code} · cell ${view.cell_index}`} onClose={() => setView(null)} wide>
          <ImageViewer src={fileUrl(view.crop_id)} alt={view.code} height={460} />
          <dl className="ais-dl">
            <dt>Artwork</dt><dd>{view.name}</dd>
            <dt>Status</dt><dd><StatusPill status={view.stage} /></dd>
            <dt>Checks</dt><dd>{(view.flags || []).length ? view.flags.map(flagText).join(', ') : 'No problems found'}</dd>
            <dt>Crop</dt><dd>v{view.crop_version} of {view.versions} · {view.width}×{view.height}px · {(view.bytes / 1024).toFixed(0)} KB · from {view.meta?.source_size?.join('×')} collage</dd>
            <dt>Position</dt><dd>row {view.meta?.row}, column {view.meta?.col} · box {view.meta?.crop_box?.join(', ')}</dd>
            {view.brief?.text_on_artwork && <><dt>Expected text</dt><dd>“{view.brief.text_on_artwork}”</dd></>}
            {view.brief?.crop_review && <><dt>Decision</dt><dd>{view.brief.crop_review.decision} by {view.brief.crop_review.by}{view.brief.crop_review.note ? `: ${view.brief.crop_review.note}` : ''}</dd></>}
          </dl>
          {can.write && (
            <div className="ais-actions">
              {view.stage !== 'Cropped' && <button className="ais-btn ais-primary" disabled={busy} onClick={() => { review([view.id], 'accept'); setView(null); }}>Accept</button>}
              {view.stage !== 'Excluded' && <button className="ais-btn ais-danger" disabled={busy} onClick={() => { review([view.id], 'exclude'); setView(null); }}>Exclude</button>}
              {view.stage !== 'Manual Review Required' && <button className="ais-btn" disabled={busy} onClick={() => { review([view.id], 'reopen'); setView(null); }}>Back to review</button>}
              <a className="ais-btn" href={fileUrl(view.crop_id, true)}>Download</a>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}

function JobPanel({ detail, fileUrl, can, onChanged, onNotice }) {
  const { job, files, events, usage, artworks } = detail;
  const collage = files.find((f) => f.role === 'sunburst_collage');
  const lastError = [...events].reverse().find((e) => e.level === 'error');
  return (
    <div className="ais-panel">
      <ImageViewer src={collage ? fileUrl(collage.id) : null} alt={job.code} height={340} />
      {collage && <p className="ais-muted">Original collage v{collage.version}: {collage.width}×{collage.height}px, {(collage.bytes / 1048576).toFixed(2)} MB. Never modified.</p>}

      <h3>Cropped artworks</h3>
      <CropReview job={job} fileUrl={fileUrl} can={can} onChanged={onChanged} onNotice={onNotice} />

      <h3>Niche information</h3>
      <dl className="ais-dl">
        <dt>Category</dt><dd>{job.category}</dd>
        <dt>Niche</dt><dd>{job.niche}</dd>
        <dt>Sub-niche</dt><dd>{job.sub_niche}</dd>
        <dt>Nano-niche</dt><dd>{job.nano_niche}</dd>
        <dt>Trend type</dt><dd>{job.trend_type}</dd>
        <dt>Collage type</dt><dd>{job.collage_type}</dd>
      </dl>

      <h3>Job</h3>
      <dl className="ais-dl">
        <dt>Job ID</dt><dd>{job.code}{job.parent_job_id ? ' (regeneration)' : ''}</dd>
        <dt>Plan</dt><dd>{job.plan_code}, collage {job.board_no}</dd>
        <dt>Status</dt><dd><StatusPill status={job.state} /></dd>
        {lastError && ['Failed', 'Manual Review Required'].includes(job.state) && <><dt>Reason</dt><dd className="ais-error">{lastError.message}</dd></>}
        <dt>Model</dt><dd>{job.model}{job.requested_model && job.requested_model !== job.model ? ` (configured: ${job.requested_model})` : ''}</dd>
        <dt>Quality / size</dt><dd>{job.quality} · {job.size}</dd>
        <dt>Grid</dt><dd>{job.density} artworks, {job.grid_cols}×{job.grid_rows}</dd>
        <dt>Batch</dt><dd>{job.batch_code || '—'}{job.openai_batch_id ? ` · ${job.openai_batch_id}` : ''}{job.batch_status ? ` · ${job.batch_status}` : ''}</dd>
        <dt>Request ID</dt><dd className="ais-break">{job.openai_request_id || '—'}</dd>
        <dt>Attempts</dt><dd>{job.attempts}</dd>
        <dt>Submitted</dt><dd>{when(job.submitted_at)}</dd>
        <dt>Completed</dt><dd>{when(job.completed_at)}</dd>
        <dt>Time</dt><dd>{seconds(job.duration_ms)}</dd>
        <dt>Estimated</dt><dd>{usd(job.estimated_cost_usd) || 'n/a'}</dd>
        <dt>Actual</dt><dd>{usd(job.actual_cost_usd, 4) || '—'}</dd>
      </dl>

      {usage.length > 0 && (
        <>
          <h3>Usage</h3>
          <table className="ais-table">
            <thead><tr><th>Text in</th><th>Image in</th><th>Image out</th><th>Cost</th></tr></thead>
            <tbody>{usage.map((u, i) => (
              <tr key={i}><td>{u.text_in_tokens}</td><td>{u.image_in_tokens}</td><td>{u.image_out_tokens}</td>
                <td>{usd(u.cost_usd, 4)}{!u.priced && <span className="ais-pill ais-tone-warn">price not set</span>}</td></tr>
            ))}</tbody>
          </table>
        </>
      )}

      <h3>Planned artworks ({artworks.length})</h3>
      <ol className="ais-artworks">{artworks.map((a) => <li key={a.id}><strong>{a.code}</strong> {a.name}</li>)}</ol>

      <h3>Prompt</h3>
      <pre className="ais-prompt">{job.request_payload?.prompt}</pre>

      <h3>Log</h3>
      <ul className="ais-log">{events.map((e, i) => <li key={i} className={`ais-log-${e.level}`}><span className="ais-muted">{when(e.at)}</span> {e.message}</li>)}</ul>
    </div>
  );
}
