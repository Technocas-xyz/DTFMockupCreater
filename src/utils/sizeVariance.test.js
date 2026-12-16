import { describe, expect, it } from 'vitest';
import {
  aspectMismatch, fitFamily, majority, measurementsOf, nameForSize, newestPerSize, outputPixels, planTargets,
  predictSize, sameBrand, stepSummary, suggestFamily, varianceRows,
} from './sizeVariance';

// The Gildan adult rows and the Midweight youth rows from the Garment Manager.
const ADULT = [['L', 30, 38.31], ['XL', 31, 41.07], ['2XL', 32, 44.74], ['3XL', 33, 48.26], ['4XL', 34, 51.91], ['5XL', 35, 55.3]]
  .map(([size, length, width]) => ({ size, length, width }));
const YOUTH = [['YM', 20.05, 26.03], ['YL', 21.26, 28.32], ['YXL', 22.83, 29.59]]
  .map(([size, length, width]) => ({ size, length, width }));

describe('family model', () => {
  it('finds the Gildan adult pattern: length = chart length, width = 1.726 x chart body width', () => {
    const m = fitFamily(ADULT);
    expect(m.a).toBeCloseTo(1, 4);
    expect(m.k).toBeCloseTo(1.7258, 3);
    expect(m.n).toBe(6);
  });

  it('predicts every adult size within half an inch of the measured photos', () => {
    const m = fitFamily(ADULT);
    for (const r of ADULT) {
      const p = predictSize(r.size, m);
      expect(p.length).toBeCloseTo(r.length, 2);
      expect(Math.abs(p.width - r.width)).toBeLessThan(0.5);
    }
  });

  it('fills in the missing adult sizes', () => {
    const m = fitFamily(ADULT);
    expect(predictSize('XS', m)).toEqual({ length: 27, width: 28.48 });
    expect(predictSize('S', m)).toEqual({ length: 28, width: 31.07 });
    expect(predictSize('M', m)).toEqual({ length: 29, width: 34.52 });
  });

  it('keeps the youth garment separate: it is a shorter cut than the chart', () => {
    const m = fitFamily(YOUTH);
    expect(m.a).toBeCloseTo(0.853, 2);
    expect(m.k).toBeCloseTo(1.691, 2);
    expect(predictSize('YS', m).length).toBeCloseTo(18.77, 2);
  });

  it('survives one badly measured photo (median, not mean)', () => {
    const bad = ADULT.map((r) => (r.size === '3XL' ? { ...r, width: 70 } : r));
    expect(fitFamily(bad).k).toBeCloseTo(1.73, 1);
  });

  it('returns null when no member is on the chart', () => {
    expect(fitFamily([{ size: 'XXXL', length: 30, width: 40 }])).toBeNull();
  });
});

describe('variance table', () => {
  const m = fitFamily(ADULT);
  const rows = varianceRows(ADULT, m, 0.3);

  it('reports the uneven steps between sizes', () => {
    expect(rows.map((r) => r.dWidth)).toEqual([null, 2.76, 3.67, 3.52, 3.65, 3.39]);
    expect(rows.map((r) => r.dLength)).toEqual([null, 1, 1, 1, 1, 1]);
  });

  it('flags the two photos that sit off the pattern', () => {
    expect(rows.filter((r) => r.flag).map((r) => r.size)).toEqual(['L', 'XL']);
    expect(rows[0].widthError).toBeCloseTo(0.34, 2);
    expect(rows[1].widthError).toBeCloseTo(-0.35, 2);
  });

  it('summarises the average step', () => {
    const s = stepSummary(rows);
    expect(s.widthPerSize).toBeCloseTo(3.46, 2);
    expect(s.lengthPerSize).toBe(1);
    expect(s.widthStepMin).toBe(2.76);
    expect(s.widthStepMax).toBe(3.67);
  });

  it('orders by chart, not by the order given', () => {
    const shuffled = [ADULT[3], ADULT[0], ADULT[5], ADULT[1]];
    expect(varianceRows(shuffled, m).map((r) => r.size)).toEqual(['L', 'XL', '3XL', '5XL']);
  });
});

