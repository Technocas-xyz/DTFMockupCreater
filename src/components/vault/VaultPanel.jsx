import React, { useEffect, useRef, useState } from 'react';
import { Archive, Check, ChevronDown, Download, Grid3X3, Maximize2, Monitor, Pencil, ShieldCheck, ShoppingCart, Sparkles, Truck, WandSparkles, X, ZoomIn, ZoomOut } from './icons';
import {
  assetDetail, assetLinks, baseName, downloadAsset, extOf, fetchAssetWithHeader, fileSize, fileTypeOf, fmtDateTime, isGone, isImageFile,
  markFinal, moveAsset, printSize, saveDetails, statusLabel, statusTone, titleOf,
} from './vaultKit';
import { STUDIO_TARGETS, refreshVault, toast, useLoad, useThumb } from './vaultShared';

/**
 * The side panel, ported from Printshop's ArtworkVaultPanel.tsx: the file large,
 * its facts, and what can be done with it, drawn per screen (`variant`).
 * Studio differences: "Move to Design Studio" opens the file in this studio's
 * Artwork Editor, and sales / purchase orders open in Printshop.
 */
export const PRINTSHOP = 'https://printshop.decoinkssuite.com';
const FULL_SIZE_LIMIT = 30 * 1024 * 1024;
const ZOOMS = ['fit', '25', '50', '100', '200', '400'];
const GARMENTS = ['Tee', 'Hoodie', 'Sweatshirt', 'Long Sleeve', 'Polo', 'Tank', 'Jacket', 'Cap', 'Tote Bag'];
const VIEWS = ['Front', 'Back', 'Left Sleeve', 'Right Sleeve', 'Neck'];

function Row({ label, children }) {
  return <><dt>{label}</dt><dd>{children || '—'}</dd></>;
}

