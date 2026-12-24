import React, { useCallback, useEffect, useState } from 'react';
import { collageApi } from './api';
import CollageGeneration from './CollageGeneration';
import NichePlan from './NichePlan';
import SettingsModal from './SettingsModal';
import TrendResearch from './TrendResearch';
import './AIStudio.css';

const TITLES = {
  trend: 'Trend Research',
  nicheplan: 'Weekly Niche Plan',
  collagegen: 'Collage Generation',
  collageproc: 'Collage Processing',
  publishing: 'Publishing Studio',
};

// Pages not built yet. Order is in docs/ai-artwork-generation-plan.md.
const BUILD_STEP = {
  collageproc: 'Step 7: final extraction and processing',
  publishing: 'Step 7: publishing',
};

function ModelRow({ label, info }) {
  if (!info) return null;
  return (
    <tr>
      <td>{label}</td>
      <td>{info.requested || <em>not set</em>}</td>
      <td>
        {info.model
          ? <span className="ais-pill ais-tone-ok">{info.model}{info.fallback_used ? ' (fallback)' : ''}</span>
          : <span className="ais-pill ais-tone-bad">{info.error}</span>}
      </td>
    </tr>
  );
}

function SetupStatus({ data }) {
  return (
    <section className="ais-card">
      <h2>Setup status</h2>
      <p>
        OpenAI key on server:{' '}
        <span className={`ais-pill ${data.openai_configured ? 'ais-tone-ok' : 'ais-tone-bad'}`}>{data.openai_configured ? 'configured' : 'missing'}</span>
      </p>
      <table className="ais-table">
        <thead><tr><th>Role</th><th>Configured model</th><th>Model used (Batch only)</th></tr></thead>
        <tbody>
          <ModelRow label="Sunburst" info={data.effective?.sunburst} />
          <ModelRow label="Flare" info={data.effective?.flare} />
        </tbody>
      </table>
      <p className="ais-note">Prices entered: {data.prices.length}. Cost estimates show "n/a" until an admin adds them in Settings.</p>
    </section>
  );
}

export default function AIStudioPage({ page, onNavigate }) {
  const [state, setState] = useState({ loading: true, error: '', data: null });
  const [showSettings, setShowSettings] = useState(false);

  const load = useCallback(async () => {
    try {
      setState({ loading: false, error: '', data: await collageApi('action=bootstrap') });
    } catch (e) {
      setState({ loading: false, error: e.message, data: null });
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const { loading, error, data } = state;
  const built = ['trend', 'nicheplan', 'collagegen'].includes(page);

  return (
    <div className="ais-page">
      <header className="ais-head">
        <h1>{TITLES[page]}</h1>
        {!built && <span className="ais-pill">Not built yet</span>}
        {data?.can?.admin && <button className="ais-btn ais-push" onClick={() => setShowSettings(true)}>Settings</button>}
      </header>

      {loading && <p className="ais-muted">Loading…</p>}
      {error && <p className="ais-error">{error}</p>}

      {data && page === 'trend' && <TrendResearch boot={data} onGoToPlans={() => onNavigate?.('nicheplan')} />}
      {data && page === 'nicheplan' && <NichePlan boot={data} onOpenSettings={() => setShowSettings(true)} />}
      {data && page === 'collagegen' && <CollageGeneration boot={data} />}
      {data && !built && (
        <>
          <SetupStatus data={data} />
          <section className="ais-card">
            <h2>Build status</h2>
            <p>This page is registered and permission-controlled. It is built in: {BUILD_STEP[page]}.</p>
          </section>
        </>
      )}

      {showSettings && data && <SettingsModal boot={data} onClose={() => setShowSettings(false)} onChanged={load} />}
    </div>
  );
}
