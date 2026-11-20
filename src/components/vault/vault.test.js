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
    calls.push({ action, params, method: init.method || 'GET', body, url: String(url) });
    const r = routes[action];
    return r ? r(params, body) : reply(404, { success: false, message: 'Unknown action' });
  });
});
const kit = () => import('./vaultKit');

describe('view queries', () => {
  it('sends the per-view parameters for a file screen', async () => {
    const { viewParams } = await import('./FileView');
    const { params, filters } = viewParams({
      view: 'fnl', q: 'tiger', entity: 'Jay', status: 'Finalized', qa: '', range: { from: '2026-01-01', to: '2026-11-20' },
      format: 'png', asc: false, page: 2, limit: 5, customer: '260101_Jaysin_Julios', folder: 'Artworks',
    });
    expect(params).toEqual({
      search: 'tiger', entity_search: 'Jay', status: 'Approved', qa: undefined, from: '2026-01-01', to: '2026-11-20', entity_key: '260101_Jaysin_Julios', folder: 'Artworks',
      category: 'fnl', format: 'png', sort: 'added_desc', page: 2, limit: 5,
    });
    expect(filters.category).toBeUndefined();
  });

  it('every file view has columns that exist and a panel variant, and none of Printshop-only facts', async () => {
    const { CFG, COLS } = await import('./FileView');
    expect(Object.keys(CFG).sort()).toEqual(['fnl', 'gangsheet', 'mockup', 'pr', 'source', 'wrk']);
    for (const cfg of Object.values(CFG)) {
      cfg.cols.forEach(c => expect(COLS[c], c).toBeDefined());
      expect(cfg.cols).not.toContain('agent');
      expect(cfg.cols).not.toContain('so');
      expect(cfg.panel).toBeTruthy();
    }
    expect(CFG.wrk.promote).toBe(true);
    expect(CFG.gangsheet.cols).toEqual(expect.arrayContaining(['designs', 'qty', 'util']));
  });

  it('reads a view from the studio\'s own Nextcloud endpoint', async () => {
    routes.view = () => reply(200, { success: true, data: { rows: [{ id: '40766', width_px: 1744 }], total: 1, page: 1, limit: 5 } });
    const { listView } = await kit();
    const r = await listView({ category: 'fnl', page: 1, limit: 5 });
    expect(r).toMatchObject({ total: 1, rows: [{ id: '40766' }] });
    expect(calls[0]).toMatchObject({ action: 'view', params: { category: 'fnl', limit: '5' } });
    expect(calls[0].url).toContain('/api/nc-vault.php?');
  });

  it('counts, references and facets come from the same endpoint', async () => {
    routes.stats = () => reply(200, { success: true, data: { total_assets: 15387, cat_fnl: 616 } });
    routes.references = () => reply(200, { success: true, data: { rows: [{ ref_id: '9', kind: 'text', reference_code: 'REF-000001' }], total: 1 } });
    const { viewStats, listReferences } = await kit();
    expect(await viewStats({ search: 'x' })).toEqual({ total_assets: 15387, cat_fnl: 616 });
    expect((await listReferences({ page: 1, limit: 5 })).rows[0]).toMatchObject({ kind: 'text', reference_code: 'REF-000001' });
    calls.forEach(c => expect(c.url).toContain('nc-vault.php'));
  });

  it('asks Printshop only for its ids (editor save-back, tasks)', async () => {
    routes.ps_ids = () => reply(200, { success: true, data: { 40766: 'a40e5519-1bf1-4048-a43c-97eec211eb10' } });
    const { printshopIds } = await kit();
    expect(await printshopIds(['40766', '40758'])).toEqual({ 40766: 'a40e5519-1bf1-4048-a43c-97eec211eb10' });
    expect(calls[0].params.ids).toBe('40766,40758');
  });
});

describe('edit, move and mark-final actions', () => {
  const id = '40766';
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
  it('passes the server\'s own error through', async () => {
    routes.details = () => reply(400, { success: false, message: 'utilization pct must be a number from 0 to 100' });
    const { saveDetails } = await kit();
    await expect(saveDetails(id, { utilization_pct: '140' })).rejects.toMatchObject({ status: 400, message: 'utilization pct must be a number from 0 to 100' });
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
  });
});
