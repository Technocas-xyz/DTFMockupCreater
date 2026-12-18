import { describe, expect, it } from 'vitest';
import {
  PATTERNS, absoluteSize, customPattern, detectGarment, fileNameForSize, fitLine, groupOf, nameForSize,
  outputSize, perSize, planSizes, stemOf, suggestBase, trimBounds, contentExtent,
  chartFromRows, sampleChartRows, sizeFromText, inchesFromCell,
} from './sizeVariance';

describe('patterns learned from the reference sizes', () => {
  it('t-shirt: length +1.00" and width +3.46" per size, as in the Gildan figures', () => {
    expect(perSize(PATTERNS.tshirt)).toEqual({ length: 1, width: 3.46 });
    expect(PATTERNS.tshirt.measuredWidthSteps).toEqual({ min: 2.76, max: 3.67 });
  });

  it('hoodie: length +1.14" and width +3.72" per size', () => {
    expect(perSize(PATTERNS.hoodie)).toEqual({ length: 1.14, width: 3.72 });
    expect(PATTERNS.hoodie.measuredWidthSteps.min).toBeCloseTo(3.72, 2);
  });

  it('reproduces the reference sizes closely', () => {
    const L = absoluteSize(PATTERNS.tshirt, 'L');
    expect(L.length).toBe(30);
    expect(L.width).toBeCloseTo(38.31, 0);       // within half an inch of the measured photo
    const h = absoluteSize(PATTERNS.hoodie, 'XL');
    expect(h.length).toBeCloseTo(34.18, 1);
    expect(h.width).toBeCloseTo(48.41, 0);
  });

  it('fits a straight line', () => {
    const f = fitLine([1, 2, 3], [3, 5, 7]);
    expect(f.slope).toBeCloseTo(2, 6);
    expect(f.intercept).toBeCloseTo(1, 6);
  });
});

describe('suggesting the base size', () => {
  it('takes the length from the pattern and the width from the image proportions', () => {
    const s = suggestBase(PATTERNS.tshirt, 'L', 38.31 / 30);
    expect(s.length).toBe(30);
    expect(s.width).toBeCloseTo(38.31, 1);
    expect(s.fromImage).toBe(true);
  });

  it('falls back to the pattern width when the image shape is not believable', () => {
    const s = suggestBase(PATTERNS.tshirt, 'L', 9);
    expect(s.fromImage).toBe(false);
    expect(s.width).toBeCloseTo(38, 0);
  });

  it('knows nothing about a size that is not on the chart', () => {
    expect(suggestBase(PATTERNS.tshirt, 'XXXL', 1.2)).toBeNull();
  });
});

