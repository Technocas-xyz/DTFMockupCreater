// Size variance for the Size Generator page.
//
// A garment laid flat has two measurements: LENGTH (collar to hem) and WIDTH
// (sleeve tip to sleeve tip), the same two numbers the Garment Manager lists as
// "Size specs". Neighbouring sizes differ by a steady amount, so given ONE size
// the others follow from a pattern. The pattern is learned here from measured
// reference sizes, against the standard size chart (src/constants/tshirtSizes.js):
//
//   dimension(size) = dimension(base) + slope x (chart(size) - chart(base))
//
// The measured steps are uneven (the Gildan tee's width steps by 2.76", 3.67",
// 3.52", 3.65", 3.39") because each photo was measured by hand, so the slope is
// a least-squares fit across all of them rather than any single step.
import { TSHIRT_SIZES, SIZE_ORDER } from '../constants/tshirtSizes.js';

export const round2 = (n) => Math.round(n * 100) / 100;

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

/** Least-squares line through (xs, ys). */
export function fitLine(xs, ys) {
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  const sxx = xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  const slope = sxx ? xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / sxx : 0;
  return { slope, intercept: my - slope * mx };
}

// ── Reference measurements the patterns are learned from (inches, laid flat) ──
// T-Shirt: Gildan adult tee, from the Garment Manager size specs.
// Hoodie:  L to 5XL from the Garment Manager. Its XS, S and M entries are left
//          out on purpose: they do not follow the steps of the sizes around them.
export const REFERENCE = {
  tshirt: {
    label: 'T-Shirt',
    source: 'Gildan adult tee, L to 5XL',
    rows: [['L', 30, 38.31], ['XL', 31, 41.07], ['2XL', 32, 44.74], ['3XL', 33, 48.26], ['4XL', 34, 51.91], ['5XL', 35, 55.3]],
  },
  hoodie: {
    label: 'Hoodie',
    source: 'Hoodie, L to 5XL',
    rows: [['L', 33.04, 44.69], ['XL', 34.18, 48.41], ['2XL', 35.32, 52.13], ['3XL', 36.46, 55.86], ['4XL', 37.6, 59.58], ['5XL', 38.75, 63.3]],
  },
};

function learn(key, ref) {
  const lengthFit = fitLine(ref.rows.map((r) => chartOf(r[0]).length), ref.rows.map((r) => r[1]));
  const widthFit = fitLine(ref.rows.map((r) => chartOf(r[0]).width), ref.rows.map((r) => r[2]));
  const steps = ref.rows.slice(1).map((r, i) => r[2] - ref.rows[i][2]);
  return {
    key,
    label: ref.label,
    source: ref.source,
    lengthSlope: lengthFit.slope,
    lengthIntercept: lengthFit.intercept,
    widthSlope: widthFit.slope,
    widthIntercept: widthFit.intercept,
    refSizes: ref.rows.map((r) => r[0]),
    measuredWidthSteps: { min: round2(Math.min(...steps)), max: round2(Math.max(...steps)) },
  };
}

export const PATTERNS = Object.fromEntries(Object.entries(REFERENCE).map(([k, v]) => [k, learn(k, v)]));

// ── Size chart from an Excel / CSV file (overrides the built-in references) ──
// Columns: Garment | Size | Length (in) | Width (in). Each garment's rows are
// fitted exactly like REFERENCE above; garments not in the file keep theirs.
export const CHART_COLUMNS = ['Garment', 'Size', 'Length (in)', 'Width (in)'];

/** The sample sheet: the built-in reference measurements, in the upload format. */
export function sampleChartRows() {
  const rows = [CHART_COLUMNS];
  for (const ref of Object.values(REFERENCE)) for (const [size, l, w] of ref.rows) rows.push([ref.label, size, l, w]);
  return rows;
}

const SIZE_ALIASES = {
  XXS: 'XS', XSMALL: 'XS', EXTRASMALL: 'XS', SMALL: 'S', SM: 'S', MEDIUM: 'M', MED: 'M', MD: 'M',
  LARGE: 'L', LG: 'L', XLARGE: 'XL', EXTRALARGE: 'XL', XXL: '2XL', '2X': '2XL', XXLARGE: '2XL',
  XXXL: '3XL', '3X': '3XL', XXXXL: '4XL', '4X': '4XL', XXXXXL: '5XL', '5X': '5XL',
  YOUTHSMALL: 'YS', YOUTHS: 'YS', YOUTHMEDIUM: 'YM', YOUTHM: 'YM', YOUTHLARGE: 'YL', YOUTHL: 'YL',
  YOUTHXL: 'YXL', YOUTHXLARGE: 'YXL', '2TODDLER': '2T', '3TODDLER': '3T', '4TODDLER': '4T', '5TODDLER': '5T',
};

