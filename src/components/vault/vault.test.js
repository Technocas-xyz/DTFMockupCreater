import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/apiConfig', () => ({ detectApiBase: () => Promise.resolve('/api') }));

// A fake bridge: answers by `action`, records every call.
let calls = [];
let routes = {};
const reply = (status, body, type = 'application/json') => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: () => type },
  json: async () => body,
  blob: async () => new Blob([JSON.stringify(body)]),
});
beforeEach(() => {
  calls = [];
  routes = {};
  vi.resetModules();
  globalThis.fetch = vi.fn(async (url, init = {}) => {
    const u = new URL(url, 'http://studio.local');
    const action = u.searchParams.get('action');
    const params = Object.fromEntries(u.searchParams);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ action, params, method: init.method || 'GET', body });
    const r = routes[action];
    return r ? r(params, body) : reply(404, { success: false, message: `No such endpoint: GET /api/artworks/studio/vault/${action}` });
  });
});
const kit = () => import('./vaultKit');
// Printshop's staff gate answers a studio path it has no route for.
const noRoute = () => reply(401, { success: false, message: 'No token provided' });

describe('view queries', () => {
  it('sends the Printshop per-view parameters for a file screen', async () => {
    const { viewParams } = await import('./FileView');
    const { params, filters } = viewParams({
      view: 'fnl', q: 'tiger', entity: 'Jay', status: 'Finalized', qa: '', range: { from: '2026-01-01', to: '2026-11-20' },
      kind: 'customers', poStatus: '', format: 'png', asc: false, page: 2, limit: 5, customer: 'Jaysin Julios', folder: 'Artworks',
    });
    expect(params).toEqual({
      search: 'tiger', entity_search: 'Jay', status: 'Approved', qa: undefined, from: '2026-01-01', to: '2026-11-20', entity_key: 'Jaysin Julios', folder: 'Artworks',
      category: 'fnl', kind: 'customers', po_status: undefined, format: 'png', sort: 'added_desc', page: 2, limit: 5,
    });
    expect(filters.category).toBeUndefined();
  });

  it('every file view has columns that exist and a panel variant', async () => {
    const { CFG, COLS } = await import('./FileView');
    expect(Object.keys(CFG).sort()).toEqual(['fnl', 'gangsheet', 'mockup', 'pr', 'source', 'wrk']);
    for (const cfg of Object.values(CFG)) {
      cfg.cols.forEach(c => expect(COLS[c], c).toBeDefined());
      expect(cfg.panel).toBeTruthy();
    }
    expect(CFG.wrk.promote).toBe(true);
    expect(CFG.gangsheet.cols).toEqual(expect.arrayContaining(['designs', 'qty', 'util']));
  });

  it('uses the per-view route when Printshop has it', async () => {
    routes.view = () => reply(200, { success: true, data: { rows: [{ id: 'a', width_px: 3000 }], total: 1, page: 1, limit: 5 } });
    const { listView } = await kit();
    const r = await listView({ category: 'fnl', page: 1, limit: 5, kind: 'lms' });
    expect(r).toMatchObject({ total: 1, partial: false });
    expect(calls[0]).toMatchObject({ action: 'view', params: { category: 'fnl', kind: 'lms', limit: '5' } });
  });

  it('falls back to the general list, cuts the page out of 60-row pages, and asks the missing route only once', async () => {
    routes.view = noRoute;
    const all = Array.from({ length: 130 }, (_, i) => ({ id: `r${i}` }));
    routes.vault = p => { const page = Number(p.page); return reply(200, { success: true, data: { rows: all.slice((page - 1) * 60, page * 60), total: 130 } }); };
    const { listView } = await kit();
    const r = await listView({ category: 'wrk', kind: 'lms', format: 'png', page: 2, limit: 50 });
    expect(r.partial).toBe(true);
    expect(r.total).toBe(130);
    expect(r.rows.map(x => x.id)).toEqual(all.slice(50, 100).map(x => x.id));
    // Filters the general list cannot apply are not sent to it.
    const vaultCalls = calls.filter(c => c.action === 'vault');
    expect(vaultCalls.map(c => c.params.page)).toEqual(['1', '2']);
    vaultCalls.forEach(c => { expect(c.params.category).toBe('wrk'); expect(c.params.kind).toBeUndefined(); expect(c.params.format).toBeUndefined(); expect(c.params.exclude_thumbs).toBe('true'); });
    await listView({ category: 'wrk', page: 1, limit: 5 });
    expect(calls.filter(c => c.action === 'view')).toHaveLength(1);
  });

  it('counts each view without the stats route', async () => {
    routes.stats = noRoute;
    const totals = { '': 5800, reference: 10, source: 20, wrk: 30, fnl: 40, mockup: 50, pr: 60, gangsheet: 70 };
    routes.vault = p => reply(200, { success: true, data: { rows: [], total: totals[p.category || ''] } });
    const { viewStats } = await kit();
    expect(await viewStats({ search: 'x' })).toEqual({
      total_assets: 5800, cat_reference: 10, cat_source: 20, cat_wrk: 30, cat_fnl: 40, cat_mockup: 50, cat_pr: 60, cat_gangsheet: 70,
    });
  });

  it('lists reference files when Printshop has no references route', async () => {
    routes.references = noRoute;
    routes.vault = () => reply(200, { success: true, data: { rows: [{ id: 'f1', artwork_code: 'AW-JJ-0001', lifecycle_code: 'REF', source_modified_at: '2026-11-01T10:00:00Z' }], total: 1 } });
    const { listReferences } = await kit();
    const r = await listReferences({ page: 1, limit: 5, ref_type: 'text' });
    expect(r.partial).toBe(true);
    expect(r.rows[0]).toMatchObject({ kind: 'file', asset_id: 'f1', reference_code: 'AW-JJ-0001-REF', ref_type: 'image' });
    expect(calls.find(c => c.action === 'vault').params).toMatchObject({ category: 'reference' });
  });
});

