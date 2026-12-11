import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Upload, X } from './icons';
import { blobToDataUrl, bridgeUrl, fetchAssetBlob, fmtDateTime, getBridge, getJson, listView, printshopIds, readHeader, trashAssets } from './vaultKit';
import { Thumb, Toasts, cn, refreshVault, toast, useLoad } from './vaultShared';
import { FileView } from './FileView';
import { GeneralView } from './GeneralView';
import { ReferenceView } from './ReferenceView';
// Printshop's shell styles load before the vault's own, so equal-specificity vault rules win, as they do there.
import './vault-shell.css';
import './vault-x.css';

/**
 * The Vault, rebuilt to Printshop's Artwork Vault (2026-11-20): one screen per view,
 * the same data. Ported from Printshop's pages/ArtworkLibraryPage.tsx. What only the
 * studio does (open a file in one of its tools, send files to Task Management, move
 * them to Trash, upload into a customer's folder) is held here and handed to every view.
 */
const UPLOAD_TYPES = [
  { code: 'REF', label: 'Reference' }, { code: 'SRC', label: 'Source (Original)' }, { code: 'WRK', label: 'Working File' },
  { code: 'FNL', label: 'Final' }, { code: 'FNLA', label: 'Approved (Final)' },
];
// These inherit the design's code, so they must say which design they belong to.
const ATTACH_TYPES = new Set(['WRK', 'FNL', 'FNLA']);
// Where Printshop files each type (artwork-studio.service.js stageFolder/UPLOAD_KINDS).
const TYPE_FOLDER = { REF: 'references', SRC: 'references', WRK: 'Artworks', FNL: 'final_files', FNLA: 'final_files' };
const TYPE_NAME = { REF: 'Reference', SRC: 'Source', WRK: 'Working File', FNL: 'Final', FNLA: 'Approved Final' };
/**
 * Upload where the person is standing: the folder they filtered to decides the type
 * (references / Artworks / final_files), else the view they are on (Reference, Source,
 * Ai-Gen Wrk, Ai-Gen Fnl, PR Artworks). Printshop then names the file AW-<code>-<NNNN>-<TYPE>
 * and puts it in that customer's folder. Views with no upload type (Mock-ups, Gangsheets,
 * All Assets) start on Source, as before.
 */
export function uploadTypeFor(category, folder) {
  const f = String(folder || '').toLowerCase();
  if (f === 'artworks') return 'WRK';
  if (f === 'final_files') return 'FNL';
  if (f === 'references') return category === 'reference' ? 'REF' : category === 'source' ? 'SRC' : 'REF';
  return { reference: 'REF', source: 'SRC', wrk: 'WRK', fnl: 'FNL', pr: 'FNLA' }[category] || 'SRC';
}

// The design code a working file inherits from its reference — as Printshop's designCode() reads it.
const codeOf = r => (r.artwork_code || String(r.file_name || '').replace(/\.[^.]*$/, '').replace(/-(SRC|REF|WRK|FNL|FNLA|GS|MU|MOCK|OUT)\d*$/i, '')).toUpperCase();
const newestFirst = (a, b) => String(b.source_modified_at || '').localeCompare(String(a.source_modified_at || ''));

/**
 * "Made from which reference?" for a working-file upload (owner, 22 Nov 2026): the
 * customer's reference and source files, newest on top. The WRK then takes that
 * reference's design code, which is what ties the two together everywhere (the file
 * panel's Reference link, Printshop's links).
 */
function RefPicker({ customer, value, onPick }) {
  const refs = useLoad(() => Promise.all(['reference', 'source'].map(category => listView({ entity_key: customer, category, limit: 60 })))
    .then(lists => lists.flatMap(l => l.rows).filter(r => r.kind !== 'text' && (r.lifecycle_code === 'REF' || r.lifecycle_code === 'SRC')).sort(newestFirst)), [customer], Boolean(customer));
  const rows = refs.data || [];
  if (!customer) return <p className="avx-modal-note">Pick the customer first</p>;
  if (refs.isLoading) return <p className="avx-modal-note">Loading references…</p>;
  if (refs.isError) return <p className="avx-modal-note err">{refs.error?.message || 'Could not load references'}</p>;
  if (!rows.length) return <p className="avx-modal-note">This customer has no reference files yet. Upload the reference first.</p>;
  return (
    <div className="avx-refpick" role="listbox" aria-label="Reference this work was made from">
      {rows.map(r => (
        <button type="button" key={r.id} role="option" aria-selected={value?.id === r.id} className={cn('avx-refpick-item', value?.id === r.id && 'on')}
          onClick={() => onPick(r)} title={r.file_name}>
          <span className="avx-refpick-img"><Thumb asset={r} /></span>
          <b>{codeOf(r)}-{r.lifecycle_code}</b>
          <small>{fmtDateTime(r.source_modified_at)}</small>
        </button>
      ))}
    </div>
  );
}

