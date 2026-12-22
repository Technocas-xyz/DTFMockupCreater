// What the Size Generator knows about a garment image, worked out from its pixels.
//
// The canvas of a garment photo is not the garment: there are margins, soft
// drop shadows, stray specks, sometimes a second object. So the image is looked
// at as a shape. The garment is the largest connected area that is not
// background, and its measurements (length, sleeve span, body width, neckline)
// come from that area alone. Everything here works on RGBA arrays, so it runs
// in the browser on a small copy of the image and in tests.
import { CHART_SIZES, absoluteSize, groupOf } from './sizeVariance.js';

const ALPHA_CORE = 64;        // below this a pixel is shadow or haze, not cloth
export const GARMENT_ALPHA = ALPHA_CORE;
const OTHER_SHARE = 0.15;     // another object this big (against the garment) is worth a warning
const MIN_COVERAGE = 0.004;   // a "garment" smaller than this share of the picture is not one

/** The background colour of an opaque picture: the median of its outer ring of pixels. */
export function borderColor(data, w, h) {
  const rs = []; const gs = []; const bs = [];
  const take = (x, y) => { const i = (y * w + x) * 4; rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]); };
  const stepX = Math.max(1, Math.floor(w / 200));
  const stepY = Math.max(1, Math.floor(h / 200));
  for (let x = 0; x < w; x += stepX) { take(x, 0); take(x, h - 1); }
  for (let y = 0; y < h; y += stepY) { take(0, y); take(w - 1, y); }
  const med = (a) => { a.sort((p, q) => p - q); return a[a.length >> 1]; };
  return [med(rs), med(gs), med(bs)];
}

/** Connected areas of a mask (4-neighbours). Returns the biggest one and how many other big ones there are. */
export function largestComponent(mask, w, h) {
  const label = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  const areas = [0];
  const boxes = [null];
  let count = 0;
  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || label[start]) continue;
    count += 1;
    let sp = 0; let area = 0;
    let x0 = w; let y0 = h; let x1 = -1; let y1 = -1;
    stack[sp++] = start; label[start] = count;
    while (sp) {
      const p = stack[--sp];
      area += 1;
      const x = p % w; const y = (p - x) / w;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x > 0 && mask[p - 1] && !label[p - 1]) { label[p - 1] = count; stack[sp++] = p - 1; }
      if (x < w - 1 && mask[p + 1] && !label[p + 1]) { label[p + 1] = count; stack[sp++] = p + 1; }
      if (y > 0 && mask[p - w] && !label[p - w]) { label[p - w] = count; stack[sp++] = p - w; }
      if (y < h - 1 && mask[p + w] && !label[p + w]) { label[p + w] = count; stack[sp++] = p + w; }
    }
    areas.push(area);
    boxes.push({ x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 });
  }
  if (!count) return null;
  let best = 1;
  for (let c = 2; c <= count; c += 1) if (areas[c] > areas[best]) best = c;
  const out = new Uint8Array(w * h);
  for (let p = 0; p < label.length; p += 1) if (label[p] === best) out[p] = 1;
  let others = 0;
  for (let c = 1; c <= count; c += 1) if (c !== best && areas[c] >= areas[best] * OTHER_SHARE) others += 1;
  return { mask: out, area: areas[best], bbox: boxes[best], others };
}

const median = (a) => { const s = [...a].sort((p, q) => p - q); return s[s.length >> 1]; };

/**
 * Length, sleeve span, body width, armpit and neckline of the garment in `mask`
 * (a w × h mask holding just the garment), all in the mask's own pixels.
 *
 *   spanPx    widest row: sleeve tip to sleeve tip (the garment's "width")
 *   lengthPx  top of the collar to the hem
 *   bodyPx    width of the body below the sleeves
 *   armpit    how far down the sleeves end, as a share of the length (null: no sleeves out)
 *   neckPx    the gap between the shoulders at the neckline (null: no opening seen, e.g. a back view)
 */
export function measureGarment(mask, w, h, box) {
  const { x: bx, y: by, w: bw, h: bh } = box;
  const ext = new Int32Array(bh);
  const rows = [];
  for (let yy = 0; yy < bh; yy += 1) {
    const row = (by + yy) * w;
    let l = -1; let r = -1;
    for (let x = bx; x < bx + bw; x += 1) { if (mask[row + x]) { if (l < 0) l = x; r = x; } }
    ext[yy] = l < 0 ? 0 : r - l + 1;
    rows.push([l, r]);
  }
  const lo = Math.floor(bh * 0.62); const hi = Math.max(lo + 1, Math.floor(bh * 0.9));
  const bodyPx = median(Array.from(ext.subarray(lo, hi)));

  let armpit = null;
  if (bodyPx < bw * 0.92) {
    let widest = 0;
    for (let yy = 1; yy < bh; yy += 1) if (ext[yy] > ext[widest]) widest = yy;
    for (let yy = widest; yy < bh; yy += 1) { if (ext[yy] <= bodyPx * 1.1) { armpit = yy / bh; break; } }
  }

  let neckPx = 0; let neckRows = 0;
  const top = Math.max(1, Math.floor(bh * 0.2));
  for (let yy = 0; yy < top; yy += 1) {
    const [l, r] = rows[yy];
    if (l < 0) continue;
    const row = (by + yy) * w;
    let gap = 0; let widest = 0;
    for (let x = l; x <= r; x += 1) { if (mask[row + x]) { widest = Math.max(widest, gap); gap = 0; } else gap += 1; }
    if (widest >= bw * 0.05) { neckRows += 1; neckPx = Math.max(neckPx, widest); }
  }
  const round = (v) => Math.round(v * 1000) / 1000;
  return {
    spanPx: bw, lengthPx: bh, aspect: round(bw / bh),
    bodyPx, bodyRatio: round(bodyPx / bw),
    armpit: armpit === null ? null : round(armpit),
    neckPx: neckPx || null, neckRatio: neckPx ? round(neckPx / bw) : null, neckDepth: neckPx ? round(neckRows / bh) : null,
  };
}

