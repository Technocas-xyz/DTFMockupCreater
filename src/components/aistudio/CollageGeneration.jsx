import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { collageApi, seconds, usd, useFileUrl, when } from './api';
import ImageViewer from './ImageViewer';
import { Notice, Pager, StatusPill, useDebounced } from './kit';

const ACTIVE = ['Sunburst Queued', 'Sunburst Processing'];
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
  const retry = (list) => {
    if (window.confirm(`Generate ${list.length} collage(s) again? Each retry is a new paid request.`)) act('sunburst_retry', list, 'queued again');
  };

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
              <button className="ais-btn ais-primary" disabled={!can.write || !selected.size || busy} onClick={() => retry(ids)}>Retry failed</button>
              <button className="ais-btn" disabled title="Available when Flare (step 6) is built">Send to Flare</button>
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
                    {['Failed', 'Manual Review Required'].includes(r.state) && can.write && <button className="ais-btn" onClick={() => retry([r.id])}>Retry</button>}
                    {r.collage_id && <a className="ais-btn" href={fileUrl(r.collage_id, true)}>Download</a>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Pager page={page} perPage={perPage} total={data.total} onPage={setPage} onPerPage={(n) => { setPerPage(n); setPage(1); }} />

        <div className="ais-card ais-dim">
          <h2 className="ais-section">Flare Redraw Queue</h2>
          <p className="ais-muted">Built in step 6. Completed Sunburst collages are cropped (step 5) and their artworks are sent to Flare from here.</p>
        </div>
      </div>

      <aside className="ais-side">
        <h2 className="ais-section">Preview &amp; Details</h2>
        {!activeId && <p className="ais-muted">Select a collage to preview it.</p>}
        {detail && <JobPanel detail={detail} fileUrl={fileUrl} />}
      </aside>
    </div>
  );
}

function JobPanel({ detail, fileUrl }) {
  const { job, files, events, usage, artworks } = detail;
  const collage = files.find((f) => f.role === 'sunburst_collage');
  const lastError = [...events].reverse().find((e) => e.level === 'error');
  return (
    <div className="ais-panel">
      <ImageViewer src={collage ? fileUrl(collage.id) : null} alt={job.code} height={340} />
      {collage && <p className="ais-muted">Original collage v{collage.version}: {collage.width}×{collage.height}px, {(collage.bytes / 1048576).toFixed(2)} MB. Never modified.</p>}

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
      <ol className="ais-artworks">{artworks.map((a) => <li key={a.id}><strong>{a.code}</strong> {a.name} <span className="ais-muted">{a.stage}</span></li>)}</ol>

      <h3>Prompt</h3>
      <pre className="ais-prompt">{job.request_payload?.prompt}</pre>

      <h3>Log</h3>
      <ul className="ais-log">{events.map((e, i) => <li key={i} className={`ais-log-${e.level}`}><span className="ais-muted">{when(e.at)}</span> {e.message}</li>)}</ul>
    </div>
  );
}