describe('planning sizes from one base', () => {
  const plan = planSizes({ pattern: PATTERNS.tshirt, baseSize: 'L', baseLength: 30, baseWidth: 38.31 });
  const by = Object.fromEntries(plan.map((p) => [p.size, p]));

  it('keeps the base exactly as given', () => {
    expect(by.L).toMatchObject({ length: 30, width: 38.31, rW: 1, rL: 1, note: 'original' });
  });

  it('steps length by 1" and width by about 3.46" per size', () => {
    expect(by.XL.length).toBe(31);
    expect(by.XL.width).toBeCloseTo(38.31 + 3.46, 1);
    expect(by['5XL'].length).toBe(35);
    expect(by['5XL'].width).toBeCloseTo(38.31 + 5 * 3.46, 0);
    expect(by.S.length).toBe(28);
    expect(by.S.width).toBeCloseTo(38.31 - 2 * 3.46, 0);         // S is 4" of chart width under L
  });

  it('follows the chart for the half step between XS and S', () => {
    expect(by.S.width - by.XS.width).toBeCloseTo(0.75 * 3.46, 1);   // chart: 16.5" to 18" = 1.5" body width
    expect(by.M.width - by.S.width).toBeCloseTo(3.46, 1);
  });

  it('gives the step from the previous size in the same group', () => {
    expect(by.XS.dLength).toBeNull();
    expect(by.XL.dLength).toBe(1);
    expect(by.XL.dWidth).toBeCloseTo(3.46, 1);
    expect(by.YS.dLength).toBeNull();      // first of the youth group
  });

  it('says how far to trust each size', () => {
    expect(by.XL.note).toBe('within reference');
    expect(by.XS.note).toBe('extrapolated');
    expect(by.M.note).toBe('extrapolated');
    expect(by.YM.note).toBe('different cut');
    expect(by['2T'].note).toBe('different cut');
  });

  it('scales the image by the ratio to the base', () => {
    expect(by.XL.rL).toBeCloseTo(31 / 30, 6);
    expect(by.XL.rW).toBeCloseTo(by.XL.width / 38.31, 6);
  });

  it('anchors a hoodie on its own base, whatever size it is', () => {
    const h = planSizes({ pattern: PATTERNS.hoodie, baseSize: 'M', baseLength: 31.9, baseWidth: 40.97 });
    const row = Object.fromEntries(h.map((p) => [p.size, p]));
    expect(row.M.length).toBe(31.9);
    expect(row.L.length).toBeCloseTo(33.04, 1);
    expect(row.L.width).toBeCloseTo(44.69, 0);
    expect(row['5XL'].width).toBeCloseTo(63.3, 0);
  });

  it('uses typed-in steps for a custom garment', () => {
    const c = planSizes({ pattern: customPattern(1.5, 4), baseSize: 'L', baseLength: 30, baseWidth: 40 });
    const row = Object.fromEntries(c.map((p) => [p.size, p]));
    expect(row.XL.length).toBe(31.5);
    expect(row.XL.width).toBe(44);
    expect(row['2XL'].width).toBe(48);
  });

  it('never goes to zero or below', () => {
    const tiny = planSizes({ pattern: customPattern(50, 50), baseSize: '5XL', baseLength: 10, baseWidth: 10 });
    expect(tiny.every((p) => p.length >= 1 && p.width >= 1)).toBe(true);
  });

  it('plans nothing without a usable base', () => {
    expect(planSizes({ pattern: PATTERNS.tshirt, baseSize: 'L', baseLength: 0, baseWidth: 38 })).toEqual([]);
    expect(planSizes({ pattern: PATTERNS.tshirt, baseSize: 'nope', baseLength: 30, baseWidth: 38 })).toEqual([]);
  });

  it('groups sizes', () => {
    expect(groupOf('XL')).toBe('adult');
    expect(groupOf('YM')).toBe('youth');
    expect(groupOf('3T')).toBe('toddler');
  });
});

describe('output size', () => {
  it('keeps the uploaded pixels per inch', () => {
    expect(outputSize(2000, 1500, 1, 1)).toEqual({ w: 2000, h: 1500, capped: false });
    expect(outputSize(2000, 1500, 0.5, 0.8)).toEqual({ w: 1000, h: 1200, capped: false });
  });

  it('can give every size the same longest side', () => {
    const a = outputSize(2000, 1500, 0.5, 0.8, { mode: 'fit', longSide: 1000 });
    const b = outputSize(2000, 1500, 1.4, 1.2, { mode: 'fit', longSide: 1000 });
    expect(Math.max(a.w, a.h)).toBe(1000);
    expect(Math.max(b.w, b.h)).toBe(1000);
    expect(b.w / b.h).toBeCloseTo((2000 * 1.4) / (1500 * 1.2), 2);
  });

  it('caps very large images', () => {
    const o = outputSize(6000, 5000, 1.4, 1.2, { maxLong: 6000 });
    expect(Math.max(o.w, o.h)).toBe(6000);
    expect(o.capped).toBe(true);
  });
});

// RGBA canvas: `rect` filled with `px`, the rest `bg`.
function image(w, h, bg, rect, px) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i += 1) data.set(bg, i * 4);
  if (rect) {
    for (let y = rect.y; y < rect.y + rect.h; y += 1) {
      for (let x = rect.x; x < rect.x + rect.w; x += 1) data.set(px, (y * w + x) * 4);
    }
  }
  return data;
}

