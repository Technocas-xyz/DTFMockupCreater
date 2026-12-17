import { describe, expect, it } from 'vitest';
import { layoutWithStrips, stripPlacements, stripPositions } from './gangStrips';
import { packSheets } from './packingStrategies';

const art = (id, w = 4, h = 3) => ({ id, widthInches: w, heightInches: h, repetitions: 1, dataUrl: `a${id}` });
const strip = (id, extra) => ({ id, dataUrl: `s${id}`, widthInches: 22, heightInches: 1, ...extra });

// The page's own layout, reduced to what matters here: the shared engine.
const packGroup = (arts, margins) => {
  const items = [];
  for (const a of arts) for (let i = 0; i < a.repetitions; i += 1) items.push({ artworkId: a.id, w: a.widthInches, h: a.heightInches, dataUrl: a.dataUrl });
  return packSheets(items, 22, 0.5, 0.5, margins, 108);
};
const opts = (over = {}) => ({ sheetWidth: 22, vGap: 0.5, margins: { top: 0, bottom: 0, left: 0, right: 0 }, maxHeight: 108, packGroup, ...over });
const ids = (sheet) => sheet.items.map((i) => (i.isStrip ? `S${i.stripId}` : i.artworkId));

describe('strip positions', () => {
  it('places a strip after a given image, clamped to the list', () => {
    expect(stripPositions({ after: 5 }, 10)).toEqual([5]);
    expect(stripPositions({ after: 50 }, 10)).toEqual([10]);
    expect(stripPositions({ after: -3 }, 10)).toEqual([0]);
  });

  it('repeats a strip after every N images, not after the last one', () => {
    expect(stripPositions({ every: 5 }, 15)).toEqual([5, 10]);
    expect(stripPositions({ every: 5 }, 16)).toEqual([5, 10, 15]);
    expect(stripPositions({ every: 5 }, 4)).toEqual([]);
  });

  it('orders placements down the roll, strips at one spot in the order they were added', () => {
    const p = stripPlacements([strip(1, { after: 5 }), strip(2, { after: 2 }), strip(3, { after: 5 })], 10);
    expect(p.map((x) => [x.at, x.strip.id])).toEqual([[2, 2], [5, 1], [5, 3]]);
  });
});

