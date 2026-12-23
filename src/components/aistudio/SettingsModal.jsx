import React, { useState } from 'react';
import { collageApi } from './api';
import { Modal } from './kit';

const METRICS = ['text_in', 'text_cached_in', 'text_out', 'image_in', 'image_cached_in', 'image_out'];
const MODEL_FIELDS = [
  ['astra', 'Astra (research, text)'],
  ['sunburst', 'Sunburst'], ['sunburst_fallback', 'Sunburst fallback'],
  ['flare', 'Flare'], ['flare_fallback', 'Flare fallback'],
];

const estimatesToText = (obj) => Object.entries(obj || {}).map(([k, v]) => `${k} = ${v}`).join('\n');
function textToEstimates(text) {
  const out = {};
  text.split('\n').map((l) => l.trim()).filter(Boolean).forEach((line) => {
    const [k, v] = line.split('=').map((s) => s.trim());
    if (!k || v === undefined || Number.isNaN(Number(v))) throw new Error(`Cannot read the line "${line}". Use model|quality|WIDTHxHEIGHT = tokens`);
    out[k] = Number(v);
  });
  return out;
}

export default function SettingsModal({ boot, onClose, onChanged }) {
  const s = boot.settings;
  const [models, setModels] = useState({ ...s.models });
  const [budget, setBudget] = useState({ ...s.budget });
  const [concurrency, setConcurrency] = useState(s.queue?.concurrency ?? 2);
  const [estimates, setEstimates] = useState(estimatesToText(s.estimates?.image_out_tokens));
  const [price, setPrice] = useState({ model: s.models.sunburst, metric: 'image_out', mode: 'batch', usd_per_million: '' });
  const [msg, setMsg] = useState(null);

  const run = async (label, fn) => {
    try {
      await fn();
      setMsg({ kind: 'ok', text: `${label} saved` });
      await onChanged();
    } catch (e) {
      setMsg({ kind: 'error', text: e.message });
    }
  };

  const save = (key, value) => collageApi('action=settings_save', { key, value });

  return (
    <Modal title="AI Artwork Generation settings" onClose={onClose} wide>
      {msg && <p className={msg.kind === 'ok' ? 'ais-ok' : 'ais-error'}>{msg.text}</p>}

      <h3>Models</h3>
      <p className="ais-note">Generation is Batch only. When a model has no Batch support, its fallback is used. Astra is a text model and runs as a background request.</p>
      <div className="ais-form">
        {MODEL_FIELDS.map(([k, label]) => (
          <label key={k}>{label}
            <input value={models[k] || ''} onChange={(e) => setModels({ ...models, [k]: e.target.value })} />
          </label>
        ))}
      </div>
      <table className="ais-table">
        <thead><tr><th>Model</th><th>Batch</th><th>Source</th><th>Note</th></tr></thead>
        <tbody>
          {boot.capabilities.map((c) => (
            <tr key={c.model}><td>{c.model}</td><td>{c.supports_batch ? 'yes' : 'no'}</td><td>{c.source}</td><td>{c.note}</td></tr>
          ))}
        </tbody>
      </table>
      <button className="ais-btn" onClick={() => run('Models', () => save('models', models))}>Save models</button>

      <h3>Budget (USD, 0 means no limit)</h3>
      <div className="ais-form ais-form-row">
        {[['daily_usd', 'Per day'], ['monthly_usd', 'Per month'], ['per_job_usd', 'Per collage']].map(([k, l]) => (
          <label key={k}>{l}<input type="number" min={0} step="0.01" value={budget[k]} onChange={(e) => setBudget({ ...budget, [k]: Number(e.target.value) })} /></label>
        ))}
        <label className="ais-check"><input type="checkbox" checked={!!budget.enforce} onChange={(e) => setBudget({ ...budget, enforce: e.target.checked })} /> Enforce</label>
        <button className="ais-btn" onClick={() => run('Budget', () => save('budget', budget))}>Save budget</button>
      </div>

      <h3>Concurrency</h3>
      <div className="ais-form ais-form-row">
        <label>Parallel API submissions<input type="number" min={1} max={20} value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))} /></label>
        <button className="ais-btn" onClick={() => run('Concurrency', () => save('queue', { ...s.queue, concurrency }))}>Save</button>
      </div>

      <h3>Prices (USD per million tokens)</h3>
      <p className="ais-note">Copy these from the OpenAI pricing page. A new row replaces the previous price from now on; old usage keeps the price it was recorded with. Until a price is set, costs show as unavailable.</p>
      <table className="ais-table">
        <thead><tr><th>Model</th><th>Metric</th><th>Mode</th><th>$ / 1M</th></tr></thead>
        <tbody>
          {!boot.prices.length && <tr><td colSpan={4} className="ais-muted">No prices set.</td></tr>}
          {boot.prices.map((p, i) => <tr key={i}><td>{p.model}</td><td>{p.metric}</td><td>{p.mode}</td><td>{p.usd_per_million}</td></tr>)}
        </tbody>
      </table>
      <div className="ais-form ais-form-row">
        <label>Model<input value={price.model} onChange={(e) => setPrice({ ...price, model: e.target.value })} /></label>
        <label>Metric<select value={price.metric} onChange={(e) => setPrice({ ...price, metric: e.target.value })}>{METRICS.map((m) => <option key={m}>{m}</option>)}</select></label>
        <label>Mode<select value={price.mode} onChange={(e) => setPrice({ ...price, mode: e.target.value })}><option>batch</option><option>standard</option></select></label>
        <label>$ / 1M<input type="number" min={0} step="0.0001" value={price.usd_per_million} onChange={(e) => setPrice({ ...price, usd_per_million: e.target.value })} /></label>
        <button className="ais-btn" disabled={price.usd_per_million === ''} onClick={() => run('Price', () => collageApi('action=pricing_add', { ...price, usd_per_million: Number(price.usd_per_million) }))}>Add price</button>
      </div>

      <h3>Image output token estimates</h3>
      <p className="ais-note">Only used for cost estimates until real usage exists for that model, quality and size. One per line, for example <code>gpt-image-2.5-sunburst|medium|1024x1024 = 4000</code>. Use numbers from your own test run or the OpenAI image guide, not guesses.</p>
      <textarea rows={4} value={estimates} onChange={(e) => setEstimates(e.target.value)} />
      <button className="ais-btn" onClick={() => run('Estimates', () => save('estimates', { image_out_tokens: textToEstimates(estimates) }))}>Save estimates</button>
    </Modal>
  );
}
