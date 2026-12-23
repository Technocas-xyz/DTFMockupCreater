import React, { useCallback, useEffect, useState } from 'react';
import { detectApiBase } from '../../utils/apiConfig';
import { authFetch, apiError } from '../../utils/authFetch';
import './AIStudio.css';

const TITLES = {
  trend: 'Trend Research',
  nicheplan: 'Weekly Niche Plan',
  collagegen: 'Collage Generation',
  collageproc: 'Collage Processing',
  publishing: 'Publishing Studio',
};

// Build order from docs/ai-artwork-generation-plan.md. Each page replaces this
// shell when its step is implemented.
const BUILD_STEP = {
  trend: 'Step 3: Astra planning',
  nicheplan: 'Step 3: Astra planning',
  collagegen: 'Steps 4 and 6: Sunburst and Flare queues',
  collageproc: 'Step 7: final extraction and processing',
  publishing: 'Step 7: publishing',
};

export async function collageApi(path, options) {
  const base = await detectApiBase();
  const res = await authFetch(base, `/collage.php?${path}`, options);
  if (!res.ok) throw await apiError(res, 'Request failed');
  return res.json();
}

function ModelRow({ label, info }) {
  if (!info) return null;
  return (
    <tr>
      <td>{label}</td>
      <td>{info.requested || <em>not set</em>}</td>
      <td>
        {info.model
          ? <span className="ais-pill ais-pill-ok">{info.model}{info.fallback_used ? ' (fallback)' : ''}</span>
          : <span className="ais-pill ais-pill-bad">{info.error}</span>}
      </td>
    </tr>
  );
}

export default function AIStudioPage({ page }) {
  const [state, setState] = useState({ loading: true, error: '', data: null });

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '' }));
    try {
      setState({ loading: false, error: '', data: await collageApi('action=bootstrap') });
    } catch (e) {
      setState({ loading: false, error: e.message, data: null });
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const { loading, error, data } = state;

  return (
    <div className="ais-page">
      <header className="ais-head">
        <h1>{TITLES[page]}</h1>
        <span className="ais-pill">Not built yet</span>
      </header>

      <section className="ais-card">
        <h2>Setup status</h2>
        {loading && <p>Loading…</p>}
        {error && <p className="ais-error">{error}</p>}
        {data && (
          <>
            <p>
              OpenAI key on server:{' '}
              <span className={`ais-pill ${data.openai_configured ? 'ais-pill-ok' : 'ais-pill-bad'}`}>
                {data.openai_configured ? 'configured' : 'missing'}
              </span>
            </p>
            <table className="ais-table">
              <thead><tr><th>Role</th><th>Configured model</th><th>Model used (Batch only)</th></tr></thead>
              <tbody>
                <ModelRow label="Sunburst" info={data.effective?.sunburst} />
                <ModelRow label="Flare" info={data.effective?.flare} />
              </tbody>
            </table>
            <p className="ais-note">
              Prices entered: {data.prices.length}. Cost estimates show "price not set" until an admin adds them.
            </p>
          </>
        )}
      </section>

      <section className="ais-card">
        <h2>Build status</h2>
        <p>This page is registered and permission-controlled. It is built in: {BUILD_STEP[page]}.</p>
      </section>
    </div>
  );
}