function UploadDialog({ onClose, preset = {} }) {
  const [customer, setCustomer] = useState(preset.customer || '');
  const [term, setTerm] = useState(preset.customer || '');
  const [type, setType] = useState(preset.type || 'SRC');
  const [files, setFiles] = useState([]);
  const [attachTo, setAttachTo] = useState('');
  const [madeFrom, setMadeFrom] = useState(null); // the picked reference, for a WRK
  const [resolving, setResolving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const input = useRef(null);
  const facets = useLoad(() => getJson('facets', {}), []);
  const customers = facets.data?.customers || [];
  const needsAttach = ATTACH_TYPES.has(type);
  // Printshop files and names the upload, under its own key for this customer folder.
  const psKey = useLoad(() => getJson('ps_entity', { entity_key: customer }).then(d => d.entity_key), [customer], Boolean(customer));
  const fromRef = type === 'WRK';
  const pieces = useLoad(() => getBridge('pieces', { entity_key: psKey.data }), [psKey.data], Boolean(psKey.data && needsAttach && !fromRef));
  useEffect(() => { setAttachTo(''); setMadeFrom(null); }, [customer, type]);
  // The vault lists Nextcloud's file ids; the upload attaches by Printshop's id for the same file.
  const pickRef = async r => {
    setMadeFrom(r); setAttachTo(''); setMessage(''); setResolving(true);
    try {
      const map = await printshopIds([r.id]);
      if (map?.[r.id]) setAttachTo(map[r.id]);
      else setMessage('Printshop has not indexed this reference yet. Try again in a minute.');
    } catch (e) { setMessage(e.message || 'Could not look this reference up'); }
    setResolving(false);
  };
  const match = useMemo(() => customers.find(c => c.name === term || c.key === term), [customers, term]);
  useEffect(() => { setCustomer(match?.key || ''); }, [match]);
  // A preset customer arrives as its folder key; show their name once the list is in.
  useEffect(() => { if (preset.customer && term === preset.customer) { const c = customers.find(x => x.key === preset.customer); if (c) setTerm(c.name); } }, [customers.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const piece = (pieces.data?.rows || []).find(p => p.id === attachTo);
  const ext = (files[0]?.name.split('.').pop() || 'png').toLowerCase();
  const planned = fromRef ? (madeFrom && attachTo ? `${codeOf(madeFrom)}-${type}.${ext}` : '')
    : needsAttach ? (piece ? `${piece.artwork_code}-${type}.${ext}` : '') : `AW-<code>-<next number>-${type}.${ext}`;

  const send = async () => {
    if (!customer) { setMessage('Pick the customer first'); return; }
    if (!psKey.data) { setMessage(psKey.isError ? psKey.error?.message || 'Printshop does not know this customer yet' : 'Looking the customer up…'); return; }
    if (fromRef && resolving) { setMessage('Looking the reference up…'); return; }
    if (needsAttach && !attachTo) { setMessage(fromRef ? 'Pick the reference this work was made from' : 'Pick the design this file belongs to'); return; }
    setBusy(true); setMessage('');
    let ok = 0; const failures = [];
    for (const file of files) {
      try {
        const form = new FormData();
        form.append('file', file); form.append('entity_key', psKey.data); form.append('lifecycle_code', type);
        if (needsAttach) form.append('attach_to', attachTo);
        const res = await fetch(await bridgeUrl('upload'), { method: 'POST', headers: { Authorization: `Bearer ${localStorage.getItem('auth_token') || ''}` }, body: form });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.message || body.detail || 'Upload failed');
        ok += 1;
      } catch (e) { failures.push(`${file.name}: ${e.message}`); }
    }
    setBusy(false);
    refreshVault();
    if (failures.length) { setMessage(`${ok} uploaded, ${failures.length} failed — ${failures[0]}`); return; }
    toast.success(`${ok} file${ok === 1 ? '' : 's'} uploaded to Nextcloud`);
    onClose();
  };

  return (
    <div className="avx-modal" role="dialog" aria-label="Import files" onClick={onClose}>
      <div className="avx-modal-box wide" onClick={e => e.stopPropagation()}>
        <header><b>Import Files</b><button type="button" onClick={onClose} aria-label="Close"><X size={18} /></button></header>
        <div className="avx-form">
          <label>Customer
            <input list="avx-up-customers" value={term} onChange={e => setTerm(e.target.value)} placeholder="Type the customer's name" autoFocus />
            <datalist id="avx-up-customers">{customers.map(c => <option key={c.key} value={c.name}>{c.reference || ''}</option>)}</datalist>
          </label>
          <label>Type
            <select value={type} onChange={e => setType(e.target.value)}>{UPLOAD_TYPES.map(t => <option key={t.code} value={t.code}>{t.label}</option>)}</select>
          </label>
          {fromRef && <div className="avx-refpick-wrap">
            <span className="avx-refpick-label">Made from reference <small>newest first</small></span>
            <RefPicker customer={customer} value={madeFrom} onPick={pickRef} />
            {madeFrom && <p className="avx-modal-note">Made from {codeOf(madeFrom)}-{madeFrom.lifecycle_code} · {madeFrom.file_name}</p>}
          </div>}
          {needsAttach && !fromRef && <label>Belongs to design
            <select value={attachTo} disabled={!customer || pieces.isLoading} onChange={e => setAttachTo(e.target.value)}>
              <option value="">{!customer ? 'Pick the customer first' : pieces.isLoading ? 'Loading designs…' : (pieces.data?.rows || []).length ? 'Choose the design' : 'This customer has no designs yet'}</option>
              {(pieces.data?.rows || []).map(p => <option key={p.id} value={p.id}>{`${p.artwork_code} · ${p.file_name}`}</option>)}
            </select>
          </label>}
          <input ref={input} type="file" multiple hidden onChange={e => { const picked = Array.from(e.target.files || []); setFiles(f => [...f, ...picked]); e.target.value = ''; }} />
          <button type="button" className="avx-btn" onClick={() => input.current?.click()}><Upload size={18} />Choose files</button>
          {files.length > 0 && <ul className="avx-found">{files.map((f, i) => <li key={`${f.name}${i}`}><button type="button" onClick={() => setFiles(list => list.filter((_, j) => j !== i))} title="Remove">{f.name}<small>remove</small></button></li>)}</ul>}
          {customer && <p className="avx-modal-note">Goes to {match?.name || customer} / {TYPE_FOLDER[type]}</p>}
          {planned && files.length > 0 && <p className="avx-modal-note">Saved as {planned}</p>}
          {message && <p className="avx-modal-note err">{message}</p>}
          <button type="button" className="avx-ref-save" onClick={send} disabled={busy || !files.length}>{busy ? 'Uploading…' : `Upload ${files.length || ''} file${files.length === 1 ? '' : 's'}`}</button>
        </div>
      </div>
    </div>
  );
}

export default function VaultScreen({ onOpenAsset, onSendToTasks, onSendToGangSheet }) {
  const [category, setCategory] = useState('');
  const [seed, setSeed] = useState({ id: 0, search: '' });
  // The customer folder and sub-folder filters, shared by the views: they survive switching
  // views and tell Upload where the person is.
  const [customer, setCustomer] = useState('');
  const [folder, setFolder] = useState('');
  const uploadType = uploadTypeFor(category, folder);
  const [uploading, setUploading] = useState(false);
  const [trashing, setTrashing] = useState(false);
  const [toGs, setToGs] = useState(false);
  const go = (c, search) => { setCategory(c); if (search !== undefined) setSeed(s => ({ id: s.id + 1, search })); };

  // The file's bytes come from Nextcloud. Printshop is asked only for a save token, so the
  // Artwork Editor can save the result back as a WRK version; a file Printshop has not
  // indexed yet still opens, but cannot be saved back from the editor.
  const openIn = async (asset, target) => {
    if (!asset) return;
    toast.success(`Opening ${asset.file_name || 'the file'} in ${target.label}…`);
    try {
      const dataUrl = await blobToDataUrl(await fetchAssetBlob(asset));
      let token = null, name = asset.file_name;
      const psId = (await printshopIds([asset.id]).catch(() => ({})))[asset.id];
      if (psId) {
        const handoff = await getBridge('handoff', { id: psId }).catch(() => null);
        if (handoff?.token) { token = handoff.token; name = handoff.file_name || name; }
      }
      if (!token) toast.error('Opened read-only: Printshop has not indexed this file yet, so the editor cannot save it back.');
      onOpenAsset(target.page, dataUrl, { ...asset, id: psId || asset.id, nextcloud_file_id: asset.id, studio_token: token, file_name: name });
    } catch (e) { toast.error(e.message || 'This artwork could not be opened'); }
  };
  // Task Management keeps Printshop's asset id for each artwork (its thumbnails and links use it).
  const toTasks = async files => {
    const map = await printshopIds(files.map(f => f.id)).catch(() => ({}));
    const known = files.filter(f => map[f.id]).map(f => ({ ...f, id: map[f.id], nextcloud_file_id: f.id }));
    const missing = files.length - known.length;
    if (missing) toast.error(`${missing} file${missing === 1 ? '' : 's'} not sent: Printshop has not indexed ${missing === 1 ? 'it' : 'them'} yet.`);
    if (known.length) onSendToTasks(known);
    return known.length;
  };
  // "Move to GS" (owner, 8 Dec 2026): every ticked file goes onto one gang sheet at once.
  // Print size comes from the file's own DPI (vault row, else its header); a file with no
  // DPI is still placed, and the Gang Sheet flags it so its size is checked by hand.
  const toGangSheet = async files => {
    if (!files.length || !onSendToGangSheet) return false;
    setToGs(true);
    toast.success(`Loading ${files.length} file${files.length === 1 ? '' : 's'} for the Gang Sheet…`);
    try {
      const results = await Promise.allSettled(files.map(async a => {
        const blob = await fetchAssetBlob(a);
        const head = readHeader(await blob.slice(0, 262144).arrayBuffer());
        const dpi = Number(a.dpi) || head.dpi || null;
        const w = Number(a.width_px) || head.width, h = Number(a.height_px) || head.height;
        return {
          dataUrl: await blobToDataUrl(blob), filename: a.file_name || 'artwork.png',
          assetId: a.id, customerName: a.entity_name || null,
          widthInches: dpi && w ? w / dpi : null, heightInches: dpi && h ? h / dpi : null,
        };
      }));
      const items = results.filter(r => r.status === 'fulfilled').map(r => r.value);
      const failed = files.length - items.length;
      if (failed) toast.error(`${failed} file${failed === 1 ? '' : 's'} could not be loaded from Nextcloud`);
      if (!items.length) return false;
      onSendToGangSheet(items);
      return true;
    } finally { setToGs(false); }
  };
  const studio = {
    openIn,
    toGs,
    async toGangSheet(list) { if (await toGangSheet(list || [])) this.onDone?.(); },
    customer, setCustomer, folder, setFolder,
    // Set once a customer is picked: the Upload button then says what it will upload, and where.
    uploadTo: customer ? { label: TYPE_NAME[uploadType], where: TYPE_FOLDER[uploadType] } : null,
    setUploading,
    trashing,
    // Called by a view with its own ticked rows bound in (vaultShared CommandBar / StudioPicked / RowMenu).
    async sendToTasks(list) { const files = list || this.selection || []; if (files.length && await toTasks(files)) this.onDone?.(); },
    async trash(list) {
      const n = list.length;
      if (!n || !window.confirm(`Move ${n} file${n === 1 ? '' : 's'} to Trash?\n\nThey will be removed from the Vault and from Leads 2.0, and filed in Nextcloud under Trash/<customer>/<month>. This can be undone from Nextcloud.`)) return;
      setTrashing(true);
      try {
        const r = await trashAssets(list.map(a => a.id));
        if (r?.failed_count) toast.error(`${r.failed_count} file${r.failed_count === 1 ? '' : 's'} could not be moved to Trash`);
        else toast.success(`${r?.trashed_count ?? n} moved to Trash`);
        this.onDone?.(); refreshVault();
      } catch (e) { toast.error(e.message || 'Files could not be moved to Trash'); } finally { setTrashing(false); }
    },
  };

  // "View AI-Gen Artwork" on a reference: the working files, else the finals, of the same artwork (or customer).
  const viewArtwork = async r => {
    const term = r.artwork_code || r.entity_name || '';
    if (!term) { toast.error('This reference has no customer or artwork yet'); return; }
    for (const view of ['wrk', 'fnl']) {
      const total = await listView({ category: view, search: term, page: 1, limit: 10 }).then(x => Number(x.total || 0)).catch(() => 0);
      if (total > 0) { go(view, term); return; }
    }
    toast.error(`No AI-Gen artwork for ${term} yet`);
  };

  let screen;
  if (category === 'reference') screen = <ReferenceView category={category} onCategory={go} onViewArtwork={viewArtwork} studio={studio} />;
  else if (category) screen = <FileView key={category} view={category} category={category} onCategory={go} seed={seed} studio={studio} />;
  else screen = <GeneralView category={category} onCategory={go} seed={seed} studio={studio} />;
  return (
    <div className="avx-page">
      {screen}
      {uploading && <UploadDialog preset={{ customer, type: uploadType }} onClose={() => setUploading(false)} />}
      <Toasts />
    </div>
  );
}
