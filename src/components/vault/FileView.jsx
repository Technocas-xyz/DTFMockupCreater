import React, { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Calendar, ChevronDown, ChevronUp, Images, RefreshCw } from './icons';
import {
  baseName, extOf, fileTypeOf, fmtDateTime, isImageFile, listView, markFinal, orderTypeLabel, printSize, ratioOf, shopNow, shownDate, statusLabel,
  statusTone, statusValue, titleOf, toIsoDate, dayShift, viewStats,
} from './vaultKit';
import {
  CategoryCards, CategoryTabs, CommandBar, FacetFilters, Pager, RowMenu, StudioPicked, Thumb, cn, refreshVault, saveCsv, studioList, toast, useLoad, useVaultLive,
} from './vaultShared';
import { PRINTSHOP, VaultPanel } from './VaultPanel';
import { PartialNote } from './PartialNote';

/**
 * The file screens, ported from Printshop's FnlView.tsx: one date bar, filters and
 * table drawn once, with what differs per view in CFG (Ai-Gen Fnl, Source, Ai-Gen
 * Wrk, PR Artworks, Mock-ups, Gangsheets).
 */
const PO_STATUSES = ['No PO', 'Draft', 'Sent', 'In Production', 'Shipped', 'Closed'];
export const CFG = {
  gangsheet: { noun: 'gangsheets', empty: 'No gang sheets found', formatLabel: 'Format', panel: 'gangsheet', qaFilter: true, poFilter: true, noKind: true, noOrderType: true,
    cols: ['so', 'agent', 'file', 'format', 'sheet', 'designs', 'qty', 'util', 'qa'], statuses: [] },
  wrk: { noun: 'files', empty: 'No working files found', formatLabel: 'File Format', panel: 'wrk', promote: true,
    cols: ['name', 'agent', 'file', 'format', 'wh', 'ratio', 'status'],
    statuses: ['Added', 'Sent to Design Studio', 'Sent to AI Studio', 'Sent to Smart Studio', 'Sent to Customer', 'Pending Approval', 'Archived'] },
  fnl: { noun: 'files', empty: 'No finals found', formatLabel: 'Format', panel: 'fnl',
    cols: ['name', 'agent', 'file', 'format', 'wh', 'ratio', 'status'],
    statuses: ['Finalized', 'Sent to Design Studio', 'Sent to Smart Studio', 'Sent to AI Studio', 'Pending Approval', 'Changes Requested', 'Archived'] },
  source: { noun: 'sources', empty: 'No source files found', formatLabel: 'File Format', panel: 'source',
    cols: ['name', 'file', 'format', 'ftype', 'status'],
    statuses: ['Added', 'Sent to Design Studio', 'Sent to AI Studio', 'Sent to Smart Studio', 'Archived'] },
  pr: { noun: 'files', empty: 'No production artworks found', formatLabel: 'Format', panel: 'pr', qaFilter: true,
    cols: ['name', 'agent', 'file', 'format', 'print', 'dpi', 'qa'], statuses: [] },
  mockup: { noun: 'mock-ups', empty: 'No mock-ups found', formatLabel: 'Format', panel: 'mockup',
    cols: ['mname', 'agent', 'file', 'format', 'garment', 'view', 'status'],
    statuses: ['Added', 'Ready to Send', 'Sent to Customer', 'Finalized', 'Sent to Design Studio', 'Archived'] },
};
const sized = a => (a.width_px && a.height_px ? `${a.width_px} × ${a.height_px} px` : '—');
export const COLS = {
  name: { head: 'Artwork Name', label: 'Artwork name', wrap: true, cell: a => titleOf(a) || '—' },
  mname: { head: 'Mock-up Name', label: 'Mock-up name', wrap: true, cell: a => titleOf(a) || '—' },
  agent: { head: 'Agent', label: 'Agent', wrap: true, cell: a => a.sales_agent_name || '—' },
  file: { head: 'File Name', label: 'File name', cls: 'c-id', cell: a => <span>{baseName(a.file_name)}</span> },
  format: { head: 'Format', label: 'Format', cell: a => extOf(a.file_name) },
  wh: { head: 'W × H', label: 'W × H', wrap: true, cell: a => sized(a) },
  ratio: { head: 'Aspect Ratio', label: 'Aspect ratio', cell: a => ratioOf(a.width_px, a.height_px) || '—' },
  ftype: { head: 'File Type', label: 'File type', cell: a => fileTypeOf(a) },
  status: { head: 'Status', label: 'Status', cell: a => <span className={cn('avx-pill', statusTone(a.status))}>{statusLabel(a.status)}</span> },
  print: { head: 'Print W × H', label: 'Print size', wrap: true, cell: a => printSize(a) || '—' },
  dpi: { head: 'Resolution', label: 'Resolution', cell: a => (a.dpi ? `${a.dpi} DPI` : '—') },
  qa: { head: 'QA Status', label: 'QA status', cell: a => <span className={cn('avx-pill', a.qa_approved ? 'green' : 'amber')}>{a.qa_approved ? 'Passed' : 'Pending'}</span> },
  garment: { head: 'Garment / Color', label: 'Garment / color', wrap: true, cell: a => [a.garment, a.garment_color].filter(Boolean).join(' / ') || '—' },
  view: { head: 'View', label: 'View', cell: a => a.view_side || '—' },
  so: { head: 'Sales Order', label: 'Sales order', cell: a => (a.so_id ? <a className="avx-linkbtn" href={`${PRINTSHOP}/orders/${a.so_id}`} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}>{a.so_number}</a> : '—') },
  sheet: { head: 'Sheet W × L', label: 'Sheet size', wrap: true, cell: a => printSize(a) || '—' },
  designs: { head: 'Designs', label: 'Designs', cell: a => (a.designs ?? '—') },
  qty: { head: 'Qty', label: 'Qty', cell: a => (a.qty ?? '—') },
  util: { head: 'Utilization', label: 'Utilization', cell: a => (a.utilization_pct != null ? `${Number(a.utilization_pct)}%` : '—') },
};
const FORMATS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'pdf', 'svg', 'psd', 'ai', 'eps', 'tif', 'tiff'];
const LAST_N = [7, 14, 30, 60, 90, 180, 365];

