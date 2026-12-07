import React, { useEffect, useMemo, useState } from 'react';
import { X } from './icons';
import { getBridge, getJson } from './vaultKit';
import { useLoad } from './vaultShared';
import './vault-x.css';

/**
 * "Save MU / WRK / GS" when the tool was not opened from the Vault (owner, 2 Dec 2026).
 * A save goes into a customer's folder under one of their designs' AW code, so the person
 * picks the customer and the design here. Printshop then hands over the same save token
 * the Vault's "Open in" gives, and the tool saves exactly as it does after a Vault hand-off.
 * Same lookups as Import Files: facets → ps_entity → pieces → handoff.
 */
export default function SaveTargetDialog({ stage, presetCustomer = '', onPicked, onClose }) {
  const [term, setTerm] = useState(presetCustomer);
  const [customer, setCustomer] = useState('');
  const [design, setDesign] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const facets = useLoad(() => getJson('facets', {}), []);
  const customers = facets.data?.customers || [];
  const match = useMemo(() => customers.find(c => c.name === term || c.key === term), [customers, term]);
  useEffect(() => { setCustomer(match?.key || ''); setDesign(''); }, [match]);
  const psKey = useLoad(() => getJson('ps_entity', { entity_key: customer }).then(d => d.entity_key), [customer], Boolean(customer));
  const pieces = useLoad(() => getBridge('pieces', { entity_key: psKey.data }), [psKey.data], Boolean(psKey.data));
  const rows = pieces.data?.rows || [];
  const piece = rows.find(p => p.id === design);

  const go = async () => {
    if (!customer) { setMessage('Pick the customer first'); return; }
    if (!piece) { setMessage('Pick the design this file belongs to'); return; }
    setBusy(true); setMessage('');
    try {
      const handoff = await getBridge('handoff', { id: piece.id });
      if (!handoff?.token) throw new Error('Printshop did not give a save token for this design');
      onPicked(handoff.token, handoff.file_name || piece.file_name);
    } catch (e) { setMessage(e.message || 'Could not prepare the save'); setBusy(false); }
  };

  return (
    <div className="avx-modal" role="dialog" aria-label={`${stage.label} to customer folder`} onClick={onClose}>
      <div className="avx-modal-box" onClick={e => e.stopPropagation()}>
        <header><b>{stage.label} — choose where</b><button type="button" onClick={onClose} aria-label="Close"><X size={18} /></button></header>
        <div className="avx-form">
          <label>Customer
            <input list="avx-save-customers" value={term} onChange={e => setTerm(e.target.value)} placeholder="Type the customer's name" autoFocus />
            <datalist id="avx-save-customers">{customers.map(c => <option key={c.key} value={c.name}>{c.reference || ''}</option>)}</datalist>
          </label>
          <label>Belongs to design
            <select value={design} disabled={!customer || pieces.isLoading || psKey.isLoading} onChange={e => setDesign(e.target.value)}>
              <option value="">{!customer ? 'Pick the customer first' : (psKey.isLoading || pieces.isLoading) ? 'Loading designs…' : psKey.isError ? 'Printshop does not know this customer yet' : rows.length ? 'Choose the design' : 'This customer has no designs yet'}</option>
              {rows.map(p => <option key={p.id} value={p.id}>{`${p.artwork_code} · ${p.file_name}`}</option>)}
            </select>
          </label>
          {customer && <p className="avx-modal-note">Goes to {match?.name || customer} / {stage.folder}{piece ? `, under ${piece.artwork_code}` : ''}</p>}
          {message && <p className="avx-modal-note err">{message}</p>}
          <button type="button" className="avx-ref-save" onClick={go} disabled={busy || !piece}>{busy ? 'Saving…' : stage.label}</button>
        </div>
      </div>
    </div>
  );
}