/** A size as written in a sheet ("Small", "XXL", "2X", "Youth M") → chart size, or null. */
export function sizeFromText(text) {
  const t = String(text ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!t) return null;
  const s = SIZE_ALIASES[t] || t;
  return TSHIRT_SIZES[s] ? s : null;
}

/** 30, "30.5", '30.5"', "30 1/2", "30,5" → inches, or NaN. */
export function inchesFromCell(v) {
  if (typeof v === 'number') return v;
  const t = String(v ?? '').trim().replace(/(in(ch(es)?)?|["”″])$/i, '').trim().replace(',', '.');
  const frac = /^(\d+(?:\.\d+)?)?\s*(?:(\d+)\/(\d+))?$/.exec(t);
  if (!t || !frac || (!frac[1] && !frac[2])) return NaN;
  return (Number(frac[1]) || 0) + (frac[2] ? Number(frac[2]) / Number(frac[3]) : 0);
}

function garmentKey(name) {
  if (/t[\s-]?shirt|\btees?\b/i.test(name)) return 'tshirt';
  if (/hood/i.test(name)) return 'hoodie';
  return `x-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'garment'}`;
}

function findColumns(rows) {
  const find = (row, re) => row.findIndex((c) => re.test(String(c)));
  for (let r = 0; r < Math.min(rows.length, 15); r += 1) {
    const row = rows[r] || [];
    const size = find(row, /\bsize\b/i);
    const length = find(row, /length|\blen\b|height/i);
    const width = find(row, /width|chest/i);
    if (size >= 0 && length >= 0 && width >= 0) {
      return { header: r, garment: find(row, /garment|type|product|style|item/i), size, length, width };
    }
  }
  return null;
}

/**
 * Patterns from the rows of an uploaded sheet. Returns
 * { patterns: { key: pattern }, garments: [{ key, label, sizes, perSize }], problems: [text] }.
 */
export function chartFromRows(rows, sourceName = 'your file') {
  const cols = findColumns(rows);
  if (!cols) throw new Error(`No header row with ${CHART_COLUMNS.join(', ')} was found. Download the sample to see the layout.`);
  const problems = [];
  const byGarment = new Map();
  let current = '';
  for (let r = cols.header + 1; r < rows.length; r += 1) {
    const row = rows[r] || [];
    if (!row.some((c) => String(c).trim() !== '')) continue;
    const line = r + 1;
    const named = cols.garment >= 0 ? String(row[cols.garment] ?? '').trim() : '';
    if (named) current = named;
    const garment = current || 'From Excel';
    const size = sizeFromText(row[cols.size]);
    const length = inchesFromCell(row[cols.length]);
    const width = inchesFromCell(row[cols.width]);
    if (!size) { problems.push(`Row ${line}: "${row[cols.size] ?? ''}" is not a size the page knows (XS–5XL, YS–YXL, 2T–5T); skipped.`); continue; }
    if (!(length > 0) || !(width > 0)) { problems.push(`Row ${line}: ${garment} ${size} needs a length and a width in inches; skipped.`); continue; }
    if (!byGarment.has(garment)) byGarment.set(garment, new Map());
    const sizes = byGarment.get(garment);
    if (sizes.has(size)) problems.push(`Row ${line}: ${garment} ${size} is listed twice; the later row is used.`);
    sizes.set(size, [size, length, width]);
  }

  const patterns = {};
  const garments = [];
  for (const [label, sizes] of byGarment) {
    const ordered = SIZE_ORDER.filter((s) => sizes.has(s)).map((s) => sizes.get(s));
    const widths = new Set(ordered.map((r) => chartOf(r[0]).width));
    if (ordered.length < 2 || widths.size < 2) {
      problems.push(`${label}: at least two different sizes are needed to work out the variance; it was left out.`);
      continue;
    }
    const key = garmentKey(label);
    const builtIn = REFERENCE[key];
    const pattern = learn(key, {
      label: builtIn ? builtIn.label : label,
      source: `${sourceName}, ${ordered[0][0]} to ${ordered[ordered.length - 1][0]}`,
      rows: ordered,
    });
    pattern.fromFile = true;
    patterns[key] = pattern;
    garments.push({ key, label: pattern.label, sizes: ordered.map((r) => r[0]), perSize: perSize(pattern), replaces: Boolean(builtIn) });
  }
  if (!garments.length) throw new Error(problems[0] || 'No usable size rows were found in the file.');
  return { patterns, garments, problems };
}

/** Pattern with the steps typed in by the user ("per size" = one standard size step). */
export function customPattern(lengthPerSize, widthPerSize) {
  return {
    ...PATTERNS.tshirt,
    key: 'custom',
    label: 'Custom',
    source: 'your own steps',
    lengthSlope: Number(lengthPerSize) || 0,          // the chart's length step is 1" per size
    widthSlope: (Number(widthPerSize) || 0) / 2,      // the chart's body width step is 2" per size
    reference: PATTERNS.tshirt,
    measuredWidthSteps: null,
  };
}

/** What one size step adds, in inches. */
export function perSize(pattern) {
  return { length: round2(pattern.lengthSlope), width: round2(pattern.widthSlope * 2) };
}

/** The pattern's own length and width for a size (used to suggest the base). */
export function absoluteSize(pattern, size) {
  const p = pattern.reference || pattern;
  const c = chartOf(size);
  if (!c) return null;
  return {
    length: round2(p.lengthIntercept + p.lengthSlope * c.length),
    width: round2(p.widthIntercept + p.widthSlope * c.width),
  };
}

/**
 * Suggested length and width for the uploaded garment. The length comes from
 * the pattern; the width from the image's own proportions (after trimming, the
 * canvas IS the garment, so width / length is its true shape).
 */
export function suggestBase(pattern, size, aspect) {
  const abs = absoluteSize(pattern, size);
  if (!abs) return null;
  const usable = Number.isFinite(aspect) && aspect > 0.5 && aspect < 2.5;
  return { length: abs.length, width: usable ? round2(abs.length * aspect) : abs.width, fromImage: usable };
}

/**
 * Length and width of every chart size, anchored on the base. `note` says how
 * far to trust each one.
 */
export function planSizes({ pattern, baseSize, baseLength, baseWidth }) {
  const bc = chartOf(baseSize);
  if (!bc || !(baseLength > 0) || !(baseWidth > 0)) return [];
  const refSizes = (pattern.reference || pattern).refSizes;
  const refWidths = refSizes.map((s) => chartOf(s).width);
  const lo = Math.min(...refWidths);
  const hi = Math.max(...refWidths);
  const rows = CHART_SIZES.map((size) => {
    const c = chartOf(size);
    const length = round2(Math.max(1, baseLength + pattern.lengthSlope * (c.length - bc.length)));
    const width = round2(Math.max(1, baseWidth + pattern.widthSlope * (c.width - bc.width)));
    const note = size === baseSize ? 'original'
      : groupOf(size) !== groupOf(baseSize) ? 'different cut'
        : c.width >= lo && c.width <= hi ? 'within reference' : 'extrapolated';
    return { size, group: groupOf(size), length, width, rW: width / baseWidth, rL: length / baseLength, note };
  });
  const by = Object.fromEntries(rows.map((r) => [r.size, r]));
  return rows.map((r) => {
    const group = SIZE_GROUPS.find((g) => g.id === r.group);
    const prev = group && group.sizes.indexOf(r.size) > 0 ? by[group.sizes[group.sizes.indexOf(r.size) - 1]] : null;
    return { ...r, dLength: prev ? round2(r.length - prev.length) : null, dWidth: prev ? round2(r.width - prev.width) : null };
  });
}

/**
 * Output pixel size. 'keep' holds the uploaded image's pixels per inch (so a
 * bigger size is a bigger image); 'fit' gives every size the same longest side.
 * Either way no side goes over `maxLong`.
 */
export function outputSize(baseW, baseH, rW, rL, { mode = 'keep', longSide = 2000, maxLong = 6000 } = {}) {
  const w = baseW * rW;
  const h = baseH * rL;
  const long = Math.max(w, h);
  let s = mode === 'fit' ? longSide / long : 1;
  const capped = long * s > maxLong;
  if (capped) s = maxLong / long;
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)), capped };
}