/** The request a file screen sends for its filters (exported for the tests). */
export function viewParams({ view, q, entity, status, qa, range, kind, poStatus, format, asc, page, limit, customer, folder }) {
  const filters = {
    search: q || undefined, entity_search: entity || undefined, status: status ? statusValue(status) : undefined, qa: qa || undefined,
    from: range.from, to: range.to, entity_key: customer || undefined, folder: folder || undefined,
  };
  return { filters, params: { ...filters, category: view, kind: kind || undefined, po_status: poStatus || undefined, format: format || undefined, sort: asc ? 'added_asc' : 'added_desc', page, limit } };
}
export function dateRange(mode, lastN, from, to, today) {
  if (mode === 'today') return { from: today, to: today };
  if (mode === 'lastn') return { from: toIsoDate(dayShift(shopNow(), lastN - 1)), to: today };
  return { from: from || undefined, to: to || undefined };
}

export function FileView({ view, category, onCategory, seed, studio }) {
  const cfg = CFG[view];
  const cols = (cfg.noOrderType ? 5 : 6) + cfg.cols.length;
  const today = toIsoDate(shopNow());
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const [entity, setEntity] = useState('');
  const [customer, setCustomer] = useState('');
  const [folder, setFolder] = useState('');
  const [format, setFormat] = useState('');
  const [status, setStatus] = useState('');
  const [qa, setQa] = useState('');
  const [poStatus, setPoStatus] = useState('');
  const [asc, setAsc] = useState(false);
  const [mode, setMode] = useState('custom');
  const [lastN, setLastN] = useState(30);
  const [from, setFrom] = useState(() => `${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(5);
  const [picked, setPicked] = useState(new Set());
  const [active, setActive] = useState(null);
  const [promoting, setPromoting] = useState(false);
  const { cursor, connected } = useVaultLive();
  useEffect(() => { const t = window.setTimeout(() => { setQ(search.trim()); setPage(1); }, 300); return () => window.clearTimeout(t); }, [search]);
  useEffect(() => { if (seed?.id) setSearch(seed.search); }, [seed?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setPicked(new Set()); setActive(null); setPage(1); }, [view]);

  const range = useMemo(() => dateRange(mode, lastN, from, to, today), [mode, lastN, from, to, today]);
  const { filters, params } = useMemo(() => viewParams({ view, q, entity, status, qa, range, kind, poStatus, format, asc, page, limit, customer, folder }),
    [view, q, entity, status, qa, range, kind, poStatus, format, asc, page, limit, customer, folder]);
  const list = useLoad(() => listView(params), [JSON.stringify(params)]);
  const stats = useLoad(() => viewStats(filters), [JSON.stringify(filters)]);
  const rows = list.data?.rows ?? [];
  const partial = Boolean(list.data?.partial);
  const total = Number(list.data?.total ?? 0);
  const pages = Math.max(1, Math.ceil(total / limit));
  const shownActive = active && (rows.find(r => r.id === active.id) || active);
  const tick = id => setPicked(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allTicked = rows.length > 0 && rows.every(r => picked.has(r.id));
  const ticked = rows.filter(r => picked.has(r.id));
  const pick = c => { onCategory(c); setPage(1); };
  const reset = () => setPage(1);
  const clear = () => { setSearch(''); setQ(''); setKind(''); setEntity(''); setCustomer(''); setFolder(''); setFormat(''); setStatus(''); setQa(''); setPoStatus(''); setMode('custom'); setFrom(`${today.slice(0, 4)}-01-01`); setTo(today); setPage(1); };
  // Sizes the server had not read yet are read in the background as rows are listed: look again a few times.
  const missing = !partial && rows.some(r => isImageFile(r) && !r.width_px);
  const [looks, setLooks] = useState(0);
  useEffect(() => { setLooks(0); }, [JSON.stringify(params)]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!missing || looks >= 3) return undefined;
    const t = window.setTimeout(() => { setLooks(n => n + 1); list.refetch(); }, 4000);
    return () => window.clearTimeout(t);
  }, [missing, looks]); // eslint-disable-line react-hooks/exhaustive-deps

  const promote = async () => {
    if (!window.confirm(`Move ${ticked.length} file${ticked.length === 1 ? '' : 's'} to Ai-Gen Fnl? They are marked final and become production-ready.`)) return;
    setPromoting(true);
    try {
      const r = await markFinal(ticked.map(t => t.id));
      if (r?.updated) toast.success(`${r.updated} file${r.updated === 1 ? '' : 's'} moved to Ai-Gen Fnl${r.skipped ? ` · ${r.skipped} skipped` : ''}`);
      else toast.error('Nothing moved: only working files can be marked final');
      setPicked(new Set()); setActive(null); refreshVault();
    } catch (e) { toast.error(e.message || 'Could not move the files'); } finally { setPromoting(false); }
  };
  const viewStudio = { ...studio, selection: ticked, onDone: () => setPicked(new Set()) };
  // Filters the general list cannot apply are switched off rather than pretending.
  const offline = partial ? 'Needs the Printshop per-view route' : undefined;

  return (
    <div className={cn('avx', shownActive && 'with-panel')}>
      <div className="avx-main">
        <CommandBar search={search} onSearch={setSearch} connected={connected} watching={cursor?.watching} studio={viewStudio}
          target={ticked[0] || shownActive} exportCsv={() => saveCsv(params, studioList)} />

        <div className="avx-daterow">
          <b>Date Range</b>
          <button type="button" className={cn('avx-chip', mode === 'today' && 'on')} onClick={() => { setMode('today'); reset(); }}>Today</button>
          <label className={cn('avx-chip avx-chip-sel', mode === 'lastn' && 'on')}>
            <select value={mode === 'lastn' ? lastN : ''} aria-label="Last N days" onChange={e => { if (e.target.value) { setLastN(Number(e.target.value)); setMode('lastn'); reset(); } }}>
              <option value="" disabled>Last N Days</option>{LAST_N.map(n => <option key={n} value={n}>Last {n} Days</option>)}</select><ChevronDown size={15} />
          </label>
          <button type="button" className={cn('avx-chip', mode === 'custom' && 'on')} onClick={() => { setMode('custom'); reset(); }}>Custom</button>
          <label className="avx-datein"><b>From</b><span><Calendar size={16} /><input type="date" value={mode === 'custom' ? from : range.from || ''} disabled={mode !== 'custom'} max={to || undefined}
            onChange={e => { setFrom(e.target.value); reset(); }} aria-label="From" /><em>{shownDate(mode === 'custom' ? from : range.from || '')}</em></span></label>
          <label className="avx-datein"><b>To</b><span><Calendar size={16} /><input type="date" value={mode === 'custom' ? to : range.to || ''} disabled={mode !== 'custom'} min={from || undefined}
            onChange={e => { setTo(e.target.value); reset(); }} aria-label="To" /><em>{shownDate(mode === 'custom' ? to : range.to || '')}</em></span></label>
        </div>

        <CategoryCards stats={stats.data || {}} category={category} onPick={pick} layout="row" />
        <CategoryTabs category={category} onPick={pick} />

        <div className="avx-filters">
          {!cfg.noKind && <label title={offline}><span>All / LMS / Customers</span><span className="avx-sel"><select value={kind} disabled={partial} onChange={e => { setKind(e.target.value); reset(); }} aria-label="All, LMS or customers">
            <option value="">All</option><option value="lms">LMS (leads)</option><option value="customers">Customers</option></select><ChevronDown size={15} /></span></label>}
          <label><span>Lead / Customer</span><input className="avx-in boxed" value={entity} onChange={e => { setEntity(e.target.value); reset(); }} placeholder="All leads & customers" /></label>
          <FacetFilters filters={{ category: view }} customer={customer} folder={folder} onCustomer={k => { setCustomer(k); setFolder(''); reset(); }} onFolder={f => { setFolder(f); reset(); }} />
          <label title={offline}><span>{cfg.formatLabel}</span><span className="avx-sel"><select value={format} disabled={partial} onChange={e => { setFormat(e.target.value); reset(); }} aria-label="Format">
            <option value="">All formats</option>{FORMATS.map(f => <option key={f} value={f}>{f.toUpperCase()}</option>)}</select><ChevronDown size={15} /></span></label>
          {cfg.qaFilter
            ? <label><span>QA Status</span><span className="avx-sel"><select value={qa} onChange={e => { setQa(e.target.value); reset(); }} aria-label="QA status">
                <option value="">All statuses</option><option value="yes">Passed</option><option value="no">Pending</option></select><ChevronDown size={15} /></span></label>
            : <label><span>Status</span><span className="avx-sel"><select value={status} onChange={e => { setStatus(e.target.value); reset(); }} aria-label="Status">
                <option value="">All statuses</option>{cfg.statuses.map(s => <option key={s}>{s}</option>)}</select><ChevronDown size={15} /></span></label>}
          {cfg.poFilter && <label title={offline}><span>PO Status</span><span className="avx-sel"><select value={poStatus} disabled={partial} onChange={e => { setPoStatus(e.target.value); reset(); }} aria-label="PO status">
            <option value="">All statuses</option>{PO_STATUSES.map(s => <option key={s}>{s}</option>)}</select><ChevronDown size={15} /></span></label>}
          <button type="button" className="avx-link" onClick={clear}><RefreshCw size={16} />Clear Filters</button>
        </div>

        {partial && <PartialNote />}

        <StudioPicked ticked={ticked} studio={viewStudio} onClear={() => setPicked(new Set())} promote={cfg.promote}>
          {cfg.promote && <button type="button" className="avx-promote" disabled={promoting} onClick={promote}><ArrowRight size={17} />Move selected to Ai-Gen Fnl</button>}
        </StudioPicked>

        <div className="avx-tablecard">
          <div className="avx-scroll">
            <table className={cn('avx-table fnl', cfg.cols.length < 7 && 'plain')}>
              <thead><tr>
                <th className="c-ck"><input type="checkbox" checked={allTicked} onChange={() => setPicked(allTicked ? new Set() : new Set(rows.map(r => r.id)))} aria-label="Select this page" /></th>
                <th><button type="button" className="avx-sort" disabled={partial} title={offline} onClick={() => { setAsc(v => !v); reset(); }} aria-label="Sort by added on">Added On {asc ? <ChevronUp size={13} /> : <ChevronDown size={13} />}</button></th>
                <th>Thumbnail</th><th>Lead / Customer</th>{!cfg.noOrderType && <th>Order Type</th>}{cfg.cols.map(k => <th key={k}>{COLS[k].head}</th>)}<th className="c-act">Action</th>
              </tr></thead>
              <tbody>
                {list.isLoading && Array.from({ length: 5 }).map((_, i) => <tr key={i} className="avx-skel"><td colSpan={cols}><span /></td></tr>)}
                {!list.isLoading && list.isError && <tr><td colSpan={cols}><div className="avx-empty"><b>Artwork data could not be loaded</b><span>{list.error?.message}</span><button type="button" onClick={() => list.refetch()}>Retry</button></div></td></tr>}
                {!list.isLoading && !list.isError && !rows.length && <tr><td colSpan={cols}><div className="avx-empty"><Images size={32} /><b>{cfg.empty}</b><span>No files match the selected filters.</span><button type="button" onClick={clear}>Clear filters</button></div></td></tr>}
                {!list.isError && rows.map(a => (
                  <tr key={a.id} className={cn(shownActive?.id === a.id && 'is-active', picked.has(a.id) && 'is-ticked')} onClick={() => setActive(a)} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') setActive(a); }}>
                    <td className="c-ck" onClick={e => e.stopPropagation()}><input type="checkbox" checked={picked.has(a.id)} onChange={() => tick(a.id)} aria-label={`Select ${a.file_name}`} /></td>
                    <td className="c-date two" data-label="Added on">{fmtDateTime(a.source_modified_at || a.created_at)}</td>
                    <td className="c-thumb"><div className="avx-thumb"><Thumb asset={a} /></div></td>
                    <td className="c-name" data-label="Customer"><strong>{a.entity_name || 'Unlinked'}</strong></td>
                    {!cfg.noOrderType && <td className="wrap" data-label="Order type">{orderTypeLabel(a.order_type)}</td>}
                    {cfg.cols.map(k => <td key={k} className={cn(COLS[k].wrap && 'wrap', COLS[k].cls)} data-label={COLS[k].label}>{COLS[k].cell(a)}</td>)}
                    <td className="c-act" onClick={e => e.stopPropagation()}><RowMenu a={a} studio={viewStudio} onOpen={setActive} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager page={page} pages={pages} total={total} limit={limit} noun={cfg.noun} onPage={setPage} onLimit={n => { setLimit(n); reset(); }} />
        </div>
      </div>
      {shownActive && <VaultPanel asset={shownActive} variant={cfg.panel} studio={viewStudio} onClose={() => setActive(null)}
        onOpenAsset={id => setActive({ id, file_name: '', status: '' })} />}
    </div>
  );
}
