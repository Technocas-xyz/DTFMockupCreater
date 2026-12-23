import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { collageApi, usd, when } from './api';
import { Notice, Pager, StatusPill, useDebounced } from './kit';

const TREND_TYPES = ['emerging', 'established', 'seasonal', 'evergreen'];
const QUALITIES = ['low', 'medium', 'high', 'auto'];
const SORTS = [
  ['created', 'Newest'], ['niche', 'Niche'], ['status', 'Status'], ['trend_type', 'Trend type'],
  ['artworks', 'Artwork count'], ['density', 'Collage density'],
];

export function EstimateCell({ estimate }) {
  if (estimate?.usd != null) return <span>{usd(estimate.usd)}</span>;
  const why = (estimate?.missing || []).join('; ') || 'No estimate available';
  return <span className="ais-muted" title={`Not available: ${why}`}>n/a</span>;
}

function summarize(results, verb) {
  const ok = results.filter((r) => r.ok);
  const bad = results.filter((r) => !r.ok);
  const parts = [];
  if (ok.length) parts.push(`${ok.length} plan(s) ${verb}`);
  bad.forEach((r) => parts.push(`${r.code || `#${r.id}`}: ${r.error}`));
  return { kind: bad.length ? (ok.length ? 'warn' : 'error') : 'ok', text: parts.join('. ') };
}

export default function NichePlan({ boot, onOpenSettings }) {
  const [filters, setFilters] = useState({ q: '', status: '', trend_type: '', category: '', sort: 'created', dir: 'desc', deleted: false, hideTest: true });
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(25);
  const [data, setData] = useState({ items: [], total: 0, facets: { status: [], trend_type: [], category: [] } });
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(() => new Set());
  const [activeId, setActiveId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [draft, setDraft] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const q = useDebounced(filters.q);

  const query = useMemo(() => {
    const p = new URLSearchParams({
      action: 'plans_list', page, per_page: perPage, sort: filters.sort, dir: filters.dir,
      deleted: filters.deleted ? '1' : '0', q,
    });
    ['status', 'trend_type', 'category'].forEach((k) => filters[k] && p.set(k, filters[k]));
    if (filters.hideTest) p.set('test', 'hide');
    return p.toString();
  }, [filters, q, page, perPage]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await collageApi(query));
    } catch (e) {
      setNotice({ kind: 'error', text: e.message });
    } finally {
      setLoading(false);
    }
  }, [query]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { setPage(1); }, [q, filters.status, filters.trend_type, filters.category, filters.deleted, filters.hideTest]);

  const openPlan = useCallback(async (id) => {
    setActiveId(id);
    setDetail(null);
    try {
      const d = await collageApi(`action=plan_get&id=${id}`);
      setDetail(d);
      setDraft({
        category: d.plan.category || '', niche: d.plan.niche, sub_niche: d.plan.sub_niche || '', nano_niche: d.plan.nano_niche || '',
        trend_type: d.plan.trend_type || 'emerging', audience: d.plan.audience || '', art_style: d.plan.art_style || '',
        quality: d.plan.quality || 'medium', prompts: Object.fromEntries(d.boards.map((b) => [b.id, b.prompt])),
      });
    } catch (e) {
      setNotice({ kind: 'error', text: e.message });
    }
  }, []);

  const toggle = (id) => setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const allOnPage = data.items.length > 0 && data.items.every((r) => selected.has(r.id));
  const toggleAll = () => setSelected((s) => {
    const n = new Set(s);
    data.items.forEach((r) => (allOnPage ? n.delete(r.id) : n.add(r.id)));
    return n;
  });

  const act = async (action, ids, verb, extra = {}) => {
    if (!ids.length || busy) return;
    setBusy(true);
    try {
      const res = await collageApi(`action=${action}`, { ids, ...extra });
      setNotice(summarize(res.results, verb));
      setSelected(new Set());
      await load();
      if (activeId && ids.includes(activeId)) await openPlan(activeId);
    } catch (e) {
      setNotice({ kind: 'error', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const approve = (ids) => {
    const label = ids.length === 1 ? 'this plan' : `${ids.length} plans`;
    if (window.confirm(`Approve ${label} and send to the Sunburst queue? Paid generation starts automatically.`)) {
      act('plan_approve', ids, 'sent to Sunburst');
    }
  };
  const reject = (ids) => {
    const reason = window.prompt('Reason for rejecting (optional):');
    if (reason !== null) act('plan_reject', ids, 'rejected', { reason });
  };

  const saveDraft = async () => {
    if (!detail || !draft) return;
    setBusy(true);
    try {
      const { prompts, ...fields } = draft;
      await collageApi('action=plan_update', {
        id: detail.plan.id, ...fields,
        boards: detail.boards.filter((b) => prompts[b.id] !== b.prompt).map((b) => ({ id: b.id, prompt: prompts[b.id] })),
      });
      setNotice({ kind: 'ok', text: 'Plan saved' });
      await Promise.all([load(), openPlan(detail.plan.id)]);
    } catch (e) {
      setNotice({ kind: 'error', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const dirty = detail && draft && (
    ['category', 'niche', 'sub_niche', 'nano_niche', 'trend_type', 'audience', 'art_style', 'quality']
      .some((k) => (draft[k] ?? '') !== (detail.plan[k] ?? '')) ||
    detail.boards.some((b) => draft.prompts[b.id] !== b.prompt)
  );

  const set = (k, v) => setFilters((f) => ({ ...f, [k]: v }));
  const eff = boot?.effective?.sunburst;
  const can = boot?.can || {};
  const selectedIds = [...selected];

  return (
    <div className="ais-split">
      <div className="ais-main">
        <Notice notice={notice} onClose={() => setNotice(null)} />

        <div className="ais-bar">
          <input className="ais-search" placeholder="Search plan, niche, category…" value={filters.q} onChange={(e) => set('q', e.target.value)} />
          <select value={filters.status} onChange={(e) => set('status', e.target.value)}>
            <option value="">All statuses</option>
            {data.facets.status.map((s) => <option key={s}>{s}</option>)}
          </select>
          <select value={filters.trend_type} onChange={(e) => set('trend_type', e.target.value)}>
            <option value="">All trend types</option>
            {data.facets.trend_type.map((s) => <option key={s}>{s}</option>)}
          </select>
          <select value={filters.category} onChange={(e) => set('category', e.target.value)}>
            <option value="">All categories</option>
            {data.facets.category.map((s) => <option key={s}>{s}</option>)}
          </select>
          <select value={filters.sort} onChange={(e) => set('sort', e.target.value)}>
            {SORTS.map(([v, l]) => <option key={v} value={v}>Sort: {l}</option>)}
          </select>
          <button className="ais-btn" onClick={() => set('dir', filters.dir === 'asc' ? 'desc' : 'asc')} title="Sort direction">{filters.dir === 'asc' ? '↑' : '↓'}</button>
          <label className="ais-check"><input type="checkbox" checked={filters.deleted} onChange={(e) => set('deleted', e.target.checked)} /> Deleted</label>
          <label className="ais-check"><input type="checkbox" checked={filters.hideTest} onChange={(e) => set('hideTest', e.target.checked)} /> Hide test</label>
          {can.admin && <button className="ais-btn" onClick={onOpenSettings}>Settings</button>}
        </div>

        <div className="ais-bar ais-bulk">
          <strong>{selected.size} selected</strong>
          {!filters.deleted ? (
            <>
              <button className="ais-btn ais-primary" disabled={!can.write || !selected.size || busy || !eff?.model} onClick={() => approve(selectedIds)}
                title={eff?.model ? '' : eff?.error}>Approve and send to Sunburst</button>
              <button className="ais-btn" disabled={!can.write || !selected.size || busy} onClick={() => reject(selectedIds)}>Reject</button>
              <button className="ais-btn ais-danger" disabled={!can.write || !selected.size || busy} onClick={() => act('plan_delete', selectedIds, 'deleted')}>Delete</button>
            </>
          ) : (
            <button className="ais-btn" disabled={!can.write || !selected.size || busy} onClick={() => act('plan_restore', selectedIds, 'restored')}>Restore</button>
          )}
          {eff?.model && (
            <span className="ais-muted">Sunburst model: {eff.model}{eff.fallback_used ? ` (fallback for ${eff.requested}, which has no Batch support)` : ''}</span>
          )}
          {eff && !eff.model && <span className="ais-error">{eff.error}</span>}
        </div>

        <div className="ais-tablewrap">
          <table className="ais-table ais-rows">
            <thead>
              <tr>
                <th><input type="checkbox" checked={allOnPage} onChange={toggleAll} /></th>
                <th>Plan ID</th><th>Category</th><th>Niche</th><th>Sub-niche</th><th>Trend</th>
                <th>Evidence</th><th>Audience</th><th>Artworks</th><th>Density</th><th>Quality</th><th>Est. cost</th><th>Status</th>
              </tr>
            </thead>
            <tbody>
              {loading && <tr><td colSpan={13} className="ais-muted">Loading…</td></tr>}
              {!loading && !data.items.length && (
                <tr><td colSpan={13} className="ais-muted">No plans yet. Run Astra from Trend Research to create some.</td></tr>
              )}
              {data.items.map((r) => (
                <tr key={r.id} className={r.id === activeId ? 'ais-active' : ''} onClick={() => openPlan(r.id)}>
                  <td onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} /></td>
                  <td><strong>{r.code}</strong>{r.is_test && <span className="ais-pill ais-tone-test">TEST</span>}</td>
                  <td>{r.category}</td>
                  <td>{r.niche}</td>
                  <td>{r.sub_niche}</td>
                  <td><span className="ais-pill">{r.trend_type}</span></td>
                  <td>{r.evidence_count}{r.meta?.evidence_checked === false && <span className="ais-pill ais-tone-warn" title="The search tool did not return a source list, so links could not be checked">unchecked</span>}</td>
                  <td className="ais-clip" title={r.audience}>{r.audience}</td>
                  <td>{r.artwork_count}</td>
                  <td>{r.density} × {r.board_count}</td>
                  <td>{r.quality}</td>
                  <td><EstimateCell estimate={r.estimate} /></td>
                  <td><StatusPill status={r.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Pager page={page} perPage={perPage} total={data.total} onPage={setPage} onPerPage={(n) => { setPerPage(n); setPage(1); }} />
      </div>

      <aside className="ais-side">
        {!activeId && <p className="ais-muted">Select a plan to review its evidence, prompts and cost.</p>}
        {activeId && !detail && <p className="ais-muted">Loading…</p>}
        {detail && draft && (
          <PlanPanel detail={detail} draft={draft} setDraft={setDraft} dirty={dirty} busy={busy} can={can}
            onSave={saveDraft} onApprove={() => approve([detail.plan.id])} onReject={() => reject([detail.plan.id])} />
        )}
      </aside>
    </div>
  );
}

function PlanPanel({ detail, draft, setDraft, dirty, busy, can, onSave, onApprove, onReject }) {
  const { plan, boards, artworks, editable } = detail;
  const f = (k) => ({ value: draft[k], disabled: !editable || !can.write, onChange: (e) => setDraft((d) => ({ ...d, [k]: e.target.value })) });
  const meta = plan.meta || {};
  return (
    <div className="ais-panel">
      <div className="ais-panel-head">
        <h2>{plan.code}</h2><StatusPill status={plan.status} />
      </div>
      {plan.rejected_reason && <p className="ais-muted">Rejected: {plan.rejected_reason}</p>}

      <h3>Niche</h3>
      <div className="ais-form">
        <label>Category<input {...f('category')} /></label>
        <label>Niche<input {...f('niche')} /></label>
        <label>Sub-niche<input {...f('sub_niche')} /></label>
        <label>Nano-niche<input {...f('nano_niche')} /></label>
        <label>Trend type
          <select {...f('trend_type')}>{TREND_TYPES.map((t) => <option key={t}>{t}</option>)}</select>
        </label>
        <label>Quality
          <select {...f('quality')}>{QUALITIES.map((t) => <option key={t}>{t}</option>)}</select>
        </label>
        <label className="ais-wide">Target audience<textarea rows={2} {...f('audience')} /></label>
        <label className="ais-wide">Artwork style<textarea rows={2} {...f('art_style')} /></label>
      </div>

      <h3>Plan</h3>
      <dl className="ais-dl">
        <dt>Artworks</dt><dd>{plan.artwork_count} in {boards.length} collage(s) of {plan.density}</dd>
        <dt>Why this density</dt><dd>{meta.density_reason || '—'}</dd>
        <dt>Model</dt><dd>{detail.plan.estimate?.model || plan.model || '—'}</dd>
        <dt>Estimated cost</dt><dd><EstimateCell estimate={plan.estimate} />{plan.estimate?.usd == null && plan.estimate?.missing?.length ? <span className="ais-muted"> ({plan.estimate.missing.join('; ')})</span> : null}</dd>
        <dt>Created</dt><dd>{when(plan.created_at)}</dd>
      </dl>

      <h3>Trend evidence ({plan.evidence.length})</h3>
      {meta.evidence_checked === false && <p className="ais-warn">The search tool returned no source list, so these links could not be checked against it. Open them before approving.</p>}
      <ul className="ais-evidence">
        {plan.evidence.map((e, i) => (
          <li key={i}>
            <p>{e.claim}</p>
            <a href={e.source_url} target="_blank" rel="noopener noreferrer">{e.source_title || e.source_url}</a>
            <span className="ais-muted"> {e.observed_on}</span>
            {e.verified ? <span className="ais-pill ais-tone-ok">in search results</span> : <span className="ais-pill ais-tone-warn">not confirmed</span>}
          </li>
        ))}
      </ul>

      <h3>Generation prompts</h3>
      {boards.map((b) => (
        <div key={b.id} className="ais-board">
          <div className="ais-muted">Collage {b.board_no}: {b.density} artworks, {b.grid_cols}×{b.grid_rows} grid, {b.size}</div>
          <textarea rows={10} disabled={!editable || !can.write} value={draft.prompts[b.id]}
            onChange={(e) => setDraft((d) => ({ ...d, prompts: { ...d.prompts, [b.id]: e.target.value } }))} />
        </div>
      ))}

      <h3>Planned artworks ({artworks.length})</h3>
      <ol className="ais-artworks">
        {artworks.map((a) => <li key={a.id}><strong>{a.code}</strong> {a.name}{a.brief?.text_on_artwork ? <em> “{a.brief.text_on_artwork}”</em> : null}</li>)}
      </ol>

      {detail.jobs.length > 0 && (
        <>
          <h3>Jobs</h3>
          <ul className="ais-artworks">{detail.jobs.map((j) => <li key={j.id}>{j.code} · {j.kind} · {j.state}</li>)}</ul>
        </>
      )}

      {editable && can.write && (
        <div className="ais-actions">
          <button className="ais-btn" disabled={!dirty || busy} onClick={onSave}>Save changes</button>
          <button className="ais-btn ais-primary" disabled={dirty || busy} onClick={onApprove} title={dirty ? 'Save your changes first' : ''}>Approve and send to Sunburst</button>
          {plan.status !== 'Rejected' && <button className="ais-btn" disabled={busy} onClick={onReject}>Reject</button>}
        </div>
      )}
      {!editable && <p className="ais-muted">This plan has been sent to Sunburst and is locked. Prompts and artworks are kept as they were approved.</p>}
    </div>
  );
}