describe('edit, move and mark-final actions', () => {
  const id = '0b5f2b8e-6a7c-4c1e-9a77-2a3c4d5e6f70';
  it('saves a detail with PUT and the asset id', async () => {
    routes.details = () => reply(200, { success: true, data: { utilization_pct: 82.5 } });
    const { saveDetails } = await kit();
    expect(await saveDetails(id, { utilization_pct: '82.5' })).toEqual({ utilization_pct: 82.5 });
    expect(calls[0]).toMatchObject({ action: 'details', method: 'PUT', params: { id }, body: { utilization_pct: '82.5' } });
  });
  it('marks files final with POST ids', async () => {
    routes.final = () => reply(200, { success: true, data: { updated: 2, skipped: 1 } });
    const { markFinal } = await kit();
    expect(await markFinal(['a', 'b', 'c'])).toEqual({ updated: 2, skipped: 1 });
    expect(calls[0]).toMatchObject({ action: 'final', method: 'POST', body: { ids: ['a', 'b', 'c'] } });
  });
  it('moves to a studio or a sales order', async () => {
    routes.move = (_p, b) => reply(200, { success: true, data: b.target === 'order' ? { order_number: 'SO-1001' } : { status: 'Sent to AI Studio' } });
    const { moveAsset } = await kit();
    expect(await moveAsset(id, { target: 'ai' })).toEqual({ status: 'Sent to AI Studio' });
    expect(await moveAsset(id, { target: 'order', order_id: 'o1' })).toEqual({ order_number: 'SO-1001' });
    expect(calls.map(c => c.body)).toEqual([{ target: 'ai' }, { target: 'order', order_id: 'o1' }]);
  });
  it('says plainly when Printshop has no route for a write', async () => {
    routes.final = noRoute;
    const { markFinal } = await kit();
    await expect(markFinal(['a'])).rejects.toMatchObject({ missing: true, message: 'Printshop has no studio route for "final" yet' });
  });
  it('passes a real Printshop error through', async () => {
    routes.details = () => reply(400, { success: false, message: 'utilization pct must be a number from 0 to 100' });
    const { saveDetails } = await kit();
    await expect(saveDetails(id, { utilization_pct: '140' })).rejects.toMatchObject({ missing: false, message: 'utilization pct must be a number from 0 to 100' });
  });
});

describe('files', () => {
  it('marks a 404 file once and never asks for it again', async () => {
    routes.content = () => reply(404, { success: false, message: 'Not found' });
    const { fetchAssetBlob, isGone } = await kit();
    await expect(fetchAssetBlob({ id: 'gone1' })).rejects.toThrow('File not found');
    await expect(fetchAssetBlob({ id: 'gone1' })).rejects.toThrow('File not found');
    expect(isGone('gone1')).toBe(true);
    expect(calls.filter(c => c.action === 'content')).toHaveLength(1);
  });

  it('reads size, DPI and transparency from a PNG header', async () => {
    const { readHeader } = await kit();
    const b = new Uint8Array(8 + 25 + 21);
    const v = new DataView(b.buffer);
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].forEach((x, i) => { b[i] = x; });
    v.setUint32(8, 13); v.setUint32(12, 0x49484452); v.setUint32(16, 4500); v.setUint32(20, 5400); b[24] = 8; b[25] = 6; // RGBA
    v.setUint32(33, 9); v.setUint32(37, 0x70485973); v.setUint32(41, 11811); v.setUint32(45, 11811); b[49] = 1; // 300 DPI
    expect(readHeader(b.buffer)).toEqual({ width: 4500, height: 5400, dpi: 300, alpha: true });
  });

  it('reads size and DPI from a JPEG header, with no transparency', async () => {
    const { readHeader } = await kit();
    const bytes = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00,
      0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03];
    expect(readHeader(new Uint8Array(bytes).buffer)).toEqual({ width: 800, height: 600, dpi: 72, alpha: false });
  });
});

describe('helpers match Printshop', () => {
  it('labels and codes', async () => {
    const k = await kit();
    expect(k.fileTypeOf({ lifecycle_code: 'WRK', production_ready: true })).toBe('Ai-Gen Fnl');
    expect(k.fileTypeOf({ lifecycle_code: 'MU' })).toBe('Mock-up');
    expect(k.statusLabel('Approved')).toBe('Finalized');
    expect(k.statusLabel('Mockup Ready')).toBe('Added');
    expect(k.assetCode({ asset_number: 42 })).toBe('ART-000042');
    expect(k.ratioOf(3000, 2400)).toBe('5:4');
    expect(k.printSize({ width_px: 3300, height_px: 4200, dpi: 300 })).toBe('11 × 14 in');
    expect(k.fmtDateTime(new Date(2026, 8, 18, 15, 30))).toBe('18 Sep 2026, 3:30 PM');
    expect(k.studioPagesFor(3, 20)).toEqual({ first: 1, last: 1, offset: 40, limit: 20 });
    expect(k.studioPagesFor(2, 50)).toEqual({ first: 1, last: 2, offset: 50, limit: 50 });
  });
});