/**
 * Find the garment in a (small copy of a) picture. Returns null when there is no
 * garment to find, otherwise:
 *   mode      'alpha' (transparent background) or 'color' (opaque: told apart by its background colour)
 *   ref       the background colour (colour mode)
 *   bbox      the garment's box, in this picture's pixels
 *   coverage  share of the picture the garment covers
 *   others    other objects of a notable size (two garments in one photo, say)
 *   measures  see measureGarment
 */
export function analyzeGarment(data, w, h, { colorTol = 36 } = {}) {
  let alphaUsed = false;
  for (let i = 3; i < data.length; i += 4) { if (data[i] < 250) { alphaUsed = true; break; } }
  const mode = alphaUsed ? 'alpha' : 'color';
  const ref = alphaUsed ? null : borderColor(data, w, h);
  const mask = new Uint8Array(w * h);
  for (let p = 0, i = 0; p < mask.length; p += 1, i += 4) {
    mask[p] = alphaUsed
      ? (data[i + 3] >= ALPHA_CORE ? 1 : 0)
      : (Math.abs(data[i] - ref[0]) + Math.abs(data[i + 1] - ref[1]) + Math.abs(data[i + 2] - ref[2]) > colorTol ? 1 : 0);
  }
  const found = largestComponent(mask, w, h);
  if (!found || found.area < w * h * MIN_COVERAGE) return null;
  return {
    mode, ref, bbox: found.bbox, mask: found.mask, area: found.area,
    coverage: found.area / (w * h), others: found.others,
    measures: measureGarment(found.mask, w, h, found.bbox),
  };
}

/**
 * Which standard size a garment's proportions look like. The sleeve span grows
 * faster than the length from size to size, so span ÷ length rises with size.
 * Returns the adult sizes ranked by how close their pattern ratio is to
 * `aspect`: { size, ratio, off } with `off` the relative difference.
 */
export function rankSizesByShape(pattern, aspect, sizes = CHART_SIZES.filter((s) => groupOf(s) === 'adult')) {
  if (!(aspect > 0)) return [];
  return sizes
    .map((size) => { const a = absoluteSize(pattern, size); return a && { size, ratio: a.width / a.length }; })
    .filter(Boolean)
    .map((r) => ({ ...r, off: Math.abs(aspect / r.ratio - 1) }))
    .sort((a, b) => a.off - b.off);
}

// ── the file's own resolution ────────────────────────────────────────────────
/**
 * Pixels per inch recorded in a PNG (pHYs) or JPEG (JFIF) file, from its first
 * bytes: { x, y } or null. Many files carry 72 or 96, a screen default that says
 * nothing about print size; the caller decides what to trust.
 */
export function readImageDpi(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = bytes.length;
  const round = (x) => Math.round(x * 100) / 100;
  if (n > 8 && v.getUint32(0) === 0x89504e47) {
    let at = 8;
    while (at + 12 <= n) {
      const len = v.getUint32(at);
      const type = v.getUint32(at + 4);
      if (type === 0x70485973 && at + 17 <= n) {                           // pHYs
        const unit = bytes[at + 16];
        if (unit !== 1) return null;
        return { x: round(v.getUint32(at + 8) * 0.0254), y: round(v.getUint32(at + 12) * 0.0254) };
      }
      if (type === 0x49444154 || type === 0x49454e44) return null;        // IDAT / IEND: pHYs must come before
      at += 12 + len;
    }
    return null;
  }
  if (n > 4 && v.getUint16(0) === 0xffd8) {
    let at = 2;
    while (at + 4 <= n && bytes[at] === 0xff) {
      const marker = bytes[at + 1];
      const len = v.getUint16(at + 2);
      if (marker === 0xe0 && at + 16 <= n && bytes[at + 4] === 0x4a && bytes[at + 5] === 0x46) {   // "JF"IF
        const units = bytes[at + 11];
        const dx = v.getUint16(at + 12); const dy = v.getUint16(at + 14);
        if (units === 1 && dx > 0 && dy > 0) return { x: dx, y: dy };
        if (units === 2 && dx > 0 && dy > 0) return { x: round(dx * 2.54), y: round(dy * 2.54) };
        return null;
      }
      if (marker === 0xda) return null;                                   // start of the picture data
      at += 2 + len;
    }
  }
  return null;
}

/** A resolution worth trusting for sizing: present, and not a screen default. */
export const isPrintDpi = (dpi) => Boolean(dpi) && ![72, 96].includes(Math.round(dpi.x)) && dpi.x >= 30 && dpi.x <= 1200;
