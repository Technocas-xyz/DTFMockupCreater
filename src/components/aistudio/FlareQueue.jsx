import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { collageApi, seconds, usd, useFileUrl, when } from './api';
import ImageViewer from './ImageViewer';
import { Notice, Pager, StatusPill, useDebounced } from './kit';

const ACTIVE = ['Flare Queued', 'Flare Processing'];
const SORTS = [['created', 'Newest'], ['code', 'Board ID'], ['niche', 'Niche'], ['state', 'Status'], ['cost', 'Cost'], ['count', 'Artworks']];

const span = (r) => (r.first_cell ? `${String(r.first_cell).padStart(2, '0')}–${String(r.last_cell).padStart(2, '0')}` : '');

/** Flare Redraw Queue: reconstructed collages built from cropped Sunburst artworks. */
export default function FlareQueue({ boot, reloadKey, onSelect, activeId }) {
  const fileUrl = useFileUrl();
  const [filters, setFilters] = useState({ q: '', state: '', sort: 'created', dir: 'desc', deleted: false, hideTest: true });
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(10);
  const [data, setData] = useState({ items: [], total: 0, facets: { state: [] }, counts: {} });
  const [selected, setSelected] = useState(() => new Set());
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const q = useDebounced(filters.q);
  const timer = useRef(null);

  const query = useMemo(() => {
    const p = new URLSearchParams({ action: 'flare_list', page, per_page: perPage, sort: filters.sort, dir: filters.dir, deleted: filters.deleted ? '1' : '0', q });
    if (filters.state) p.set('state', filters.state);
    if (filters.hideTest) p.set('test', 'hide');
    return p.toString();
  }, [filters, q, page, perPage]);

  const load = useCallback(async () => {
    try { const d = await collageApi(query); setData(d); return d; } catch (e) { setNotice({ kind: 'error', text: e.message }); return null; }
  }, [query]);

  useEffect(() => {
    let stop = false;
    const tick = async () => {
      const d = await load();
      if (!stop && d && ACTIVE.some((s) => d.counts?.[s] > 0)) timer.current = setTimeout(tick, 20000);
    };
    tick();
    return () => { stop = true; clearTimeout(timer.current); };
  }, [load, reloadKey]);
  useEffect(() => { setPage(1); }, [q, filters.state, filters.deleted, filters.hideTest]);

  const set = (k, v) => setFilters((f) => ({ ...f, [k]: v }));
  const toggle = (id) => setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const allOnPage = data.items.length > 0 && data.items.every((r) => selected.has(r.id));
  const toggleAll = () => setSelected((s) => { const n = new Set(s); data.items.forEach((r) => (allOnPage ? n.delete(r.id) : n.add(r.id))); return n; });
  const can = boot?.can || {};
  const ids = [...selected];
  const eff = boot?.effective?.flare;
  const fcfg = boot?.settings?.flare || {};

  const act = async (action, list, verb) => {
    if (!list.length || busy) return;
    if (action === 'flare_retry' && !window.confirm(`Reconstruct ${list.length} collage(s) again? Each retry is a new paid request.`)) return;
    setBusy(true);
    try {
      const res = await collageApi(`action=${action}`, { ids: list });
      const bad = res.results.filter((r) => !r.ok);
      const ok = res.results.length - bad.length;
      setNotice({ kind: bad.length ? (ok ? 'warn' : 'error') : 'ok', text: [ok ? `${ok} job(s) ${verb}` : '', ...bad.map((r) => `${r.code || r.id}: ${r.error}`)].filter(Boolean).join('. ') });
      setSelected(new Set());
      await load();
    } catch (e) { setNotice({ kind: 'error', text: e.message }); } finally { setBusy(false); }
  };

  return (
    <div className="ais-stack">
      <Notice notice={notice} onClose={() => setNotice(null)} />
      <div className="ais-row-between">
        <h2 className="ais-section">Flare Redraw Queue <span className="ais-muted">Uses Sunburst crops as image references</span></h2>
        <span className="ais-muted">
          Model {eff?.model || '—'}{eff?.fallback_used ? ` (fallback for ${eff.requested})` : ''} · {fcfg.quality || 'medium'} · Batch ·{' '}
          {fcfg.individual_mode ? '1 design per request' : `${fcfg.group_size || 8} designs per collage`}
          {fcfg.auto_queue !== false ? ' · auto-send clean collages' : ''}
        </span>
      </div>
      {eff && !eff.model && <p className="ais-error">{eff.error}</p>}

      <div className="ais-bar">
        <input className="ais-search" placeholder="Search Flare board, source, niche…" value={filters.q} onChange={(e) => set('q', e.target.value)} />
        <select value={filters.state} onChange={(e) => set('state', e.target.value)}>
          <option value="">All statuses</option>{data.facets.state.map((s) => <option key={s}>{s}</option>)}
        </select>
        <select value={filters.sort} onChange={(e) => set('sort', e.target.value)}>{SORTS.map(([v, l]) => <option key={v} value={v}>Sort: {l}</option>)}</select>
        <button className="ais-btn" onClick={() => set('dir', filters.dir === 'asc' ? 'desc' : 'asc')}>{filters.dir === 'asc' ? '↑' : '↓'}</button>
        <label className="ais-check"><input type="checkbox" checked={filters.deleted} onChange={(e) => set('deleted', e.target.checked)} /> Deleted</label>
        <label className="ais-check"><input type="checkbox" checked={filters.hideTest} onChange={(e) => set('hideTest', e.target.checked)} /> Hide test</label>
      </div>
      <div className="ais-bar ais-bulk">
        <strong>{selected.size} selected</strong>
        {!filters.deleted ? (
          <>
            <button className="ais-btn ais-primary" disabled={!can.write || !selected.size || busy} onClick={() => act('flare_retry', ids, 'queued again')}>Retry failed</button>
            <button className="ais-btn" disabled title="Available in step 7 (final cropping and processing)">Send to Processing</button>
            <button className="ais-btn ais-danger" disabled={!can.write || !selected.size || busy} onClick={() => act('flare_delete', ids, 'deleted')}
              title="Unfinished artworks go back to Cropped so they can be sent again">Delete</button>
          </>
        ) : (
          <button className="ais-btn" disabled={!can.write || !selected.size || busy} onClick={() => act('flare_restore', ids, 'restored')}>Restore</button>
        )}
      </div>

      <div className="ais-tablewrap">
        <table className="ais-table ais-rows">
          <thead>
            <tr>
              <th><input type="checkbox" checked={allOnPage} onChange={toggleAll} /></th>
              <th>S.No.</th><th>Thumbnail</th><th>Flare Board ID</th><th>Source Collage</th><th>Source thumbnail</th><th>Category</th>
              <th>Niche</th><th>Sub-niche</th><th>Nano-niche</th><th>Collage type</th><th>Source designs</th><th>Model / quality</th>
              <th>Status</th><th>Cost</th><th>Time</th>
            </tr>
          </thead>
          <tbody>
            {!data.items.length && <tr><td colSpan={16} className="ais-muted">No Flare jobs yet. Cleanly cropped collages are sent automatically; others with “Send to Flare” above.</td></tr>}
            {data.items.map((r, i) => (
              <tr key={r.id} className={r.id === activeId ? 'ais-active' : ''} onClick={() => onSelect(r.id)}>
                <td onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} /></td>
                <td>{(page - 1) * perPage + i + 1}</td>
                <td>{r.thumb_id ? <img className="ais-thumb" src={fileUrl(r.thumb_id)} alt="" loading="lazy" /> : <div className="ais-thumb ais-thumb-empty">{r.density}</div>}</td>
                <td><strong>{r.code}</strong>{r.is_test && <span className="ais-pill ais-tone-test">TEST</span>}{r.retry_of && <span className="ais-pill" title="Retry">re</span>}{r.kind === 'flare_single' && <span className="ais-pill">single</span>}</td>
                <td>{r.source_code}<div className="ais-muted">{r.plan_code}</div></td>
                <td>{r.source_thumb_id ? <img className="ais-thumb" src={fileUrl(r.source_thumb_id)} alt="" loading="lazy" /> : null}</td>
                <td>{r.category}</td>
                <td>{r.niche}</td>
                <td>{r.sub_niche}</td>
                <td>{r.nano_niche}</td>
                <td>{r.collage_type}</td>
                <td>{span(r)} <span className="ais-muted">({r.density})</span></td>
                <td className="ais-nowrap">{r.model}<div className="ais-muted">{r.quality} · {r.size}</div></td>
                <td>
                  <StatusPill status={r.state} />
                  {r.state === 'Flare Processing' && r.batch_status && <div className="ais-muted">OpenAI: {r.batch_status}</div>}
                  {['Failed', 'Manual Review Required'].includes(r.state) && r.last_error && <div className="ais-error ais-reason">{r.last_error}</div>}
                </td>
                <td>{r.actual_cost_usd != null ? usd(r.actual_cost_usd, 4) : r.estimated_cost_usd != null ? <span className="ais-muted">~{usd(r.estimated_cost_usd)}</span> : '—'}
                  {r.priced === false && <span className="ais-pill ais-tone-warn">price not set</span>}</td>
                <td>{seconds(r.duration_ms)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager page={page} perPage={perPage} total={data.total} onPage={setPage} onPerPage={(n) => { setPerPage(n); setPage(1); }} />
    </div>
  );
}

/** Right-hand details for one Flare job: reconstructed collage, source order, log. */
export function FlarePanel({ id }) {
  const fileUrl = useFileUrl();
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    setD(null);
    collageApi(`action=flare_get&id=${id}`).then(setD).catch((e) => setErr(e.message));
  }, [id]);
  if (err) return <p className="ais-error">{err}</p>;
  if (!d) return <p className="ais-muted">Loading…</p>;
  const { job, sources, files, events, usage } = d;
  const collage = files.find((f) => f.role === 'flare_collage');
  const lastError = [...events].reverse().find((e) => e.level === 'error');
  return (
    <div className="ais-panel">
      <ImageViewer src={collage ? fileUrl(collage.id) : null} alt={job.code} height={300} />
      {collage && <p className="ais-muted">Original Flare collage v{collage.version}: {collage.width}×{collage.height}px. Never modified.</p>}

      <h3>Reference designs, in the order sent</h3>
      <div className="ais-crops">
        {sources.map((s) => (
          <div key={s.group_position} className="ais-crop ais-crop-ok" title={s.name}>
            {s.thumb_id ? <img src={fileUrl(s.thumb_id)} alt={s.code} loading="lazy" /> : <div className="ais-thumb-empty ais-crop-empty" />}
            <div className="ais-crop-cap"><strong>{s.group_position}.</strong> {s.code}</div>
            <div className="ais-muted">cell {s.cell_index} · {s.stage}</div>
          </div>
        ))}
      </div>

      <h3>Niche information</h3>
      <dl className="ais-dl">
        <dt>Category</dt><dd>{job.category}</dd>
        <dt>Niche</dt><dd>{job.niche}</dd>
        <dt>Sub-niche</dt><dd>{job.sub_niche}</dd>
        <dt>Nano-niche</dt><dd>{job.nano_niche}</dd>
        <dt>Collage type</dt><dd>{job.collage_type}</dd>
      </dl>

      <h3>Job</h3>
      <dl className="ais-dl">
        <dt>Board ID</dt><dd>{job.code}{job.request_payload?.retry_of ? ' (retry)' : ''}</dd>
        <dt>Source</dt><dd>{job.source_code} · {job.plan_code}</dd>
        <dt>Reference designs</dt><dd>{sources.length} ({sources.map((s) => s.cell_index).join(', ')})</dd>
        <dt>Status</dt><dd><StatusPill status={job.state} /></dd>
        {lastError && ['Failed', 'Manual Review Required'].includes(job.state) && <><dt>Reason</dt><dd className="ais-error">{lastError.message}</dd></>}
        <dt>Model</dt><dd>{job.model}{job.requested_model && job.requested_model !== job.model ? ` (configured: ${job.requested_model})` : ''}</dd>
        <dt>Quality / size</dt><dd>{job.quality} · {job.size} · {job.request_payload?.cols}×{job.request_payload?.rows}</dd>
        <dt>Mode</dt><dd>Batch · image-to-image (edits){job.kind === 'flare_single' ? ' · one design' : ''}</dd>
        <dt>Batch</dt><dd>{job.batch_code || '—'}{job.openai_batch_id ? ` · ${job.openai_batch_id}` : ''}{job.batch_status ? ` · ${job.batch_status}` : ''}</dd>
        <dt>Request ID</dt><dd className="ais-break">{job.openai_request_id || '—'}</dd>
        <dt>Completed</dt><dd>{when(job.completed_at)}</dd>
        <dt>Estimated</dt><dd>{usd(job.estimated_cost_usd) || 'n/a'}</dd>
        <dt>Actual</dt><dd>{usd(job.actual_cost_usd, 4) || '—'}</dd>
      </dl>
      {usage.length > 0 && (
        <table className="ais-table">
          <thead><tr><th>Text in</th><th>Image in</th><th>Image out</th><th>Cost</th></tr></thead>
          <tbody>{usage.map((u, i) => <tr key={i}><td>{u.text_in_tokens}</td><td>{u.image_in_tokens}</td><td>{u.image_out_tokens}</td><td>{usd(u.cost_usd, 4)}{!u.priced && <span className="ais-pill ais-tone-warn">price not set</span>}</td></tr>)}</tbody>
        </table>
      )}
      <h3>Prompt</h3>
      <pre className="ais-prompt">{job.request_payload?.prompt}</pre>
      <h3>Log</h3>
      <ul className="ais-log">{events.map((e, i) => <li key={i} className={`ais-log-${e.level}`}><span className="ais-muted">{when(e.at)}</span> {e.message}</li>)}</ul>
    </div>
  );
}
