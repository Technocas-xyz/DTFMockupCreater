// Size variance model for garment records.
//
// A garment record stores two measurements per size in `bodyMapping`:
//   shirtHeightInches  the LENGTH of the garment, and
//   shirtWidthInches   the WIDTH of the garment photo (sleeve tip to sleeve tip),
// which is what the Garment Manager lists as "Size specs".
//
// Steps between neighbouring sizes are not even, because each photo was
// measured by hand: the Gildan adult widths step by 2.76", 3.67", 3.52",
// 3.65", 3.39". Against the standard size chart (src/constants/tshirtSizes.js)
// the ratio is steady, so a family of sizes is described by two numbers:
//
//   length = a × chart body length        (a = 1.00 for the Gildan adult tee)
//   width  = k × chart body width         (k ≈ 1.73: the sleeves add the rest)
//
// `a` and `k` are the medians over the sizes the library already has, so one
// badly measured photo cannot skew every size generated from it.
import { TSHIRT_SIZES, SIZE_ORDER } from '../constants/tshirtSizes.js';

export const round2 = (n) => Math.round(n * 100) / 100;

export function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!v.length) return NaN;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export const CHART_SIZES = SIZE_ORDER.filter((s) => TSHIRT_SIZES[s]);

export const SIZE_GROUPS = [
  { id: 'adult', label: 'Adult', sizes: ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL'] },
  { id: 'youth', label: 'Youth', sizes: ['YS', 'YM', 'YL', 'YXL'] },
  { id: 'toddler', label: 'Toddler', sizes: ['2T', '3T', '4T', '5T'] },
];
export const groupOf = (size) => SIZE_GROUPS.find((g) => g.sizes.includes(size))?.id || null;

export function chartOf(size) {
  const c = TSHIRT_SIZES[size];
  return c ? { length: c.bodyLength, width: c.bodyWidth } : null;
}

/** A garment record as { id, size, length, width }. */
export function measurementsOf(g) {
  return {
    id: g.id,
    size: g.size,
    length: Number(g.bodyMapping?.shirtHeightInches) || 0,
    width: Number(g.bodyMapping?.shirtWidthInches) || 0,
  };
}

/** Fit the family: { a, k, n } or null when no member can be placed on the chart. */
export function fitFamily(members) {
  const usable = members.filter((m) => chartOf(m.size) && m.length > 0 && m.width > 0);
  if (!usable.length) return null;
  return {
    a: median(usable.map((m) => m.length / chartOf(m.size).length)),
    k: median(usable.map((m) => m.width / chartOf(m.size).width)),
    n: usable.length,
  };
}

export function predictSize(size, model) {
  const c = chartOf(size);
  if (!c || !model) return null;
  return { length: round2(model.a * c.length), width: round2(model.k * c.width) };
}

/**
 * One row per size the family has, in chart order: the measurements, the step
 * from the previous size, the ratio to the chart and how far it sits from the
 * fitted model. `flag` marks a size whose width or length is off the model by
 * more than `tolerance` inches, which is how an uneven photo shows up.
 */
export function varianceRows(members, model, tolerance = 0.3) {
  const rows = members
    .filter((m) => chartOf(m.size))
    .sort((x, y) => CHART_SIZES.indexOf(x.size) - CHART_SIZES.indexOf(y.size));
  return rows.map((m, i) => {
    const chart = chartOf(m.size);
    const fit = predictSize(m.size, model);
    const prev = i > 0 ? rows[i - 1] : null;
    const gap = prev ? CHART_SIZES.indexOf(m.size) - CHART_SIZES.indexOf(prev.size) : 0;
    const widthError = fit ? round2(m.width - fit.width) : null;
    const lengthError = fit ? round2(m.length - fit.length) : null;
    return {
      ...m,
      chartLength: chart.length,
      chartWidth: chart.width,
      lengthRatio: round2(m.length / chart.length),
      widthRatio: round2(m.width / chart.width),
      modelLength: fit?.length ?? null,
      modelWidth: fit?.width ?? null,
      lengthError,
      widthError,
      dLength: prev ? round2(m.length - prev.length) : null,
      dWidth: prev ? round2(m.width - prev.width) : null,
      gap,
      flag: Boolean(fit) && (Math.abs(widthError) > tolerance || Math.abs(lengthError) > tolerance),
    };
  });
}

/** Least-squares slope of width (and length) per chart step, for the summary line. */
export function stepSummary(rows) {
  const pts = rows.filter((r) => r.width > 0).map((r) => ({ x: CHART_SIZES.indexOf(r.size), w: r.width, l: r.length }));
  if (pts.length < 2) return null;
  const mx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
  const slope = (key) => {
    const my = pts.reduce((s, p) => s + p[key], 0) / pts.length;
    const sxx = pts.reduce((s, p) => s + (p.x - mx) ** 2, 0);
    return sxx ? pts.reduce((s, p) => s + (p.x - mx) * (p[key] - my), 0) / sxx : NaN;
  };
  const steps = rows.filter((r) => r.dWidth !== null && r.gap === 1);
  return {
    widthPerSize: round2(slope('w')),
    lengthPerSize: round2(slope('l')),
    widthStepMin: steps.length ? Math.min(...steps.map((r) => r.dWidth)) : null,
    widthStepMax: steps.length ? Math.max(...steps.map((r) => r.dWidth)) : null,
  };
}

function levenshtein(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Same maker, allowing for a typo ("Gilden" / "Gildan"); two blanks match. */
export function sameBrand(a, b) {
  const x = norm(a), y = norm(b);
  if (!x && !y) return true;
  if (!x || !y) return false;
  return x === y || levenshtein(x, y) <= 2;
}

/** The garments that belong with `base`: same product and view, same maker. */
export function suggestFamily(base, library) {
  return library.filter((g) => (
    g.id === base.id || (
      (g.type || '') === (base.type || '')
      && (g.side || 'front') === (base.side || 'front')
      && String(g.colorHex || '').toLowerCase() === String(base.colorHex || '').toLowerCase()
      && (g.gender || '') === (base.gender || '')
      && sameBrand(g.brand, base.brand)
    )
  ));
}

/** The most common non-empty value (first one wins a tie), or null. */
export function majority(values) {
  const counts = new Map();
  for (const v of values) {
    const k = String(v ?? '').trim();
    if (k) counts.set(k, (counts.get(k) || 0) + 1);
  }
  let best = null;
  let n = 0;
  for (const [k, c] of counts) if (c > n) { best = k; n = c; }
  return best;
}

/** One record per size (the newest), so an old duplicate never skews the fit. */
export function newestPerSize(garments, savedAt) {
  const best = new Map();
  for (const g of garments) {
    const cur = best.get(g.size);
    if (!cur || savedAt(g) >= savedAt(cur)) best.set(g.size, g);
  }
  return [...best.values()];
}

/**
 * Everything needed to generate `targets` from `base`.
 * Image factors are relative to the base's own modelled size, so the base image
 * keeps its own proportions whatever its saved length says.
 */
export function planTargets(base, model, targets, existingSizes = new Set()) {
  const bm = base.bodyMapping || {};
  const baseFit = predictSize(base.size, model);
  if (!baseFit) return [];
  const known = CHART_SIZES.filter((s) => existingSizes.has(s)).map((s) => chartOf(s).width);
  const lo = known.length ? Math.min(...known) : chartOf(base.size).width;
  const hi = known.length ? Math.max(...known) : chartOf(base.size).width;
  // The photo shows a shirt of the base's MEASURED size, so every ratio is taken
  // against that, not against the pattern's value for the base size (the two
  // differ by up to 0.4" when the photo was measured unevenly).
  const baseW = Number(bm.shirtWidthInches) > 0 ? Number(bm.shirtWidthInches) : baseFit.width;
  const baseL = Number(bm.shirtHeightInches) > 0 ? Number(bm.shirtHeightInches) : baseFit.length;
  return targets.map((size) => {
    const fit = predictSize(size, model);
    if (!fit) return null;
    const rW = fit.width / baseW;
    const rL = fit.length / baseL;
    const cw = chartOf(size).width;
    // Youth and toddler shirts are cut differently from adult ones, so a size
    // taken across that line is only an approximation of the real garment.
    const confidence = groupOf(size) !== groupOf(base.size) ? 'different cut'
      : cw >= lo && cw <= hi ? 'measured range'
        : cw >= lo * 0.7 && cw <= hi * 1.4 ? 'extrapolated' : 'far from base';
    return {
      size,
      length: fit.length,
      width: fit.width,
      rW,
      rL,
      confidence,
      exists: existingSizes.has(size),
      bodyMapping: {
        ...bm,
        shirtWidthInches: fit.width,
        shirtHeightInches: fit.length,
        ...(bm.widthInches ? { widthInches: round2(bm.widthInches * rW) } : {}),
        ...(bm.heightInches ? { heightInches: round2(bm.heightInches * rL) } : {}),
        ...(bm.topOffsetInches !== undefined && bm.topOffsetInches !== null ? { topOffsetInches: round2(bm.topOffsetInches * rL) } : {}),
      },
    };
  }).filter(Boolean);
}

/**
 * Output pixel size: the base's pixels per inch, kept between 400 and 1400 px
 * on the long side so tiny sizes stay sharp and big ones stay light.
 */
export function outputPixels(baseW, baseH, rW, rL, { minLong = 400, maxLong = 1400 } = {}) {
  let w = baseW * rW;
  let h = baseH * rL;
  const long = Math.max(w, h);
  let s = 1;
  if (long < minLong) s = minLong / long;
  if (long * s > maxLong) s = maxLong / long;
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}

/** True when the image's own proportions disagree with its saved size by > `tol`. */
export function aspectMismatch(imgW, imgH, savedW, savedL, tol = 0.04) {
  if (!(imgW > 0 && imgH > 0 && savedW > 0 && savedL > 0)) return false;
  return Math.abs((imgW / imgH) / (savedW / savedL) - 1) > tol;
}

const SIZE_WORDS = {
  XS: ['XS', 'Extra Small'], S: ['Small', 'S'], M: ['Medium', 'M'], L: ['Large', 'L'],
  XL: ['XL', 'Extra Large'], '2XL': ['2XL', '2X', 'XXL'], '3XL': ['3XL', '3X', 'XXXL'],
  '4XL': ['4XL', '4X'], '5XL': ['5XL', '5X'],
  YS: ['YS', 'Youth Small'], YM: ['YM', 'Youth Medium'], YL: ['YL', 'Youth Large'], YXL: ['YXL', 'Youth XL'],
  '2T': ['2T'], '3T': ['3T'], '4T': ['4T'], '5T': ['5T'],
};
const NAME_FOR = {
  XS: 'XS', S: 'Small', M: 'Medium', L: 'Large', XL: 'XL', '2XL': '2X', '3XL': '3X', '4XL': '4X', '5XL': '5X',
  YS: 'YS', YM: 'YM', YL: 'YL', YXL: 'YXL', '2T': '2T', '3T': '3T', '4T': '4T', '5T': '5T',
};

/** "Large Tshirt" + L→XL = "XL Tshirt"; with no size word in the name, the size is appended. */
export function nameForSize(description, fromSize, toSize) {
  const text = String(description || '').trim() || 'Garment';
  const words = [...(SIZE_WORDS[fromSize] || [])].sort((a, b) => b.length - a.length);
  for (const w of words) {
    const re = new RegExp(`(^|[^A-Za-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`, 'i');
    if (re.test(text)) return text.replace(re, `$1${NAME_FOR[toSize] || toSize}`);
  }
  return `${text} ${NAME_FOR[toSize] || toSize}`;
}
