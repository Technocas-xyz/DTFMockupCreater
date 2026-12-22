import { describe, expect, it } from 'vitest';
import {
  analyzeGarment, borderColor, isPrintDpi, largestComponent, rankSizesByShape, readImageDpi,
} from './garmentGeometry';
import { PATTERNS } from './sizeVariance';

// A flat tee, drawn on a W × H raster (RGBA). Body, two sleeves out to the sides, a neck notch.
function tee({ w = 200, h = 160, bg = [0, 0, 0, 0], fill = [30, 40, 60, 255], ox = 40, oy = 20, span = 120, length = 100, body = 70, armpit = 0.3, neck = 24, neckDepth = 8 } = {}) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i += 1) data.set(bg, i * 4);
  const put = (x, y, c) => data.set(c, (y * w + x) * 4);
  const left = ox + (span - body) / 2;
  const sleeveRows = Math.round(length * armpit);
  for (let y = 0; y < length; y += 1) {
    for (let x = 0; x < span; x += 1) {
      const inBody = x >= (span - body) / 2 && x < (span + body) / 2;
      const inSleeve = y < sleeveRows;
      const inNeck = y < neckDepth && Math.abs(x - span / 2) < neck / 2;
      if ((inBody || inSleeve) && !inNeck) put(ox + x, oy + y, fill);
    }
  }
  return { data, w, h, left };
}