// ── Trim ─────────────────────────────────────────────────────────────────────
/**
 * Bounding box of the garment inside RGBA pixel data, so the canvas can be cut
 * down to it. A transparent background is trimmed by alpha; an opaque image
 * (a JPEG, say) by its corner colour, the way Photoshop's Trim does.
 */
export function trimBounds(data, width, height, { alphaMin = 10, colorTol = 36 } = {}) {
  let alphaUsed = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 250) { alphaUsed = true; break; }
  }
  const mode = alphaUsed ? 'alpha' : 'color';
  const ref = [data[0], data[1], data[2]];
  const isContent = contentTest(data, mode, ref, { alphaMin, colorTol });
  const rowHas = (y) => {
    const base = y * width * 4;
    for (let x = 0; x < width; x += 1) if (isContent(base + x * 4)) return true;
    return false;
  };
  let top = 0;
  while (top < height && !rowHas(top)) top += 1;
  if (top === height) return { x: 0, y: 0, w: width, h: height, mode: 'none', ref };
  let bottom = height - 1;
  while (bottom > top && !rowHas(bottom)) bottom -= 1;
  const colHas = (x) => {
    for (let y = top; y <= bottom; y += 1) if (isContent((y * width + x) * 4)) return true;
    return false;
  };
  let left = 0;
  while (left < width - 1 && !colHas(left)) left += 1;
  let right = width - 1;
  while (right > left && !colHas(right)) right -= 1;
  return { x: left, y: top, w: right - left + 1, h: bottom - top + 1, mode, ref };
}