describe('trim', () => {
  it('cuts a transparent canvas down to the garment', () => {
    const d = image(20, 16, [0, 0, 0, 0], { x: 5, y: 3, w: 8, h: 6 }, [10, 20, 30, 255]);
    expect(trimBounds(d, 20, 16)).toMatchObject({ x: 5, y: 3, w: 8, h: 6, mode: 'alpha' });
  });

  it('ignores a faint shadow in the margin', () => {
    const d = image(20, 16, [0, 0, 0, 0], { x: 5, y: 3, w: 8, h: 6 }, [10, 20, 30, 255]);
    d.set([0, 0, 0, 6], (0 * 20 + 0) * 4);                       // alpha 6: below the cut-off
    d.set([0, 0, 0, 40], (15 * 20 + 19) * 4);                    // alpha 40: counts
    // The faint pixel at the top-left is skipped; the one at the bottom-right is real content.
    expect(trimBounds(d, 20, 16)).toMatchObject({ x: 5, y: 3, w: 15, h: 13, mode: 'alpha' });
  });

  it('trims an opaque image by its corner colour', () => {
    const d = image(20, 16, [250, 250, 250, 255], { x: 2, y: 4, w: 10, h: 5 }, [30, 30, 30, 255]);
    expect(trimBounds(d, 20, 16)).toMatchObject({ x: 2, y: 4, w: 10, h: 5, mode: 'color' });
  });

  it('keeps a one pixel garment', () => {
    const d = image(9, 9, [0, 0, 0, 0], { x: 4, y: 6, w: 1, h: 1 }, [1, 2, 3, 255]);
    expect(trimBounds(d, 9, 9)).toMatchObject({ x: 4, y: 6, w: 1, h: 1, mode: 'alpha' });
  });

  it('leaves an image with nothing to trim alone', () => {
    expect(trimBounds(image(8, 6, [0, 0, 0, 0]), 8, 6)).toMatchObject({ x: 0, y: 0, w: 8, h: 6, mode: 'none' });
    expect(trimBounds(image(8, 6, [90, 90, 90, 255]), 8, 6)).toMatchObject({ x: 0, y: 0, w: 8, h: 6, mode: 'none' });
  });

  it('keeps a garment that already touches every edge', () => {
    const d = image(8, 6, [0, 0, 0, 0], { x: 0, y: 0, w: 8, h: 6 }, [5, 5, 5, 255]);
    d.set([0, 0, 0, 0], 0);                                      // one clear corner so the alpha channel is in use
    expect(trimBounds(d, 8, 6)).toMatchObject({ x: 0, y: 0, w: 8, h: 6, mode: 'alpha' });
  });

  it('finds the garment inside an edge strip with a known mode and colour', () => {
    const d = image(12, 5, [0, 0, 0, 0], { x: 3, y: 1, w: 6, h: 2 }, [9, 9, 9, 255]);
    expect(contentExtent(d, 12, 5, 'alpha', [0, 0, 0])).toEqual({ x0: 3, x1: 8, y0: 1, y1: 2 });
    expect(contentExtent(image(4, 4, [0, 0, 0, 0]), 4, 4, 'alpha', [0, 0, 0])).toBeNull();
    // Colour mode uses the reference colour handed in, not the strip's own corner.
    const o = image(6, 4, [255, 255, 255, 255], { x: 0, y: 0, w: 2, h: 4 }, [20, 20, 20, 255]);
    expect(contentExtent(o, 6, 4, 'color', [255, 255, 255])).toEqual({ x0: 0, x1: 1, y0: 0, y1: 3 });
    expect(trimBounds(o, 6, 4).ref).toEqual([20, 20, 20]);
  });
});

