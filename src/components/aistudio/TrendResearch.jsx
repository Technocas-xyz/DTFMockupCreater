import React, { useCallback, useEffect, useRef, useState } from 'react';
import { collageApi, seconds, usd, when } from './api';
import { Notice, StatusPill } from './kit';

const ACTIVE = ['Astra Queued', 'Astra Processing'];

// The newest error recorded for a run that did not finish, so the reason is
// visible in the table without opening the log.
function failureOf(run) {
  if (!['Failed', 'Manual Review Required'].includes(run.state)) return '';
  const e = [...(run.events || [])].reverse().find((x) => x.level === 'error');
  return e ? e.message : '';
}

function RunLog({ run }) {
  return (
    <ul className="ais-log">
      {run.events.map((e, i) => (
        <li key={i} className={`ais-log-${e.level}`}>
          <span className="ais-muted">{when(e.at)}</span> {e.message}
          {e.detail?.rejected?.length > 0 && (
            <ul>
              {e.detail.rejected.map((r, j) => <li key={j}>Rejected “{r.niche || 'unnamed'}”: {r.reason}</li>)}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}

function PlanEvidence({ planId }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    collageApi(`action=plan_get&id=${planId}`).then(setD).catch((e) => setErr(e.message));
  }, [planId]);
  if (err) return <p className="ais-error">{err}</p>;
  if (!d) return <p className="ais-muted">Loading…</p>;
  return (
    <ul className="ais-evidence">
      {d.plan.evidence.map((e, i) => (
        <li key={i}>
          <p>{e.claim}</p>
          <a href={e.source_url} target="_blank" rel="noopener noreferrer">{e.source_title || e.source_url}</a>
          <span className="ais-muted"> {e.observed_on}</span>
          {e.verified ? <span className="ais-pill ais-tone-ok">in search results</span> : <span className="ais-pill ais-tone-warn">not confirmed</span>}
        </li>
      ))}
    </ul>
  );
}

export default function TrendResearch({ boot, onGoToPlans }) {
  const [form, setForm] = useState({ focus: '', categories: '', plan_count: 3, week_of: '' });
  const [runs, setRuns] = useState([]);
  const [plans, setPlans] = useState([]);
  const [open, setOpen] = useState(null);
  const [expandedPlan, setExpandedPlan] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [pollKey, setPollKey] = useState(0);
  const timer = useRef(null);

  const load = useCallback(async () => {
    try {
      const [r, p] = await Promise.all([
        collageApi('action=astra_runs'),
        collageApi('action=plans_list&per_page=10&sort=created&dir=desc&test=hide'),
      ]);
      setRuns(r.items);
      setPlans(p.items);
      return r.items;
    } catch (e) {
      setNotice({ kind: 'error', text: e.message });
      return [];
    }
  }, []);

  // Poll while a run is in progress, then stop.
  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      const items = await load();
      if (!cancelled && items.some((r) => ACTIVE.includes(r.state))) timer.current = setTimeout(tick, 10000);
    };
    tick();
    return () => { cancelled = true; clearTimeout(timer.current); };
  }, [load, pollKey]);

  const running = runs.some((r) => ACTIVE.includes(r.state));
  const can = boot?.can || {};
  const ready = boot?.openai_configured && boot?.settings?.models?.astra;

  const start = async () => {
    setBusy(true);
    try {
      await collageApi('action=astra_run', {
        focus: form.focus,
        categories: form.categories.split(',').map((s) => s.trim()).filter(Boolean),
        plan_count: Number(form.plan_count),
        week_of: form.week_of || null,
      });
      setNotice({ kind: 'ok', text: 'Research queued. Astra usually needs several minutes.' });
      setPollKey((k) => k + 1); // restarts the polling effect
    } catch (e) {
      setNotice({ kind: 'error', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ais-stack">
      <Notice notice={notice} onClose={() => setNotice(null)} />

      <section className="ais-card">
        <h2>Run Astra research</h2>
        {!boot?.openai_configured && <p className="ais-error">OPENAI_API_KEY is not set on the server.</p>}
        {boot?.openai_configured && !boot?.settings?.models?.astra && <p className="ais-error">Set the Astra model id in Settings.</p>}
        <div className="ais-form ais-form-row">
          <label className="ais-grow">Focus (optional)
            <input value={form.focus} maxLength={500} placeholder="e.g. spring 2027 outdoor and sports niches"
              onChange={(e) => setForm({ ...form, focus: e.target.value })} />
          </label>
          <label className="ais-grow">Categories (comma separated, optional)
            <input value={form.categories} placeholder="Outdoors, Sports, Travel"
              onChange={(e) => setForm({ ...form, categories: e.target.value })} />
          </label>
          <label>Plans
            <input type="number" min={1} max={boot?.settings?.astra?.max_plans_per_run || 10} value={form.plan_count}
              onChange={(e) => setForm({ ...form, plan_count: e.target.value })} />
          </label>
          <label>Week of
            <input type="date" value={form.week_of} onChange={(e) => setForm({ ...form, week_of: e.target.value })} />
          </label>
          <button className="ais-btn ais-primary" disabled={!can.write || !ready || running || busy} onClick={start}>
            {running ? 'Research running…' : 'Run Astra'}
          </button>
        </div>
        <p className="ais-note">Astra searches the web, so a run bills model tokens and web search calls. Plans that cite sources the search did not return are discarded.</p>
      </section>

      <section className="ais-card">
        <div className="ais-row-between">
          <h2>Research results</h2>
          <button className="ais-btn" onClick={onGoToPlans}>Open Weekly Niche Plan</button>
        </div>
        <table className="ais-table ais-rows">
          <thead><tr><th>Plan</th><th>Niche path</th><th>Trend</th><th>Audience</th><th>Evidence</th><th>Artworks</th><th>Status</th></tr></thead>
          <tbody>
            {!plans.length && <tr><td colSpan={7} className="ais-muted">No research results yet.</td></tr>}
            {plans.map((p) => (
              <React.Fragment key={p.id}>
                <tr onClick={() => setExpandedPlan(expandedPlan === p.id ? null : p.id)} className={expandedPlan === p.id ? 'ais-active' : ''}>
                  <td><strong>{p.code}</strong></td>
                  <td>{[p.category, p.niche, p.sub_niche, p.nano_niche].filter(Boolean).join(' › ')}</td>
                  <td><span className="ais-pill">{p.trend_type}</span></td>
                  <td className="ais-clip" title={p.audience}>{p.audience}</td>
                  <td>{p.evidence_count} {expandedPlan === p.id ? '▲' : '▼'}</td>
                  <td>{p.artwork_count} ({p.density} per collage)</td>
                  <td><StatusPill status={p.status} /></td>
                </tr>
                {expandedPlan === p.id && <tr><td colSpan={7}><PlanEvidence planId={p.id} /></td></tr>}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </section>

      <section className="ais-card">
        <h2>Research runs</h2>
        <table className="ais-table ais-rows">
          <thead><tr><th>Job</th><th>Started</th><th>By</th><th>Request</th><th>Status</th><th>Plans</th><th>Web searches</th><th>Cost</th><th>Time</th></tr></thead>
          <tbody>
            {!runs.length && <tr><td colSpan={9} className="ais-muted">No runs yet.</td></tr>}
            {runs.map((r) => (
              <React.Fragment key={r.id}>
                <tr onClick={() => setOpen(open === r.id ? null : r.id)} className={open === r.id ? 'ais-active' : ''}>
                  <td><strong>{r.code}</strong></td>
                  <td>{when(r.created_at)}</td>
                  <td>{r.created_by_name}</td>
                  <td className="ais-clip" title={r.request_payload?.focus}>{r.request_payload?.plan_count} plan(s){r.request_payload?.focus ? ` · ${r.request_payload.focus}` : ''}</td>
                  <td>
                    <StatusPill status={r.state} />
                    {failureOf(r) && <div className="ais-error ais-reason">{failureOf(r)}</div>}
                    {!failureOf(r) && r.review_reason && <div className="ais-muted">{r.review_reason}</div>}
                  </td>
                  <td>{r.plans_created}</td>
                  <td>{r.web_searches}</td>
                  <td>{r.actual_cost_usd != null ? usd(r.actual_cost_usd, 4) : ''}{r.priced === false && <span className="ais-pill ais-tone-warn" title="A price was missing, so the cost is a lower bound">price not set</span>}</td>
                  <td>{seconds(r.duration_ms)}</td>
                </tr>
                {open === r.id && <tr><td colSpan={9}><RunLog run={r} /></td></tr>}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