describe('layout with strips', () => {
  it('stacks group, strip, group in that order, each group packed by the engine', () => {
    const arts = Array.from({ length: 10 }, (_, i) => art(i + 1));
    const r = layoutWithStrips(arts, [strip(1, { after: 5 })], opts());
    expect(r.totalSheets).toBe(1);
    const sheet = r.sheets[0];
    const s = sheet.items.find((i) => i.isStrip);
    const above = sheet.items.filter((i) => !i.isStrip && i.y < s.y);
    const below = sheet.items.filter((i) => !i.isStrip && i.y > s.y);
    expect(above.map((i) => i.artworkId).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(below.map((i) => i.artworkId).sort((a, b) => a - b)).toEqual([6, 7, 8, 9, 10]);
    // Nothing from the first group reaches into the strip, and the strip is one gap below it.
    const groupBottom = Math.max(...above.map((i) => i.y + i.h));
    expect(s.y).toBeCloseTo(groupBottom + 0.5);
    expect(Math.min(...below.map((i) => i.y))).toBeCloseTo(s.y + s.h + 0.5);
    expect(s).toMatchObject({ x: 0, w: 22, h: 1, dataUrl: 's1' });
  });

  it('packs each group exactly as the engine packs it alone', () => {
    const arts = [art(1, 6, 4), art(2, 3, 9), art(3, 10, 2), art(4, 5, 5)];
    const alone = packGroup(arts.slice(0, 2), { top: 0, bottom: 0, left: 0, right: 0 }).sheets[0];
    const r = layoutWithStrips(arts, [strip(1, { after: 2 })], opts());
    const first = r.sheets[0].items.filter((i) => i.artworkId === 1 || i.artworkId === 2);
    expect(first.map(({ x, y, w, h }) => ({ x, y, w, h }))).toEqual(alone.items.map(({ x, y, w, h }) => ({ x, y, w, h })));
  });

  it('repeats a strip after every N images', () => {
    const arts = Array.from({ length: 12 }, (_, i) => art(i + 1, 10, 2));
    const r = layoutWithStrips(arts, [strip(7, { every: 4 })], opts());
    expect(r.sheets[0].items.filter((i) => i.isStrip)).toHaveLength(2);
  });

  it('centres a strip and fits it inside the side margins', () => {
    const m = { top: 1, bottom: 2, left: 1, right: 1 };
    const r = layoutWithStrips([art(1)], [strip(1, { after: 0, widthInches: 30, heightInches: 3 }), strip(2, { after: 1, widthInches: 10, heightInches: 1 })], opts({ margins: m }));
    const [wide, narrow] = r.sheets[0].items.filter((i) => i.isStrip);
    expect(wide.w).toBeCloseTo(20); expect(wide.h).toBeCloseTo(2); expect(wide.x).toBeCloseTo(1);   // scaled down to the 20" between margins
    expect(narrow.x).toBeCloseTo(6);                                                                   // (20 - 10) / 2 + 1
    expect(wide.y).toBeCloseTo(1);                                                                     // top margin once
    const bottom = Math.max(...r.sheets[0].items.map((i) => i.y + i.h));
    expect(r.sheets[0].totalHeight).toBeCloseTo(bottom + 2);                                           // bottom margin once
  });

  it('carries on on a new sheet past the maximum height', () => {
    const arts = Array.from({ length: 4 }, (_, i) => art(i + 1, 21, 30));
    const r = layoutWithStrips(arts, [strip(1, { every: 2 })], opts());
    expect(r.totalSheets).toBe(2);
    r.sheets.forEach((s) => expect(s.totalHeight).toBeLessThanOrEqual(108));
    expect(ids(r.sheets[0])).toContain('S1');
    expect(r.sheets.flatMap((s) => s.items).filter((i) => !i.isStrip)).toHaveLength(4);
  });

  it('repeats a strip at the top of every following sheet when asked to', () => {
    const arts = Array.from({ length: 7 }, (_, i) => art(i + 1, 21, 30));
    const once = layoutWithStrips(arts, [strip(1, { after: 0 })], opts());
    expect(once.totalSheets).toBeGreaterThan(1);
    expect(once.sheets.slice(1).every((s) => !s.items.some((i) => i.isStrip))).toBe(true);   // default: first sheet only

    const r = layoutWithStrips(arts, [strip(1, { after: 0, repeatNext: true })], opts());
    expect(r.totalSheets).toBeGreaterThan(1);
    for (const s of r.sheets) {
      const top = s.items.reduce((a, b) => (a.y <= b.y ? a : b));
      expect(top).toMatchObject({ isStrip: true, stripId: 1, y: 0 });                           // strip first on every sheet
      expect(s.items.filter((i) => i.isStrip)).toHaveLength(1);                                // and only once
      expect(s.totalHeight).toBeLessThanOrEqual(108 + 1e-9);                                   // still within the max height
      const art1 = s.items.filter((i) => !i.isStrip);
      expect(Math.min(...art1.map((i) => i.y))).toBeCloseTo(1.5);                              // one gap below the strip
    }
    expect(r.sheets.flatMap((s) => s.items).filter((i) => !i.isStrip)).toHaveLength(7);
  });

  it('repeats a mid-list strip only at the top of later sheets, keeping its own place too', () => {
    const arts = Array.from({ length: 6 }, (_, i) => art(i + 1, 21, 30));
    const r = layoutWithStrips(arts, [strip(2, { after: 2, repeatNext: true, heightInches: 2 })], opts());
    const first = r.sheets[0];
    expect(first.items.find((i) => i.isStrip).y).toBeGreaterThan(0);                           // at its place, not the top
    for (const s of r.sheets.slice(1)) expect(s.items.reduce((a, b) => (a.y <= b.y ? a : b)).isStrip).toBe(true);
    r.sheets.forEach((s) => expect(s.totalHeight).toBeLessThanOrEqual(108 + 1e-9));
  });

  it('works with strips only, and with no artworks before a strip', () => {
    const r = layoutWithStrips([], [strip(1, { after: 0 })], opts());
    expect(r.totalSheets).toBe(1);
    expect(r.sheets[0].items).toHaveLength(1);
    expect(r.sheets[0].totalHeight).toBeCloseTo(1);
  });
});