describe('size chart from Excel', () => {
  it('learns exactly the built-in patterns from the sample sheet (same process)', () => {
    const { patterns, garments, problems } = chartFromRows(sampleChartRows(), 'sample.xlsx');
    expect(problems).toEqual([]);
    expect(garments.map((g) => [g.key, g.replaces])).toEqual([['tshirt', true], ['hoodie', true]]);
    for (const key of ['tshirt', 'hoodie']) {
      for (const f of ['lengthSlope', 'lengthIntercept', 'widthSlope', 'widthIntercept']) {
        expect(patterns[key][f]).toBeCloseTo(PATTERNS[key][f], 10);
      }
      expect(patterns[key].refSizes).toEqual(PATTERNS[key].refSizes);
      expect(patterns[key].fromFile).toBe(true);
    }
  });

  it('uses the uploaded measurements for the size plan', () => {
    // A new garment that grows 1" in length and 3" in width per size.
    const rows = [['Garment', 'Size', 'Length (in)', 'Width (in)'],
      ['Polo', 'S', 26, 36], ['', 'M', 27, 39], ['', 'L', 28, 42], ['', 'XL', 29, 45]];
    const { patterns, garments } = chartFromRows(rows);
    expect(garments[0]).toMatchObject({ key: 'x-polo', label: 'Polo', replaces: false, sizes: ['S', 'M', 'L', 'XL'], perSize: { length: 1, width: 3 } });
    // Anchored on the uploaded image's own M measurements, as for the built-in patterns.
    const plan = planSizes({ pattern: patterns['x-polo'], baseSize: 'M', baseLength: 27, baseWidth: 39 });
    const by = Object.fromEntries(plan.map((p) => [p.size, p]));
    expect([by.S.length, by.S.width]).toEqual([26, 36]);
    expect([by.XL.length, by.XL.width]).toEqual([29, 45]);
    expect([by['2XL'].length, by['2XL'].width, by['2XL'].note]).toEqual([30, 48, 'extrapolated']);
    expect(by.L.note).toBe('within reference');
  });

  it('reads sizes and inches the way people type them', () => {
    expect(['Small', 'XXL', '2X', 'x-large', 'Youth M', '3t', 'xxxl', 'Huge'].map(sizeFromText))
      .toEqual(['S', '2XL', '2XL', 'XL', 'YM', '3T', '3XL', null]);
    expect([30, '30.5', '30.5"', '30 1/2', '29,75', '31in', 'abc', ''].map(inchesFromCell))
      .toEqual([30, 30.5, 30.5, 30.5, 29.75, 31, NaN, NaN]);
  });

  it('finds the columns in any order, below a title, and reports bad rows', () => {
    const rows = [['My hoodie chart'], [],
      ['Width', 'Length', 'Size', 'Type'],
      [44.69, 33.04, 'L', 'Hoodie'], [48.41, 34.18, 'XL', ''], ['', 35, '2XL', ''], [50, 30, 'Giant', ''], [52.13, 35.32, '2XL', '']];
    const { patterns, problems, garments } = chartFromRows(rows);
    expect(garments.map((g) => g.key)).toEqual(['hoodie']);
    expect(patterns.hoodie.refSizes).toEqual(['L', 'XL', '2XL']);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/Row 6: Hoodie 2XL needs a length and a width/);
    expect(problems[1]).toMatch(/Row 7: "Giant"/);
  });

  it('leaves out a garment with only one size and explains a missing header', () => {
    const one = [['Garment', 'Size', 'Length', 'Width'], ['Tee', 'L', 30, 38], ['Hoodie', 'L', 33, 44], ['', 'XL', 34, 48]];
    const r = chartFromRows(one);
    expect(r.garments.map((g) => g.key)).toEqual(['hoodie']);
    expect(r.problems[0]).toMatch(/Tee: at least two different sizes/);
    expect(() => chartFromRows([['a', 'b'], [1, 2]])).toThrow(/header row/);
    expect(() => chartFromRows([['Size', 'Length', 'Width'], ['L', 30, 38]])).toThrow(/at least two/);
  });
});

describe('names and detection', () => {
  it('guesses the garment and size from a file name', () => {
    expect(detectGarment('White-Hoodie-Front-Medium.png')).toEqual({ type: 'hoodie', size: 'M' });
    expect(detectGarment('Gildan-Tshirt-2XL.png')).toEqual({ type: 'tshirt', size: '2XL' });
    expect(detectGarment('Tee-5X.png')).toEqual({ type: 'tshirt', size: '5XL' });
    expect(detectGarment('XL Tshirt.png')).toEqual({ type: 'tshirt', size: 'XL' });
    expect(detectGarment('photo.png')).toEqual({ type: null, size: null });
    expect(detectGarment('White-Hoodie-Front-XL1.png').size).toBeNull();
  });

  it('names each output file after its size', () => {
    expect(fileNameForSize('White-Hoodie-Front-Medium', 'M', 'L')).toBe('White-Hoodie-Front-Large.png');
    expect(fileNameForSize('White-Hoodie-Front-Medium', 'M', '2XL')).toBe('White-Hoodie-Front-2X.png');
    expect(fileNameForSize('photo', 'L', 'XL')).toBe('photo-XL.png');
    expect(fileNameForSize('My Shirt Large', 'L', 'S')).toBe('My-Shirt-Small.png');
    expect(fileNameForSize('', 'L', 'M')).toBe('garment-M.png');
  });

  it('keeps the descriptive names', () => {
    expect(nameForSize('Large Tshirt', 'L', 'XL')).toBe('XL Tshirt');
    expect(nameForSize('Basic Tee', 'L', 'XS')).toBe('Basic Tee XS');
    expect(stemOf('a.b.png')).toBe('a.b');
  });
});