describe('finding the garment', () => {
  it('measures a transparent flat-lay by its own pixels, not the canvas', () => {
    const t = tee();
    const g = analyzeGarment(t.data, t.w, t.h);
    expect(g.mode).toBe('alpha');
    expect(g.bbox).toEqual({ x: 40, y: 20, w: 120, h: 100 });
    expect(g.coverage).toBeLessThan(0.5);
    expect(g.others).toBe(0);
    const m = g.measures;
    expect(m).toMatchObject({ spanPx: 120, lengthPx: 100, aspect: 1.2 });
    expect(m.bodyPx).toBe(70);
    expect(m.bodyRatio).toBeCloseTo(70 / 120, 2);
    expect(m.armpit).toBeCloseTo(0.3, 1);
    expect(m.neckPx).toBe(23);                                              // columns 49 to 71 are the opening
    expect(m.neckRatio).toBeCloseTo(23 / 120, 2);
    expect(m.neckDepth).toBeCloseTo(0.08, 2);
  });

  it('ignores specks, a faint drop shadow and a watermark far from the garment', () => {
    const t = tee();
    const put = (x, y, c) => t.data.set(c, (y * t.w + x) * 4);
    put(5, 5, [255, 0, 0, 255]);                                            // a lone speck
    for (let x = 60; x < 140; x += 1) for (let y = 120; y < 130; y += 1) put(x, y, [0, 0, 0, 40]);   // soft shadow under the hem
    for (let x = 180; x < 184; x += 1) for (let y = 140; y < 143; y += 1) put(x, y, [0, 0, 0, 255]); // a small logo bit
    const g = analyzeGarment(t.data, t.w, t.h);
    expect(g.bbox).toEqual({ x: 40, y: 20, w: 120, h: 100 });
    expect(g.others).toBe(0);                                              // too small to matter
  });

  it('works on an opaque picture by its background colour, and finds the garment in a noisy JPEG-like one', () => {
    const t = tee({ bg: [248, 248, 248, 255] });
    for (let i = 0; i < t.data.length; i += 4) { const n = (i * 7) % 5; t.data[i] += n; t.data[i + 1] += n; t.data[i + 2] += n; }
    const g = analyzeGarment(t.data, t.w, t.h);
    expect(g.mode).toBe('color');
    expect(g.ref.every((v) => v >= 248 && v <= 253)).toBe(true);
    expect(g.bbox).toEqual({ x: 40, y: 20, w: 120, h: 100 });
  });

  it('keeps the largest of two garments and says there was another', () => {
    const a = tee({ w: 400, ox: 20, span: 120 });
    const b = tee({ w: 400, ox: 240, span: 100, length: 80, body: 60 });
    for (let i = 0; i < a.data.length; i += 4) if (b.data[i + 3]) a.data.set(b.data.subarray(i, i + 4), i);
    const g = analyzeGarment(a.data, a.w, a.h);
    expect(g.bbox.x).toBe(20);
    expect(g.others).toBe(1);
  });

  it('gives up on an empty picture or one with only a dot in it', () => {
    expect(analyzeGarment(new Uint8ClampedArray(50 * 50 * 4), 50, 50)).toBeNull();
    const dot = new Uint8ClampedArray(100 * 100 * 4);
    dot.set([0, 0, 0, 255], (50 * 100 + 50) * 4);
    expect(analyzeGarment(dot, 100, 100)).toBeNull();
  });

  it('sees no neckline on a back view and no sleeves on a plain panel', () => {
    const back = tee({ neck: 0, neckDepth: 0 });
    expect(analyzeGarment(back.data, back.w, back.h).measures.neckPx).toBeNull();
    const panel = tee({ span: 80, body: 80 });
    const m = analyzeGarment(panel.data, panel.w, panel.h).measures;
    expect(m.armpit).toBeNull();
    expect(m.bodyRatio).toBe(1);
  });

  it('finds the border colour from its median, not one pixel', () => {
    const data = new Uint8ClampedArray(30 * 30 * 4).fill(255);
    data.set([0, 0, 0, 255], 0);                                            // one dark corner pixel
    expect(borderColor(data, 30, 30)).toEqual([255, 255, 255]);
  });

  it('labels components correctly on a tiny mask', () => {
    const mask = Uint8Array.from([1, 1, 0, 0, 1,
                                  1, 0, 0, 0, 1,
                                  0, 0, 1, 0, 1]);
    const r = largestComponent(mask, 5, 3);
    expect(r.area).toBe(3);                                                 // the L at the top left ties the bar on the right; the first found wins
    expect(r.bbox).toEqual({ x: 0, y: 0, w: 2, h: 2 });
    expect(Array.from(r.mask)).toEqual([1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(r.others).toBe(2);                                               // the bar, and the single pixel (both at least 15% of it)
    expect(largestComponent(new Uint8Array(6), 3, 2)).toBeNull();
  });
});

describe('size from shape', () => {
  it('ranks adult sizes by how close their span-to-length ratio is', () => {
    const tshirt = PATTERNS.tshirt;
    const r = rankSizesByShape(tshirt, 38.31 / 30);                         // the Garment Manager's L
    expect(r[0].size).toBe('L');
    expect(r[0].off).toBeLessThan(0.03);
    expect(rankSizesByShape(tshirt, 55.3 / 35)[0].size).toBe('5XL');
    expect(rankSizesByShape(tshirt, 44.74 / 32)[0].size).toBe('2XL');
    expect(rankSizesByShape(tshirt, NaN)).toEqual([]);
    expect(r.every((x, i) => i === 0 || x.off >= r[i - 1].off)).toBe(true);
    expect(r.map((x) => x.size)).not.toContain('YM');                       // adult sizes only
  });
});

describe('the resolution recorded in a file', () => {
  const png = (unit, ppu) => {
    const b = new Uint8Array(8 + 25 + 21 + 12);
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const v = new DataView(b.buffer);
    v.setUint32(8, 13); b.set([0x49, 0x48, 0x44, 0x52], 12);                // IHDR
    const at = 8 + 25;
    v.setUint32(at, 9); b.set([0x70, 0x48, 0x59, 0x73], at + 4);            // pHYs
    v.setUint32(at + 8, ppu); v.setUint32(at + 12, ppu); b[at + 16] = unit;
    v.setUint32(at + 21, 0); b.set([0x49, 0x44, 0x41, 0x54], at + 25);      // IDAT
    return b;
  };
  const jpeg = (units, dx, dy) => {
    const b = new Uint8Array(20);
    b.set([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, units, 0, 0, 0, 0, 0, 0]);
    const v = new DataView(b.buffer);
    v.setUint16(14, dx); v.setUint16(16, dy);
    return b;
  };

  it('reads PNG pixels per metre and JPEG density', () => {
    expect(readImageDpi(png(1, 11811))).toEqual({ x: 300, y: 300 });      // 300 PPI = 11811 px/m
    expect(readImageDpi(png(0, 11811))).toBeNull();                        // unit unknown
    expect(readImageDpi(jpeg(1, 300, 300))).toEqual({ x: 300, y: 300 });
    expect(readImageDpi(jpeg(2, 118, 118))).toEqual({ x: 299.72, y: 299.72 });
    expect(readImageDpi(jpeg(0, 1, 1))).toBeNull();
    expect(readImageDpi(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(readImageDpi(new Uint8Array(0))).toBeNull();
  });

  it('trusts print resolutions, not screen defaults', () => {
    expect(isPrintDpi({ x: 300, y: 300 })).toBe(true);
    expect(isPrintDpi({ x: 72, y: 72 })).toBe(false);
    expect(isPrintDpi({ x: 96, y: 96 })).toBe(false);
    expect(isPrintDpi({ x: 5, y: 5 })).toBe(false);
    expect(isPrintDpi(null)).toBe(false);
  });
});