describe('planning sizes from a base', () => {
  const m = fitFamily(ADULT);
  const base = {
    id: 'g1', size: 'L',
    bodyMapping: { shirtWidthInches: 38.31, shirtHeightInches: 30, widthInches: 13, heightInches: 14.5, topOffsetInches: 3 },
  };
  const existing = new Set(ADULT.map((r) => r.size));
  const plan = planTargets(base, m, ['XS', 'M', 'XL', '5XL'], existing);
  const by = Object.fromEntries(plan.map((p) => [p.size, p]));

  it('gives each size its modelled length and width', () => {
    expect(by.XS.bodyMapping.shirtHeightInches).toBe(27);
    expect(by.XS.bodyMapping.shirtWidthInches).toBe(28.48);
    expect(by['5XL'].bodyMapping.shirtWidthInches).toBe(55.23);
  });

  it('scales the image from the base photo\'s own measured size', () => {
    expect(by.XS.rW).toBeCloseTo(28.48 / 38.31, 3);
    expect(by.XS.rL).toBeCloseTo(27 / 30, 3);
    // The photo's proportions are kept: image aspect x (rW / rL) equals the new width / length.
    const photoAspect = 38.31 / 30;
    expect(photoAspect * (by.XS.rW / by.XS.rL)).toBeCloseTo(28.48 / 27, 3);
  });

  it('falls back to the pattern when the base has no saved measurements', () => {
    const bare = { id: 'b', size: 'L', bodyMapping: {} };
    expect(planTargets(bare, m, ['L'])[0].rW).toBe(1);
  });

  it('scales the print area with the garment', () => {
    expect(by['5XL'].bodyMapping.widthInches).toBeCloseTo(13 * (55.23 / 38.31), 2);
    expect(by['5XL'].bodyMapping.heightInches).toBeCloseTo(14.5 * (35 / 30), 2);
    expect(by['5XL'].bodyMapping.topOffsetInches).toBeCloseTo(3 * (35 / 30), 2);
  });

  it('keeps a zero top offset at zero and leaves fields it does not know alone', () => {
    const b = { ...base, bodyMapping: { ...base.bodyMapping, topOffsetInches: 0, sideOffsetInches: 1.5 } };
    const p = planTargets(b, m, ['XL'], existing)[0].bodyMapping;
    expect(p.topOffsetInches).toBe(0);
    expect(p.sideOffsetInches).toBe(1.5);
  });

  it('marks sizes the family already has, and how far a size is from the measured range', () => {
    expect(by.XL.exists).toBe(true);
    expect(by.XS.exists).toBe(false);
    expect(by.XS.confidence).toBe('extrapolated');
    expect(by.M.confidence).toBe('extrapolated');
    expect(by['5XL'].confidence).toBe('measured range');
    // Across the adult / youth / toddler line the cut itself changes.
    expect(planTargets(base, m, ['2T', 'YM'], existing).map((p) => p.confidence)).toEqual(['different cut', 'different cut']);
    // One measured size far from the target: far from base.
    const only5xl = fitFamily([ADULT[5]]);
    const b5 = { id: 'g5', size: '5XL', bodyMapping: { shirtWidthInches: 55.3, shirtHeightInches: 35 } };
    expect(planTargets(b5, only5xl, ['XS', 'L'], new Set(['5XL'])).map((p) => p.confidence)).toEqual(['far from base', 'far from base']);
  });
});

describe('image size', () => {
  it('keeps the base pixels per inch, within 400 to 1400 px', () => {
    expect(outputPixels(800, 620, 1, 1)).toEqual({ w: 800, h: 620 });
    const small = outputPixels(800, 620, 0.35, 0.52);
    expect(Math.max(small.w, small.h)).toBe(400);
    expect(small.w / small.h).toBeCloseTo((800 * 0.35) / (620 * 0.52), 1);
    const big = outputPixels(1200, 900, 1.8, 1.4);
    expect(Math.max(big.w, big.h)).toBe(1400);
  });

  it('notices when the saved size disagrees with the image', () => {
    expect(aspectMismatch(800, 620, 38.31, 30)).toBe(false);   // 1.290 vs 1.277
    expect(aspectMismatch(800, 800, 38.31, 30)).toBe(true);
    expect(aspectMismatch(0, 0, 38.31, 30)).toBe(false);
  });
});

describe('library helpers', () => {
  it('treats a one-letter brand typo as the same maker', () => {
    expect(sameBrand('Gilden', 'Gildan')).toBe(true);
    expect(sameBrand('', '')).toBe(true);
    expect(sameBrand('Gildan', '')).toBe(false);
    expect(sameBrand('Gildan', 'Bella Canvas')).toBe(false);
  });

  it('suggests the family by product, view, colour, gender and maker', () => {
    const g = (id, o) => ({ id, type: 'T-Shirt', side: 'front', colorHex: '#000000', gender: 'Unisex', brand: 'Gildan', size: 'L', ...o });
    const lib = [
      g('L', { brand: 'Gilden' }), g('XL'), g('2XL'),
      g('YM', { brand: '' }), g('back', { side: 'back' }), g('hood', { type: 'Hoodie' }), g('white', { colorHex: '#ffffff' }),
    ];
    expect(suggestFamily(lib[0], lib).map((x) => x.id)).toEqual(['L', 'XL', '2XL']);
  });

  it('keeps only the newest record of a size', () => {
    const list = [{ id: 'a', size: 'L', t: 1 }, { id: 'b', size: 'L', t: 2 }, { id: 'c', size: 'XL', t: 1 }];
    expect(newestPerSize(list, (x) => x.t).map((x) => x.id).sort()).toEqual(['b', 'c']);
  });

  it('reads measurements from a garment record', () => {
    expect(measurementsOf({ id: 'x', size: 'L', bodyMapping: { shirtHeightInches: '30', shirtWidthInches: 38.31 } }))
      .toEqual({ id: 'x', size: 'L', length: 30, width: 38.31 });
  });
});

describe('majority', () => {
  it('takes the common value, so one typo does not spread', () => {
    expect(majority(['Gilden', 'Gildan', 'Gildan', 'Gildan', '', 'Gildan'])).toBe('Gildan');
    expect(majority(['', null, undefined])).toBeNull();
    expect(majority(['A', 'B'])).toBe('A');
  });
});

describe('names', () => {
  it('swaps the size word and appends one when there is none', () => {
    expect(nameForSize('Large Tshirt', 'L', 'XL')).toBe('XL Tshirt');
    expect(nameForSize('Large Tshirt', 'L', 'S')).toBe('Small Tshirt');
    expect(nameForSize('XL Tshirt', 'XL', 'L')).toBe('Large Tshirt');
    expect(nameForSize('2X Tshirt', '2XL', 'M')).toBe('Medium Tshirt');
    expect(nameForSize('Midweight Youth T Shirt Front YXL', 'YXL', 'YM')).toBe('Midweight Youth T Shirt Front YM');
    expect(nameForSize('Basic Tee', 'L', 'XS')).toBe('Basic Tee XS');
    expect(nameForSize('', 'L', 'M')).toBe('Garment Medium');
  });
});