/** Pixel test used by the trim: is the RGBA pixel at byte offset i part of the garment? */
export function contentTest(data, mode, ref, { alphaMin = 10, colorTol = 36 } = {}) {
  if (mode === 'alpha') return (i) => data[i + 3] >= alphaMin;
  const [r, g, b] = ref;
  return (i) => Math.abs(data[i] - r) + Math.abs(data[i + 1] - g) + Math.abs(data[i + 2] - b) > colorTol;
}

/**
 * Where the garment is inside a strip of pixels, using a trim mode and
 * reference colour found earlier (on a small copy of a very large image).
 * Returns inclusive { x0, x1, y0, y1 } in strip coordinates, or null.
 */
export function contentExtent(data, width, height, mode, ref, opts) {
  const has = contentTest(data, mode, ref, opts);
  let x0 = width; let x1 = -1; let y0 = height; let y1 = -1;
  for (let y = 0; y < height; y += 1) {
    const base = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      if (has(base + x * 4)) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        y1 = y;
      }
    }
  }
  return x1 < 0 ? null : { x0, x1, y0, y1 };
}

// ── Names ────────────────────────────────────────────────────────────────────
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
const wordRe = (w) => new RegExp(`(^|[^A-Za-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`, 'i');

/** `text` with the size word of `fromSize` swapped for `toSize`'s, or null when it has none. */
function replaceSizeWord(text, fromSize, toSize, label) {
  const words = [...(SIZE_WORDS[fromSize] || [])].sort((a, b) => b.length - a.length);
  for (const w of words) {
    const re = wordRe(w);
    if (re.test(text)) return text.replace(re, `$1${label(toSize)}`);
  }
  return null;
}

/** "Large Tshirt" + L to XL = "XL Tshirt"; with no size word in the name, the size is appended. */
export function nameForSize(description, fromSize, toSize) {
  const text = String(description || '').trim() || 'Garment';
  const label = (s) => NAME_FOR[s] || s;
  return replaceSizeWord(text, fromSize, toSize, label) ?? `${text} ${label(toSize)}`;
}

/** A file name for `size`: the size word in the stem swapped, or "-<size>" added. */
export function fileNameForSize(stem, fromSize, toSize) {
  const base = String(stem || '').trim() || 'garment';
  const swapped = replaceSizeWord(base, fromSize, toSize, (s) => NAME_FOR[s] || s);
  return `${(swapped ?? `${base}-${toSize}`).replace(/\s+/g, '-')}.png`;
}

export const stemOf = (filename) => String(filename || '').replace(/\.[A-Za-z0-9]{1,5}$/, '');

/** Garment type and size guessed from a file name such as "White-Hoodie-Front-Medium.png". */
export function detectGarment(filename) {
  const name = stemOf(filename);
  const type = /hood|sweat|pullover/i.test(name) ? 'hoodie' : /t-?shirt|tee\b|shirt/i.test(name) ? 'tshirt' : null;
  let size = null;
  let best = 0;
  for (const [s, words] of Object.entries(SIZE_WORDS)) {
    for (const w of words) {
      if (wordRe(w).test(name) && w.length > best) { size = s; best = w.length; }
    }
  }
  return { type, size };
}
