// Recolouring a plain garment photo to an exact colour.
//
// The garment image carries two things: the colour of the cloth and the shading
// on it (folds, shadows, highlights). Recolouring keeps the shading and swaps
// the colour: every pixel's brightness relative to the garment's own colour
// ("how much darker or lighter than flat cloth is this spot?") is applied to
// the new colour. Flat cloth therefore comes out as exactly the colour asked
// for, which is what a brand colour code needs.
//
// Everything works on RGBA byte arrays, so it runs the same in the browser
// (canvas ImageData) and in tests. Alpha is never touched.

// ── colours ──────────────────────────────────────────────────────────────────
/** "#abc", "abc", "#AABBCC" → "#aabbcc", or null. */
export function normalizeHex(value) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(value ?? '').trim());
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
  return `#${h.toLowerCase()}`;
}

export function hexToRgb(hex) {
  const h = normalizeHex(hex);
  return h ? [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)] : null;
}

export const rgbToHex = ([r, g, b]) => `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;

/** CIE Lab (D65) of an sRGB colour, for judging how far apart two colours look. */
export function rgbToLab([r, g, b]) {
  const lin = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const R = lin(r), G = lin(g), B = lin(b);
  const x = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047;
  const y = 0.2126 * R + 0.7152 * G + 0.0722 * B;
  const z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}

/** ΔE (CIE76) between two RGB colours: about 2 is the smallest difference an eye notices. */
export function colorDistance(a, b) {
  const [l1, a1, b1] = rgbToLab(a);
  const [l2, a2, b2] = rgbToLab(b);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
}

/** The colour in `colors` ([{ name, hex }]) closest to `rgb`: { color, delta }, or null. */
export function nearestColor(rgb, colors) {
  let best = null;
  for (const c of colors) {
    const v = hexToRgb(c.hex);
    if (!v) continue;
    const delta = colorDistance(rgb, v);
    if (!best || delta < best.delta) best = { color: c, delta };
  }
  return best;
}

// ── the garment's own colour ─────────────────────────────────────────────────
/**
 * The colour of the cloth: the median of the solid pixels (alpha >= alphaMin),
 * per channel. Folds and shadows balance out, and a print or label covering a
 * small part of the garment does not move it. Looks at no more than `maxSamples`
 * pixels. Returns [r, g, b] or null when nothing is solid.
 */
export function estimateBaseColor(data, { alphaMin = 250, maxSamples = 200000 } = {}) {
  const px = data.length / 4;
  const step = Math.max(1, Math.floor(px / maxSamples));
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  let n = 0;
  for (let p = 0; p < px; p += step) {
    const i = p * 4;
    if (data[i + 3] < alphaMin) continue;
    hist[0][data[i]] += 1; hist[1][data[i + 1]] += 1; hist[2][data[i + 2]] += 1;
    n += 1;
  }
  if (!n) return null;
  return hist.map((h) => {
    let seen = 0;
    for (let v = 0; v < 256; v += 1) { seen += h[v]; if (seen * 2 >= n) return v; }
    return 255;
  });
}

// ── recolouring ──────────────────────────────────────────────────────────────
const EPS = 0.02;          // keeps the ratio steady where the original is nearly black
const S_MIN = 0.25;        // a shadow is never darker than a quarter of flat cloth
const SHEEN = 0.08;        // how much a highlight can lift a very dark colour
const luma = (r, g, b) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

/**
 * Recolour RGBA pixels from the garment colour `base` to `target` (both [r, g, b]).
 * `src` and `dst` are RGBA arrays of the same length; they may be the same array.
 *
 *   shade = (brightness of this pixel + e) / (brightness of flat cloth + e)
 *   colour x shade, kept in range by scaling all three channels together (a
 *   highlight gets lighter, not a different hue). Very dark colours get a
 *   little extra sheen so a black tee still shows its folds.
 *
 * Flat cloth (shade 1) becomes exactly `target`. Fully transparent pixels are
 * copied as they are.
 */
export function recolorRGBA(src, dst, base, target) {
  const vb = luma(base[0], base[1], base[2]) + EPS;
  const t0 = target[0] / 255; const t1 = target[1] / 255; const t2 = target[2] / 255;
  const dark = 1 - luma(target[0], target[1], target[2]);
  const sheen = SHEEN * dark * dark;
  for (let i = 0; i < src.length; i += 4) {
    const a = src[i + 3];
    if (a === 0) {
      if (dst !== src) { dst[i] = src[i]; dst[i + 1] = src[i + 1]; dst[i + 2] = src[i + 2]; dst[i + 3] = 0; }
      continue;
    }
    let s = (luma(src[i], src[i + 1], src[i + 2]) + EPS) / vb;
    if (s < S_MIN) s = S_MIN;
    let r = t0 * s; let g = t1 * s; let b = t2 * s;
    if (s > 1) {
      const lift = (s - 1) * sheen;
      r += lift; g += lift; b += lift;
      const m = Math.max(r, g, b);
      if (m > 1) { r /= m; g /= m; b /= m; }
    }
    dst[i] = Math.round(r * 255);
    dst[i + 1] = Math.round(g * 255);
    dst[i + 2] = Math.round(b * 255);
    dst[i + 3] = a;
  }
  return dst;
}

/** Colours that look the same (ΔE under this) need no recolouring: the original pixels are kept. */
export const SAME_COLOR_DELTA = 2.5;