/** A fact staff can change: shown as text with a pencil; saved on Enter or the tick. */
export function EditRow({ label, value, display, placeholder, list, onSave }) {
  const [editing, setEditing] = useState(false);
  const [v, setV] = useState(value);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setV(value); setEditing(false); }, [value, label]);
  const done = async () => {
    if (v.trim() === value.trim()) { setEditing(false); return; }
    setBusy(true);
    try { await onSave(v.trim()); setEditing(false); } catch { /* the toast said why; stay in edit */ } finally { setBusy(false); }
  };
  const listId = list ? `dl-${label.replace(/\W+/g, '-')}` : undefined;
  return (
    <>
      <dt>{label}</dt>
      <dd className="avx-editrow">
        {editing
          ? <span className="avx-editbox">
              <input autoFocus value={v} list={listId} maxLength={150} placeholder={placeholder} disabled={busy} aria-label={label}
                onChange={e => setV(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') done(); if (e.key === 'Escape') { setV(value); setEditing(false); } }} />
              {list && <datalist id={listId}>{list.map(o => <option key={o} value={o} />)}</datalist>}
              <button type="button" onClick={done} disabled={busy} aria-label="Save"><Check size={15} /></button>
              <button type="button" onClick={() => { setV(value); setEditing(false); }} disabled={busy} aria-label="Cancel"><X size={15} /></button>
            </span>
          : <><span>{value ? display ?? value : '—'}</span><button type="button" className="avx-pencil" onClick={() => setEditing(true)} aria-label={`Edit ${label}`}><Pencil size={13} /></button></>}
      </dd>
    </>
  );
}

function OrderPicker({ links, busy, onPick, onClose }) {
  return (
    <div className="avx-modal" role="dialog" aria-label="Move to Sales Order" onClick={onClose}>
      <div className="avx-modal-box" onClick={e => e.stopPropagation()}>
        <header><b>Move to Sales Order</b><button type="button" onClick={onClose} aria-label="Close"><X size={18} /></button></header>
        {links.isError ? <p className="avx-modal-note">{links.error?.message || 'Orders could not be loaded'}</p>
          : links.data === null ? <p className="avx-modal-note">Printshop has no studio route for this customer's orders yet.</p>
          : !links.data ? <p className="avx-modal-note">Loading orders…</p>
          : !links.data.orders?.length ? <p className="avx-modal-note">This customer has no sales orders yet.</p>
          : <ul>{links.data.orders.map(o => (
            <li key={o.id}>
              <span><b>{o.order_number}</b><small>{o.status}{o.order_date ? ` · ${fmtDateTime(o.order_date)}` : ''}{o.total != null ? ` · $${Number(o.total).toFixed(2)}` : ''}</small></span>
              {links.data.sales_order?.id === o.id && links.data.sales_order.linked
                ? <em>Linked</em>
                : <button type="button" disabled={busy} onClick={() => onPick(o.id)}>Move here</button>}
            </li>))}</ul>}
      </div>
    </div>
  );
}

const orderLink = (id, number) => <a className="avx-linkbtn" href={`${PRINTSHOP}/orders/${id}`} target="_blank" rel="noopener noreferrer">{number}</a>;

export function VaultPanel({ asset: given, variant = 'general', studio, onClose, onOpenAsset }) {
  const stage = useRef(null);
  const [zoom, setZoom] = useState('fit');
  const [dims, setDims] = useState(null);
  const [picker, setPicker] = useState(false);
  const [busy, setBusy] = useState(false);
  // What staff have just saved shows at once, before the list is read again.
  const [saved, setSaved] = useState({});
  useEffect(() => { setZoom('fit'); setDims(null); setPicker(false); setSaved({}); }, [given.id]);
  useEffect(() => {
    const esc = e => e.key === 'Escape' && !document.fullscreenElement && (picker ? setPicker(false) : onClose());
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose, picker]);

  const detail = useLoad(() => assetDetail(given.id), [given.id]);
  const asset = { ...given, ...(detail.data || {}), ...saved };
  const needLinks = ['fnl', 'wrk', 'pr', 'mockup'].includes(variant) || picker;
  const links = useLoad(() => assetLinks(given.id), [given.id], needLinks);
  const L = links.data;

  // The file itself (≤ 30 MB images): the zoom, and what its header says about size, DPI and transparency.
  const wantFull = isImageFile(asset) && asset.file_size_bytes <= FULL_SIZE_LIMIT && !isGone(asset.id);
  const [head, setHead] = useState({});
  useEffect(() => { setHead({}); }, [given.id]);
  const full = useLoad(async () => {
    const blob = await fetchAssetWithHeader(asset, setHead);
    return { url: URL.createObjectURL(blob) };
  }, [given.id], wantFull, false);
  useEffect(() => () => { if (full.data?.url) URL.revokeObjectURL(full.data.url); }, [full.data?.url]);
  // The 700 px preview shows while the file itself loads, as in Printshop.
  const preview = useThumb(asset, 700, 500, !full.data);
  const src = full.data?.url || preview.src;

  const after = r => { refreshVault(); if (needLinks) links.refetch(); return r; };
  const run = async (fn, okText) => {
    setBusy(true);
    try { const r = await fn(); if (okText) toast.success(typeof okText === 'function' ? okText(r) : okText); return after(r); }
    catch (e) { toast.error(e.message || 'That did not work'); return null; }
    finally { setBusy(false); }
  };
  const move = target => run(() => moveAsset(asset.id, { target }), r => `Marked ${r?.status || target}`).then(r => { if (r?.status) setSaved(s => ({ ...s, status: r.status })); });
  // Into this studio: the file opens in the Artwork Editor; the vault is told it moved here.
  const toDesign = async () => {
    studio.openIn(asset, STUDIO_TARGETS[0]);
    moveAsset(asset.id, { target: 'design' }).then(r => { if (r?.status) setSaved(s => ({ ...s, status: r.status })); refreshVault(); }).catch(() => { /* status only; the file still opens */ });
  };
  const toOrder = orderId => run(() => moveAsset(asset.id, { target: 'order', order_id: orderId }), r => `Moved to ${r?.order_number || 'the order'}`).then(r => { if (r) setPicker(false); });
  const final = () => run(() => markFinal([asset.id])).then(r => {
    if (!r) return;
    if (r.updated) { toast.success('Marked final · moved to Ai-Gen Fnl'); onClose(); } else toast.error('Only a working file can be marked final');
  });
  const saveDetail = async (field, v) => {
    try {
      await saveDetails(asset.id, { [field]: v });
      const numeric = ['designs', 'qty', 'utilization_pct'].includes(field);
      setSaved(s => ({ ...s, [field]: numeric ? (v.trim() === '' ? null : parseFloat(v)) : v || null }));
      toast.success('Saved'); refreshVault();
    } catch (e) { toast.error(e.message || 'Could not save'); throw e; }
  };

  const pct = zoom === 'fit' ? null : Number(zoom);
  const stepZoom = dir => {
    const list = ZOOMS.filter(z => z !== 'fit').map(Number);
    const cur = pct ?? 100;
    const next = dir > 0 ? list.find(z => z > cur) : [...list].reverse().find(z => z < cur);
    setZoom(String(next ?? cur));
  };
  const fullscreen = () => { stage.current?.requestFullscreen?.().catch(() => toast.error('Full screen is not available')); };

  // The shown image's own size counts only once it is the file itself, never the 700 px preview (as in Printshop).
  const loaded = full.data && dims ? dims : null;
  const w = asset.width_px || head.width || loaded?.w, h = asset.height_px || head.height || loaded?.h;
  const pixels = w && h ? `${w} × ${h} px` : '';
  const dpi = asset.dpi || head.dpi || null;
  const dpiText = dpi ? `${dpi} DPI` : '';
  const alpha = asset.has_alpha ?? head.alpha ?? null;
  const print = printSize({ width_px: w, height_px: h, dpi });
  const added = fmtDateTime(asset.source_modified_at || asset.created_at);
  const tone = statusTone(asset.status);
  const open = l => (l ? <button type="button" className="avx-linkbtn" onClick={() => onOpenAsset?.(l.id)}>{l.code}</button> : '');
  const order = L?.sales_order ? orderLink(L.sales_order.id, L.sales_order.number) : '';
  const statusRow = <Row label="Status"><span className={`avx-pill ${tone} flat`}>{statusLabel(asset.status)}</span></Row>;
  const qaRow = <Row label="QA Status"><span className={`avx-pill ${asset.qa_approved ? 'green' : 'amber'} flat`}>{asset.qa_approved ? 'Passed' : 'Pending'}</span></Row>;
  const nameRow = <EditRow label={variant === 'mockup' ? 'Mock-up Name' : 'Artwork Name'} value={titleOf(asset)} placeholder="Name this design" onSave={v => saveDetail('artwork_name', v)} />;
  const bg = alpha == null ? '' : alpha ? 'Transparent' : 'Solid';

  const facts = {
    general: <>{nameRow}<Row label="File Name">{baseName(asset.file_name)}</Row><Row label="File Type">{fileTypeOf(asset)}</Row>{statusRow}
      <Row label="File Format">{extOf(asset.file_name)}</Row><Row label="File Size">{fileSize(asset.file_size_bytes)}</Row><Row label="Artwork Size">{pixels}</Row><Row label="Resolution">{dpiText}</Row>
      <Row label="Background">{bg}</Row><Row label="Lead Name">{asset.entity_name}</Row><Row label="Added On">{added}</Row><Row label="Agent Name">{asset.sales_agent_name}</Row></>,
    fnl: <>{nameRow}<Row label="File Name">{baseName(asset.file_name)}</Row><Row label="File Type">{fileTypeOf(asset)}</Row><Row label="Format">{extOf(asset.file_name)}</Row>
      <Row label="File Size">{fileSize(asset.file_size_bytes)}</Row><Row label="Artwork Size">{pixels}</Row><Row label="Resolution">{dpiText}</Row><Row label="Background">{bg}</Row>
      <Row label="Lead Name">{asset.entity_name}</Row><Row label="Added On">{added}</Row>
      <Row label="Added By">{asset.sender_name}</Row><Row label="Linked Reference">{open(L?.reference)}</Row><Row label="Working File">{open(L?.working)}</Row><Row label="Sales Order">{order}</Row>{statusRow}</>,
    wrk: <>{nameRow}<Row label="File Name">{baseName(asset.file_name)}</Row><Row label="File Type">{fileTypeOf(asset)}</Row><Row label="Format">{extOf(asset.file_name)}</Row>
      <Row label="File Size">{fileSize(asset.file_size_bytes)}</Row><Row label="Artwork Size">{pixels}</Row><Row label="Resolution">{dpiText}</Row><Row label="Background">{bg}</Row><Row label="Lead Name">{asset.entity_name}</Row>
      <Row label="Added On">{added}</Row><Row label="Added By">{asset.sender_name}</Row><Row label="Linked Reference">{open(L?.reference)}</Row>{statusRow}</>,
    source: <>{nameRow}<Row label="File Name">{baseName(asset.file_name)}</Row><Row label="File Type">{fileTypeOf(asset)}</Row><Row label="Format">{extOf(asset.file_name)}</Row>
      <Row label="File Size">{fileSize(asset.file_size_bytes)}</Row><Row label="Artwork Size">{pixels}</Row><Row label="Resolution">{dpiText}</Row><Row label="Background">{bg}</Row><Row label="Lead Name">{asset.entity_name}</Row>
      <Row label="Added On">{added}</Row><Row label="Added By">{asset.sender_name}</Row>{statusRow}</>,
    pr: <>{nameRow}<Row label="File Name">{baseName(asset.file_name)}</Row><Row label="Format">{extOf(asset.file_name)}</Row><Row label="File Size">{fileSize(asset.file_size_bytes)}</Row>
      <Row label="Print Size">{print}</Row><Row label="Pixel Dimensions">{pixels}</Row><Row label="Resolution">{dpiText}</Row><Row label="Background">{bg}</Row>
      <Row label="Lead / Customer">{asset.entity_name}</Row><Row label="Added On">{added}</Row><Row label="Added By">{asset.sender_name}</Row>
      <Row label="Linked Artwork">{open(L?.working || L?.reference)}</Row><Row label="Sales Order">{order}</Row>{qaRow}</>,
    gangsheet: <><Row label="File Name">{baseName(asset.file_name)}</Row><Row label="Format">{extOf(asset.file_name)}</Row>
      <Row label="Sheet Size">{print}</Row><Row label="Pixel Dimensions">{pixels}</Row>
      <EditRow label="Designs" value={asset.designs != null ? String(asset.designs) : ''} placeholder="How many designs" onSave={v => saveDetail('designs', v)} />
      <EditRow label="Qty" value={asset.qty != null ? String(asset.qty) : ''} placeholder="How many pieces" onSave={v => saveDetail('qty', v)} />
      <EditRow label="Utilization" value={asset.utilization_pct != null ? String(Number(asset.utilization_pct)) : ''} display={asset.utilization_pct != null ? `${Number(asset.utilization_pct)}%` : ''} placeholder="0 to 100" onSave={v => saveDetail('utilization_pct', v)} />
      <Row label="Lead / Customer">{asset.entity_name}</Row>
      <Row label="Sales Order">{asset.so_id ? orderLink(asset.so_id, asset.so_number) : order}</Row>
      <Row label="Added By">{asset.sender_name}</Row>{qaRow}
      <Row label="Purchase Order">{asset.po_status ? <span className={`avx-pill ${/closed|shipped/i.test(asset.po_status) ? 'green' : /production|sent/i.test(asset.po_status) ? 'blue' : 'amber'} flat`}>{asset.po_status}</span> : ''}</Row></>,
    mockup: <>{nameRow}<Row label="File Name">{baseName(asset.file_name)}</Row><Row label="Format">{extOf(asset.file_name)}</Row><Row label="File Size">{fileSize(asset.file_size_bytes)}</Row>
      <Row label="Lead / Customer">{asset.entity_name}</Row>
      <EditRow label="Garment" value={asset.garment || ''} list={GARMENTS} placeholder="Tee, Hoodie…" onSave={v => saveDetail('garment', v)} />
      <EditRow label="Color" value={asset.garment_color || ''} placeholder="Black, White…" onSave={v => saveDetail('garment_color', v)} />
      <EditRow label="View" value={asset.view_side || ''} list={VIEWS} placeholder="Front, Back…" onSave={v => saveDetail('view_side', v)} />
      <Row label="Artwork Size">{print || pixels}</Row><Row label="Added On">{added}</Row><Row label="Added By">{asset.sender_name}</Row>
      <Row label="Linked Artwork">{open(L?.final)}</Row>{statusRow}</>,
  };

  const design = <button type="button" onClick={toDesign} disabled={busy}><Monitor size={18} />Open in Artwork Editor</button>;
  const download = <button type="button" className="primary" onClick={() => downloadAsset(asset).catch(e => toast.error(e.message || 'Download failed'))}><Download size={18} />Download File</button>;
  const toSalesOrder = <button type="button" onClick={() => setPicker(true)}><ShoppingCart size={18} />Move to Sales Order</button>;
  const ai = label => <button type="button" onClick={() => move('ai')} disabled={busy}><Sparkles size={18} />{label}</button>;
  const smart = label => <button type="button" onClick={() => move('smart')} disabled={busy}><WandSparkles size={18} />{label}</button>;
  const gangsheet = (label, primary) => <button type="button" className={primary ? 'primary' : undefined} onClick={() => studio.openIn(asset, STUDIO_TARGETS[2])}><Grid3X3 size={18} />{label}</button>;
  const po = (orderId, why) => <button type="button" disabled={!orderId} title={orderId ? undefined : why}
    onClick={() => orderId && window.open(`${PRINTSHOP}/purchase-orders/new?order=${orderId}`, '_blank', 'noopener,noreferrer')}><Truck size={18} />Move to Purchase Order</button>;
  const buttons = {
    general: <>{design}{ai('Move to AI Studio')}{smart('Move to Smart Studio')}{download}</>,
    source: <>{design}{ai('Move to AI Studio')}{smart('Move to Smart Studio')}{download}</>,
    fnl: <>{design}{smart('Move to Smart Studio')}{toSalesOrder}{download}</>,
    wrk: <>{design}{ai('Open in AI Studio')}
      <button type="button" disabled={busy} onClick={() => { if (window.confirm(`Mark ${baseName(asset.file_name)} as final? It moves to Ai-Gen Fnl and becomes production-ready.`)) final(); }}><ShieldCheck size={18} />Mark as Final</button>{download}</>,
    pr: <>{smart('Open in Smart Studio')}{gangsheet('Send to Gangsheet Builder', true)}{po(L?.sales_order?.id, 'This customer has no sales order to buy against yet')}{download}</>,
    mockup: <>{design}{toSalesOrder}<button type="button" onClick={() => move('output')} disabled={busy}><Archive size={18} />Move to Output Vault</button>{download}</>,
    gangsheet: <>{gangsheet('Open in Gangsheet Builder')}{po(asset.so_id, 'This gang sheet has no sales order to buy against yet')}
      <button type="button" onClick={() => downloadAsset(asset).catch(e => toast.error(e.message || 'Download failed'))}><Download size={18} />Download File</button></>,
  };

  const gone = isGone(asset.id);
  return (
    <aside className={`avx-panel ${variant}`} aria-label="Artwork details">
      <button type="button" className="avx-panel-x" onClick={onClose} aria-label="Close details"><X size={20} /></button>
      <div className="avx-stage" ref={stage}>
        {src
          ? <div className={`avx-canvas${pct ? ' zoomed' : ''}`}>
              <img src={src} alt={asset.file_name} draggable={false}
                style={pct && dims ? { width: dims.w * pct / 100, height: dims.h * pct / 100, maxWidth: 'none', maxHeight: 'none' } : undefined}
                onLoad={e => setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} />
            </div>
          : <div className="avx-stage-empty">{gone ? 'File not found in Nextcloud' : (full.isError || preview.failed || !isImageFile(asset)) ? 'Preview not available' : 'Loading preview…'}</div>}
      </div>
      <div className="avx-zoombar">
        <label className="avx-fit"><select value={zoom} onChange={e => setZoom(e.target.value)} aria-label="Zoom">
          <option value="fit">Fit</option>{ZOOMS.filter(z => z !== 'fit').map(z => <option key={z} value={z}>{z}%</option>)}</select><ChevronDown size={14} /></label>
        <span className="avx-zoomctl">
          <button type="button" onClick={() => stepZoom(-1)} aria-label="Zoom out"><ZoomOut size={18} /></button>
          <b>{pct ?? 100}%</b>
          <button type="button" onClick={() => stepZoom(1)} aria-label="Zoom in"><ZoomIn size={18} /></button>
        </span>
        <button type="button" className="avx-full" onClick={fullscreen} aria-label="Full screen"><Maximize2 size={18} /></button>
      </div>

      <dl className="avx-facts">{facts[variant]}</dl>
      <div className="avx-actions">{buttons[variant]}</div>
      {picker && <OrderPicker links={links} busy={busy} onPick={toOrder} onClose={() => setPicker(false)} />}
    </aside>
  );
}
