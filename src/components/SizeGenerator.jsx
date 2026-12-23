import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import './SizeGenerator.css';
import {
  PATTERNS, SIZE_GROUPS, customPattern, detectGarment, fileNameForSize, outputSize, perSize,
  planSizes, round2, stemOf, suggestBase, trimBounds, contentExtent,
  CHART_COLUMNS, chartFromRows, sampleChartRows,
} from '../utils/sizeVariance';
import { zipParts } from '../utils/zip';
import { readCsv, readXlsx, writeXlsx } from '../utils/xlsx';
import {
  GARMENT_ALPHA, analyzeGarment, isPrintDpi, rankSizesByShape, readImageDpi,
} from '../utils/garmentGeometry';
import {
  SAME_COLOR_DELTA, colorDistance, estimateBaseColor, hexToRgb, nearestColor, recolorRGBA, rgbToHex,
} from '../utils/recolor';
import {
  activePalette, fileSafe, findColorInName, loadState, reducePalettes, saveState, stemForColor, tickedColors,
} from '../utils/brandPalettes';
import SizeGeneratorColors from './SizeGeneratorColors';
import SizeGeneratorGeometry from './SizeGeneratorGeometry';

// An uploaded size chart is kept in this browser until it is removed.
const CHART_KEY = 'sizegen.sizeChart.v1';
function loadChart() {
  try {
    const c = JSON.parse(localStorage.getItem(CHART_KEY) || 'null');
    return c && c.patterns && c.garments ? c : null;
  } catch { return null; }
}

// ── Size Generator ──────────────────────────────────────────────────────────
// One garment image in, the other sizes out. Everything happens in the browser:
// nothing is uploaded and nothing is saved to the Garment Manager.
//
//  1. The image is trimmed to the garment, so its canvas IS the garment and
//     width ÷ length is its true shape.
//  2. The length and width of every size are suggested from the size pattern
//     (utils/sizeVariance.js), anchored on the uploaded garment.
//  3. The sizes you tick are drawn at their own length and width, each trimmed
//     to the garment, and offered as PNGs (one by one, or all in a ZIP).

const MAX_SOURCE_MP = 400;   // what the browser is asked to open at all
const DIRECT_MP = 40;        // up to this, the trim reads every pixel in one go
const DETECT_LONG = 2048;    // above it, the trim box is found on a copy this size first
const ANALYZE_LONG = 768;    // the garment's shape is analysed on a copy this size
const WORK_LONG = 8000;      // longest side kept after trimming (outputs are capped at 6000)
const PROXY_LONG = 480;
const THUMB_LONG = 150;
const COLOR_THUMB = 88;      // colour chips show the garment this big
const MAX_FILES = 150;       // sizes × colours made in one go (every file is kept in memory until downloaded)

const fmt = (n, d = 2) => (n === null || n === undefined || Number.isNaN(n) ? '—' : Number(n).toFixed(d));
const signed = (n) => (n === null || n === undefined ? '—' : `${n > 0 ? '+' : ''}${fmt(n)}`);
const kb = (bytes) => (bytes > 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
const dimsOf = (s) => ({ w: s.naturalWidth || s.width, h: s.naturalHeight || s.height });
const luminanceOf = ([r, g, b]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
const NOTE_HELP = {
  original: 'The size of the image you uploaded, only trimmed.',
  'within reference': 'Between the measured sizes this pattern was learned from: the most reliable.',
  extrapolated: 'Outside the measured sizes: worked out by continuing the pattern, so less certain.',
  'different cut': 'A different group (adult, youth, toddler) from the image, cut differently: approximate.',
};

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('That file could not be read as an image'));
    img.src = url;
  });
}

// Resize to exactly w × h. Big reductions go down in halves, so seams and
// stitching are averaged rather than skipped.
function renderResized(src, w, h) {
  let source = src;
  let { w: sw, h: sh } = dimsOf(src);
  while (sw >= w * 2 || sh >= h * 2) {
    const nw = sw >= w * 2 ? Math.ceil(sw / 2) : sw;
    const nh = sh >= h * 2 ? Math.ceil(sh / 2) : sh;
    const step = document.createElement('canvas');
    step.width = nw; step.height = nh;
    const sctx = step.getContext('2d');
    sctx.imageSmoothingEnabled = true; sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(source, 0, 0, sw, sh, 0, 0, nw, nh);
    source = step; sw = nw; sh = nh;
  }
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, sw, sh, 0, 0, w, h);
  return canvas;
}

const toBlob = (canvas) => new Promise((resolve, reject) => {
  canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('The browser could not create the image'))), 'image/png');
});

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// Copy part of an image onto a new canvas of dw × dh.
function drawRegion(img, sx, sy, sw, sh, dw, dh, forReading = false) {
  const c = document.createElement('canvas');
  c.width = dw; c.height = dh;
  const ctx = c.getContext('2d', forReading ? { willReadFrequently: true } : undefined);
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);
  return c;
}
const pixelsOf = (c) => c.getContext('2d').getImageData(0, 0, c.width, c.height).data;

// Pin a garment box found on a small copy (dw × dh) exactly onto the full image
// (w × h): each edge is searched on a thin strip of full-size pixels around where
// the small copy put it, so the whole image never has to be read at once.
function refineBox(img, w, h, rough, dw, dh) {
  const sx = w / dw; const sy = h / dh;
  const m = Math.ceil(Math.max(sx, sy)) * 2 + 2;                // search either side of each rough edge
  const clampX = (v) => Math.max(0, Math.min(w, Math.round(v)));
  const clampY = (v) => Math.max(0, Math.min(h, Math.round(v)));
  const x0 = rough.x * sx; const x1 = (rough.x + rough.w) * sx;
  const y0 = rough.y * sy; const y1 = (rough.y + rough.h) * sy;
  const spanX = [clampX(x0 - m), clampX(x1 + m)];
  const spanY = [clampY(y0 - m), clampY(y1 + m)];
  const strip = (ax, bx, ay, by) => {
    const sw = bx - ax; const sh = by - ay;
    if (sw <= 0 || sh <= 0) return null;
    const e = contentExtent(pixelsOf(drawRegion(img, ax, ay, sw, sh, sw, sh, true)), sw, sh, rough.mode, rough.ref,
      rough.alphaMin ? { alphaMin: rough.alphaMin } : undefined);
    return e && { x0: ax + e.x0, x1: ax + e.x1, y0: ay + e.y0, y1: ay + e.y1 };
  };
  const L = strip(clampX(x0 - m), clampX(x0 + m), spanY[0], spanY[1]);
  const R = strip(clampX(x1 - m), clampX(x1 + m), spanY[0], spanY[1]);
  const T = strip(spanX[0], spanX[1], clampY(y0 - m), clampY(y0 + m));
  const B = strip(spanX[0], spanX[1], clampY(y1 - m), clampY(y1 + m));
  const left = L ? L.x0 : clampX(x0);
  const right = R ? R.x1 : clampX(x1) - 1;
  const top = T ? T.y0 : clampY(y0);
  const bottom = B ? B.y1 : clampY(y1) - 1;
  return { x: left, y: top, w: Math.max(1, right - left + 1), h: Math.max(1, bottom - top + 1), mode: rough.mode };
}

// Trim box of a very large image without ever holding all of its pixels.
function trimLarge(img, w, h) {
  const k = DETECT_LONG / Math.max(w, h);
  const dw = Math.max(1, Math.round(w * k));
  const dh = Math.max(1, Math.round(h * k));
  const rough = trimBounds(pixelsOf(drawRegion(img, 0, 0, w, h, dw, dh, true)), dw, dh);
  if (rough.mode === 'none') return { x: 0, y: 0, w, h, mode: 'none' };
  return refineBox(img, w, h, rough, dw, dh);
}

// Find the garment: look at the picture as a shape on a small copy (the largest
// object that is not background, ignoring specks and soft shadows), then pin its
// edges on the full-size pixels. If no garment shape can be made out, fall back
// to trimming by pixels alone.
function locateGarment(img, w, h) {
  const k = Math.min(1, ANALYZE_LONG / Math.max(w, h));
  const dw = Math.max(1, Math.round(w * k));
  const dh = Math.max(1, Math.round(h * k));
  const geometry = analyzeGarment(pixelsOf(drawRegion(img, 0, 0, w, h, dw, dh, true)), dw, dh);
  if (geometry) {
    // Edges are pinned at the same "solid cloth" level the shape was found at, so a soft shadow under the hem does not widen the trim.
    const trim = refineBox(img, w, h, { ...geometry.bbox, mode: geometry.mode, ref: geometry.ref, alphaMin: GARMENT_ALPHA }, dw, dh);
    return { trim, geometry };
  }
  const trim = w * h <= DIRECT_MP * 1e6 ? trimBounds(pixelsOf(drawRegion(img, 0, 0, w, h, w, h, true)), w, h) : trimLarge(img, w, h);
  return { trim, geometry: null };
}

// Read the file, cut it down to the garment, and keep a small copy for previews.
// Very large images are trimmed in pieces and kept at WORK_LONG on the long
// side; the files made from them are capped at 6000px anyway.
async function readGarment(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (w * h > MAX_SOURCE_MP * 1e6) throw new Error(`The image is ${(w * h / 1e6).toFixed(0)} MP (${w} × ${h}px); up to ${MAX_SOURCE_MP} MP can be opened.`);
    const { trim, geometry } = locateGarment(img, w, h);
    let dpi = null;
    try { dpi = readImageDpi(new Uint8Array(await file.slice(0, 131072).arrayBuffer())); } catch { /* no resolution to read */ }
    const r = Math.min(1, WORK_LONG / Math.max(trim.w, trim.h));
    const cw = Math.max(1, Math.round(trim.w * r));
    const ch = Math.max(1, Math.round(trim.h * r));
    const canvas = drawRegion(img, trim.x, trim.y, trim.w, trim.h, cw, ch);
    const k = Math.min(1, PROXY_LONG / Math.max(cw, ch));
    const proxy = k < 1 ? renderResized(canvas, Math.max(1, Math.round(cw * k)), Math.max(1, Math.round(ch * k))) : canvas;
    // A white or very light garment vanishes on the light checkerboard, so the
    // previews switch to a dark one for it.
    const pd = pixelsOf(proxy);
    let lum = 0; let n = 0;
    for (let i = 0; i < pd.length; i += 16) {
      if (pd[i + 3] > 128) { lum += 0.299 * pd[i] + 0.587 * pd[i + 1] + 0.114 * pd[i + 2]; n += 1; }
    }
    return {
      light: n > 0 && lum / n > 185,
      baseRgb: estimateBaseColor(pd) || [128, 128, 128],          // the cloth's own colour, for recolouring
      geometry, dpi,
      canvas, proxy, original: { w, h }, trim, reducedFrom: r < 1 ? { w: trim.w, h: trim.h } : null,
      removed: { left: trim.x, top: trim.y, right: w - trim.x - trim.w, bottom: h - trim.y - trim.h },
      preview: proxy.toDataURL('image/png'),
    };
  } finally { URL.revokeObjectURL(url); }
}

function SizeGenerator() {
  const [file, setFile] = useState(null);
  const [source, setSource] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [type, setType] = useState('tshirt');
  const [baseSize, setBaseSize] = useState('L');
  const [detected, setDetected] = useState({ type: null, size: null });
  const [baseLength, setBaseLength] = useState('');
  const [baseWidth, setBaseWidth] = useState('');
  const [manual, setManual] = useState(false);
  const [customLen, setCustomLen] = useState('1');
  const [customWid, setCustomWid] = useState('3.5');
  const [mode, setMode] = useState('keep');
  const [longSide, setLongSide] = useState('2000');
  const [selected, setSelected] = useState(new Set());
  const [thumbs, setThumbs] = useState({});
  const [results, setResults] = useState([]);
  const [progress, setProgress] = useState(null);
  const [zipping, setZipping] = useState(false);
  const [chart, setChart] = useState(loadChart);          // { fileName, loaded, patterns, garments, problems } | null
  const [chartError, setChartError] = useState('');
  const inputRef = useRef(null);
  const chartInputRef = useRef(null);
  const sizesRef = useRef(null);
  const colorsRef = useRef(null);
  const makeRef = useRef(null);
  const jump = (ref) => ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  // Brand palettes: which one is open, which colours are ticked, and the user's own palettes.
  const [pal, dispatchPal] = useReducer(reducePalettes, undefined, () => loadState());
  useEffect(() => { saveState(pal); }, [pal]);
  const palette = activePalette(pal);
  const colors = useMemo(() => tickedColors(pal, palette), [pal, palette]);

  // Built-in patterns, with the uploaded chart's garments laid over them.
  const allPatterns = useMemo(() => ({ ...PATTERNS, ...(chart?.patterns || {}) }), [chart]);
  useEffect(() => { if (type !== 'custom' && !allPatterns[type]) setType('tshirt'); }, [allPatterns, type]);

  const openChart = async (f) => {
    if (!f) return;
    setChartError('');
    try {
      const name = f.name || 'size chart';
      let rows;
      if (/\.csv$/i.test(name) || f.type === 'text/csv') rows = readCsv(await f.text());
      else if (/\.xls$/i.test(name)) throw new Error('Old .xls files cannot be read. In Excel use File → Save As → "Excel Workbook (.xlsx)", or CSV.');
      else rows = await readXlsx(new Uint8Array(await f.arrayBuffer()));
      const parsed = chartFromRows(rows, name);
      const next = { fileName: name, loaded: Date.now(), ...parsed };
      setChart(next);
      try { localStorage.setItem(CHART_KEY, JSON.stringify(next)); } catch { /* storage full or blocked: still used this visit */ }
    } catch (e) { setChartError(e.message); }
  };
  const clearChart = () => {
    setChart(null); setChartError('');
    try { localStorage.removeItem(CHART_KEY); } catch { /* ignore */ }
  };
  const downloadSample = () => {
    const bytes = writeXlsx(sampleChartRows(), { sheetName: 'Sizes', colWidths: [14, 8, 12, 12] });
    saveBlob(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'size-chart-sample.xlsx');
  };
  const resultsRef = useRef([]);

  // ── the image ──
  const clearResults = useCallback(() => {
    resultsRef.current.forEach((r) => URL.revokeObjectURL(r.url));
    resultsRef.current = [];
    setResults([]);
  }, []);
  useEffect(() => clearResults, [clearResults]);

  const openFile = useCallback(async (f) => {
    if (!f) return;
    if (!/^image\/(png|jpe?g|webp)$/i.test(f.type)) { setError('Use a PNG, JPEG or WebP image (a PNG with a transparent background works best).'); return; }
    setLoading(true); setError('');
    try {
      const src = await readGarment(f);
      const guess = detectGarment(f.name);
      clearResults();
      setFile(f); setSource(src); setDetected(guess);
      if (guess.type) setType(guess.type);
      if (guess.size) setBaseSize(guess.size);
      setManual(false); setSelected(new Set());
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  }, [clearResults]);

  useEffect(() => {
    const onPaste = (e) => {
      const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
      if (item) { const f = item.getAsFile(); if (f) openFile(new File([f], f.name && f.name !== 'image.png' ? f.name : 'pasted-garment.png', { type: f.type })); }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [openFile]);

  // ── the size pattern and the suggestions ──
  const pattern = useMemo(() => (type === 'custom' ? customPattern(customLen, customWid) : (allPatterns[type] || PATTERNS.tshirt)), [type, customLen, customWid, allPatterns]);
  const steps = useMemo(() => perSize(pattern), [pattern]);
  const refSizes = (pattern.reference || pattern).refSizes || [];
  const refRange = refSizes.length ? `${refSizes[0]}–${refSizes[refSizes.length - 1]}` : 'of the measured sizes';
  const aspect = source ? source.canvas.width / source.canvas.height : NaN;
  const suggestion = useMemo(() => (source ? suggestBase(pattern, baseSize, aspect) : null), [source, pattern, baseSize, aspect]);

  // A new image, type or base size starts from the suggestion again.
  useEffect(() => { setManual(false); }, [source, type, baseSize]);
  useEffect(() => {
    if (!manual && suggestion) { setBaseLength(String(suggestion.length)); setBaseWidth(String(suggestion.width)); }
  }, [manual, suggestion]);

  const plan = useMemo(() => planSizes({
    pattern, baseSize, baseLength: Number(baseLength), baseWidth: Number(baseWidth),
  }), [pattern, baseSize, baseLength, baseWidth]);
  const planBySize = useMemo(() => Object.fromEntries(plan.map((p) => [p.size, p])), [plan]);
  const maxWidthIn = useMemo(() => Math.max(1, ...plan.map((p) => p.width)), [plan]);

  // What the garment's own pixels say. Its proportions point to a size (only used when the
  // file name gives none), and a print resolution in the file gives real inches.
  const ranked = useMemo(() => (source?.geometry ? rankSizesByShape(pattern, aspect) : []), [source, pattern, aspect]);
  const shape = ranked[0] && ranked[0].off < 0.12 ? ranked[0] : null;
  // The shape only speaks against the chosen size when it is clearly closer to another one;
  // neighbouring sizes differ by only about 4%, so a near tie counts as "fits".
  const baseOff = ranked.find((r) => r.size === baseSize)?.off;
  const shapeStatus = !shape ? null : (shape.size === baseSize || (baseOff !== undefined && baseOff - shape.off <= 0.03)) ? 'fits' : 'suggest';
  useEffect(() => {
    if (source && !detected.size && shape) setBaseSize(shape.size);
  }, [source]); // eslint-disable-line react-hooks/exhaustive-deps -- only when a new image arrives
  const dpiSizing = useMemo(() => (source && isPrintDpi(source.dpi)
    ? { dpi: Math.round(source.dpi.x), length: round2(source.trim.h / source.dpi.y), width: round2(source.trim.w / source.dpi.x) }
    : null), [source]);
  const applyDpi = () => { setBaseLength(String(dpiSizing.length)); setBaseWidth(String(dpiSizing.width)); setManual(true); };

  // Colours: the cloth's own colour, what the garment looks like in each palette colour, and the file name's colour word.
  const baseHex = source ? rgbToHex(source.baseRgb) : '#808080';
  const baseNearest = useMemo(() => {
    const n = source && nearestColor(source.baseRgb, palette.colors);
    return n && n.delta <= 15 ? n.color : null;
  }, [source, palette]);
  const thumbFor = useMemo(() => {
    if (!source) return () => null;
    const { w: pw, h: ph } = dimsOf(source.proxy);
    const k = Math.min(1, COLOR_THUMB / Math.max(pw, ph));
    const tw = Math.max(1, Math.round(pw * k)); const th = Math.max(1, Math.round(ph * k));
    const small = drawRegion(source.proxy, 0, 0, pw, ph, tw, th, true);
    const from = small.getContext('2d').getImageData(0, 0, tw, th);
    const to = new ImageData(tw, th);
    const cv = document.createElement('canvas'); cv.width = tw; cv.height = th;
    const cx = cv.getContext('2d');
    const cache = new Map();
    return (hex) => {
      if (cache.has(hex)) return cache.get(hex);
      const rgb = hexToRgb(hex);
      let url = null;
      if (rgb) { recolorRGBA(from.data, to.data, source.baseRgb, rgb); cx.putImageData(to, 0, 0); url = cv.toDataURL('image/png'); }
      cache.set(hex, url);
      return url;
    };
  }, [source]);

  const res = useMemo(() => ({ mode, longSide: Math.max(100, Number(longSide) || 2000) }), [mode, longSide]);
  const pixels = useMemo(() => {
    if (!source) return {};
    const { w, h } = dimsOf(source.canvas);
    return Object.fromEntries(plan.map((p) => [p.size, outputSize(w, h, p.rW, p.rL, res)]));
  }, [source, plan, res]);

  // Previews at one common scale, so a bigger size really looks bigger.
  useEffect(() => {
    if (!source || !plan.length) { setThumbs({}); return; }
    const { w: pw, h: ph } = dimsOf(source.proxy);
    const out = {};
    for (const p of plan) {
      let w = pw * p.rW; let h = ph * p.rL;
      const k = Math.min(1, THUMB_LONG / Math.max(w, h));
      w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
      out[p.size] = renderResized(source.proxy, w, h).toDataURL('image/png');
    }
    setThumbs(out);
  }, [source, plan]);

  // ── choosing sizes ──
  const toggle = (s) => setSelected((prev) => { const n = new Set(prev); if (n.has(s)) n.delete(s); else n.add(s); return n; });
  const setGroup = (group, on) => setSelected((prev) => {
    const n = new Set(prev);
    for (const s of group.sizes) { if (on) n.add(s); else n.delete(s); }
    return n;
  });
  const chosen = plan.filter((p) => selected.has(p.size));
  const busy = Boolean(progress);
  const totalFiles = chosen.length * Math.max(1, colors.length);

  // ── generating ──
  // Every ticked size is drawn once; every ticked colour is then made from that
  // drawing (the cloth recoloured to the brand code, shading kept). A colour the
  // garment already is keeps the original pixels.
  const generate = async () => {
    if (!source || !chosen.length || busy || totalFiles > MAX_FILES) return;
    clearResults(); setError('');
    const stem = stemOf(file?.name) || 'garment';
    const baseName = findColorInName(file?.name, palette.colors)?.name || null;
    const { w: bw, h: bh } = dimsOf(source.canvas);
    const variants = colors.length ? colors : [null];
    const made = [];
    let n = 0;
    try {
      for (const p of chosen) {
        const px = pixels[p.size];
        const work = px.w === bw && px.h === bh ? drawRegion(source.canvas, 0, 0, bw, bh, bw, bh) : renderResized(source.canvas, px.w, px.h);
        const recolored = (c) => c && colorDistance(source.baseRgb, hexToRgb(c.hex)) >= SAME_COLOR_DELTA;
        const ctx = work.getContext('2d');
        const orig = variants.some(recolored) ? ctx.getImageData(0, 0, px.w, px.h) : null;
        const out = orig ? ctx.createImageData(px.w, px.h) : null;
        let dirty = false;
        for (const c of variants) {
          setProgress({ done: n, total: totalFiles, label: `${p.size}${c ? ` · ${c.name}` : ''}` });
          await new Promise((r) => setTimeout(r, 0));            // let the progress paint
          const change = recolored(c);
          if (change) { recolorRGBA(orig.data, out.data, source.baseRgb, hexToRgb(c.hex)); ctx.putImageData(out, 0, 0); dirty = true; }
          else if (dirty) { ctx.putImageData(orig, 0, 0); dirty = false; }
          const blob = await toBlob(work);
          made.push({
            key: `${p.size}|${c ? c.hex : 'original'}`, size: p.size, group: c ? c.name : null, groupHex: c ? c.hex : null,
            light: change ? luminanceOf(hexToRgb(c.hex)) > 0.7 : source.light,
            name: fileNameForSize(change ? stemForColor(stem, baseName, c.name) : stem, baseSize, p.size),
            blob, url: URL.createObjectURL(blob), w: px.w, h: px.h, length: p.length, width: p.width, capped: px.capped,
          });
          n += 1;
          resultsRef.current = [...made];
          setResults([...made]);
        }
      }
    } catch (e) { setError(e.message); } finally { setProgress(null); }
  };

  const downloadZip = async () => {
    if (!results.length || zipping) return;
    setZipping(true);
    try {
      const folders = new Set(results.map((r) => r.group)).size > 1;       // one folder per colour when there are several
      const files = [];
      for (const r of results) files.push({ name: folders && r.group ? `${fileSafe(r.group)}/${r.name}` : r.name, data: new Uint8Array(await r.blob.arrayBuffer()) });
      saveBlob(new Blob(zipParts(files), { type: 'application/zip' }), `${stemOf(file?.name) || 'garment'}-sizes.zip`);
    } catch (e) { setError(e.message); } finally { setZipping(false); }
  };

  // The results, a group per colour (one unnamed group when no colour was ticked).
  const resultGroups = useMemo(() => {
    const out = [];
    for (const r of results) {
      let g = out.find((x) => x.name === r.group);
      if (!g) { g = { name: r.group, hex: r.groupHex, items: [] }; out.push(g); }
      g.items.push(r);
    }
    return out;
  }, [results]);

  // ── render ──
  const trimNote = source && (source.trim.mode === 'color'
    ? 'No transparent background was found, so the garment was told apart from the background by colour. A PNG with a transparent background is more exact.'
    : source.trim.mode === 'none'
      ? 'Nothing could be trimmed: the garment already fills the image, or its background could not be told apart.'
      : null);
  const mismatch = source && manual && Number(baseLength) > 0 && Number(baseWidth) > 0
    && Math.abs((Number(baseWidth) / Number(baseLength)) / aspect - 1) > 0.04;

  return (
    <div className="sg-page">
      <header className="sg-header">
        <div>
          <h1>Size Generator</h1>
          <p>Upload one garment image. The other sizes are worked out from the size pattern, trimmed to the garment, and ready to download.</p>
        </div>
      </header>
      {error && <div className="sg-banner">{error}<button onClick={() => setError('')} aria-label="Dismiss">×</button></div>}

      <div className="sg-layout">
        <aside className="sg-side">
          <section className="sg-card">
            <h3>1 · Garment image</h3>
            <div
              className={`sg-drop ${dragging ? 'dragging' : ''} ${source?.light ? 'sg-dark' : ''}`}
              onClick={() => inputRef.current?.click()}
              onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => { e.preventDefault(); setDragging(false); openFile(e.dataTransfer.files[0]); }}
            >
              {source ? <img src={source.preview} alt="Trimmed garment" /> : <span>{loading ? 'Reading the image…' : 'Drop an image, paste, or click to choose'}<br /><small>PNG with a transparent background works best</small></span>}
            </div>
            <input ref={inputRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => { openFile(e.target.files[0]); e.target.value = ''; }} />
            {source && (
              <>
                <dl className="sg-facts">
                  <dt>File</dt><dd title={file?.name}>{file?.name}</dd>
                  <dt>Original</dt><dd>{source.original.w} × {source.original.h}px</dd>
                  <dt>Trimmed to</dt><dd>{source.trim.w} × {source.trim.h}px</dd>
                  {source.reducedFrom && <><dt>Working at</dt><dd>{source.canvas.width} × {source.canvas.height}px</dd></>}
                  <dt>Removed</dt><dd>L {source.removed.left} · T {source.removed.top} · R {source.removed.right} · B {source.removed.bottom}px</dd>
                </dl>
                {trimNote && <p className="sg-warn">{trimNote}</p>}
                {source.reducedFrom && <p className="sg-hint">This is a very large image, so after trimming it is worked at {WORK_LONG}px on the long side. The files it makes are capped at 6000px anyway.</p>}
                <SizeGeneratorGeometry source={source} baseSize={baseSize} shape={shape} shapeStatus={shapeStatus} dpiSizing={dpiSizing} onUseSize={setBaseSize} onUseDpi={applyDpi} />
              </>
            )}
          </section>

          {source && (
            <section className="sg-card">
              <h3>2 · Garment and size</h3>
              <label>Type
                <select value={type} onChange={(e) => setType(e.target.value)}>
                  {Object.values(allPatterns).map((p) => <option key={p.key} value={p.key}>{p.label}{p.fromFile ? ' (from Excel)' : ''}</option>)}
                  <option value="custom">Custom steps</option>
                </select>
              </label>
              <label>Size of this image
                <select value={baseSize} onChange={(e) => setBaseSize(e.target.value)}>
                  {SIZE_GROUPS.map((g) => (
                    <optgroup key={g.id} label={g.label}>{g.sizes.map((s) => <option key={s} value={s}>{s}</option>)}</optgroup>
                  ))}
                </select>
              </label>
              {(detected.type || detected.size) && (
                <p className="sg-hint">Read from the file name: {[detected.type && allPatterns[detected.type]?.label, detected.size && `size ${detected.size}`].filter(Boolean).join(', ')}. Change them above if that is wrong.</p>
              )}
              {type === 'custom' && (
                <div className="sg-row2">
                  <label>Length per size (in)<input type="number" step="0.05" min="0" value={customLen} onChange={(e) => setCustomLen(e.target.value)} /></label>
                  <label>Width per size (in)<input type="number" step="0.05" min="0" value={customWid} onChange={(e) => setCustomWid(e.target.value)} /></label>
                </div>
              )}
              <div className="sg-row2">
                <label>Length (in)<input type="number" step="0.01" min="1" value={baseLength} onChange={(e) => { setBaseLength(e.target.value); setManual(true); }} /></label>
                <label>Width (in)<input type="number" step="0.01" min="1" value={baseWidth} onChange={(e) => { setBaseWidth(e.target.value); setManual(true); }} /></label>
              </div>
              <p className="sg-hint">
                {manual
                  ? <>You set these. <button className="sg-link" onClick={() => setManual(false)}>Use the suggestion again</button></>
                  : <>Suggested: length from the {pattern.label.toLowerCase()} pattern for size {baseSize}{suggestion?.fromImage ? ', width from the image\u2019s own proportions' : ''}. Length is collar to hem, width is sleeve tip to sleeve tip. Edit them if you know the real measurements.</>}
              </p>
              {mismatch && <p className="sg-warn">These do not match the image&apos;s proportions. Every size keeps the image&apos;s shape and is scaled by its ratio to this one.</p>}
            </section>
          )}

          {source && (
            <section className="sg-card">
              <h3>Output size</h3>
              <label>Pixels
                <select value={mode} onChange={(e) => setMode(e.target.value)}>
                  <option value="keep">Same pixels per inch as the image</option>
                  <option value="fit">Same longest side for every size</option>
                </select>
              </label>
              {mode === 'fit' && <label>Longest side (px)<input type="number" min="100" max="6000" step="100" value={longSide} onChange={(e) => setLongSide(e.target.value)} /></label>}
              <p className="sg-hint">Every file is trimmed to the garment: its canvas is exactly the garment, with no empty sides. Nothing is uploaded; it all happens in your browser.</p>
            </section>
          )}

          <section className="sg-card">
            <h3>Size chart</h3>
            {chart ? (
              <>
                <p className="sg-hint">Using <b>{chart.fileName}</b> for:</p>
                <ul className="sg-chart-list">
                  {chart.garments.map((g) => (
                    <li key={g.key}>
                      <b>{g.label}</b>{g.replaces ? ' (replaces built-in)' : ' (new)'}
                      <span>{g.sizes.length} sizes, {g.sizes[0]}–{g.sizes[g.sizes.length - 1]} · +{fmt(g.perSize.length)}&quot; length, +{fmt(g.perSize.width)}&quot; width per size</span>
                    </li>
                  ))}
                </ul>
                <p className="sg-hint">Other garments use the built-in sizes.</p>
                {chart.problems?.length > 0 && (
                  <details className="sg-warn">
                    <summary>{chart.problems.length} row{chart.problems.length === 1 ? '' : 's'} not used</summary>
                    <ul>{chart.problems.map((p) => <li key={p}>{p}</li>)}</ul>
                  </details>
                )}
              </>
            ) : (
              <p className="sg-hint">Using the built-in sizes. Upload an Excel file to use your own measurements instead; the variance between sizes is worked out from it the same way.</p>
            )}
            {chartError && <p className="sg-warn">{chartError}</p>}
            <div className="sg-chart-actions">
              <button className="sg-btn" onClick={() => chartInputRef.current?.click()}>{chart ? 'Replace Excel' : 'Upload Excel'}</button>
              <button className="sg-btn" onClick={downloadSample}>Download sample</button>
              {chart && <button className="sg-btn" onClick={clearChart}>Use built-in</button>}
            </div>
            <input ref={chartInputRef} type="file" hidden
              accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
              onChange={(e) => { openChart(e.target.files[0]); e.target.value = ''; }} />
            <p className="sg-hint">Columns: {CHART_COLUMNS.join(' · ')}. One row per size, laid-flat inches (length collar to hem, width sleeve tip to sleeve tip). At least two sizes per garment.</p>
          </section>
        </aside>

        <section className="sg-main">
          {!source && <div className="sg-empty">{loading ? 'Reading the image…' : 'Choose a garment image on the left to get started.'}</div>}

          {source && (
            <>
              <nav className="sg-steps" aria-label="Steps">
                <button onClick={() => jump(sizesRef)}><b>3 · Sizes</b><span>{selected.size ? `${selected.size} ticked` : 'none ticked'}</span></button>
                <button onClick={() => jump(colorsRef)}><b>4 · Colours</b><span>{colors.length ? `${colors.length} ticked` : 'optional'}</span></button>
                <button onClick={() => jump(makeRef)} className="sg-steps-go"><b>5 · Generate</b><span>{totalFiles ? `${totalFiles} file${totalFiles === 1 ? '' : 's'}` : 'tick a size'}</span></button>
              </nav>

              <section className="sg-card">
                <h3>The size pattern</h3>
                <p className="sg-lead">
                  <b>{pattern.label}</b> pattern ({pattern.source}): each size up adds <b>{fmt(steps.length)}&quot;</b> to the length and <b>{fmt(steps.width)}&quot;</b> to the width.
                  {pattern.measuredWidthSteps && <> The measured width steps varied from {fmt(pattern.measuredWidthSteps.min)}&quot; to {fmt(pattern.measuredWidthSteps.max)}&quot;; the pattern is their steady average. </>}
                  {' '}Youth and toddler sizes are cut differently from adult ones, so they are approximate.
                </p>
              </section>

              <section className="sg-card sg-anchor" ref={sizesRef}>
                <h3>3 · Choose the sizes to generate</h3>
                <dl className="sg-legend">
                  <div><dt><span className="sg-pill sg-pill-original">original</span></dt><dd>The size of the image you uploaded. It keeps the length and width in the boxes on the left and is only trimmed.</dd></div>
                  <div><dt><span className="sg-pill sg-pill-within-reference">within reference</span></dt><dd>A size inside the range {refRange}, the measured sizes this pattern was learned from. The most reliable.</dd></div>
                  <div><dt><span className="sg-pill sg-pill-extrapolated">extrapolated</span></dt><dd>A size outside the range {refRange}. It is worked out by continuing the pattern, so it is less certain.</dd></div>
                  <div><dt><span className="sg-pill sg-pill-different-cut">different cut</span></dt><dd>A size from another group than the image (adult, youth, toddler). Those are cut differently, so the numbers are approximate.</dd></div>
                  <div><dt><span className="sg-legend-term">(capped)</span></dt><dd>The file is limited to 6000px on its longest side, so it is smaller than the true scale of this size.</dd></div>
                </dl>
                <div className="sg-groups">
                  {SIZE_GROUPS.map((g) => (
                    <span key={g.id} className="sg-group-btns">
                      <b>{g.label}</b>
                      <button onClick={() => setGroup(g, true)} disabled={busy}>all</button>
                      <button onClick={() => setGroup(g, false)} disabled={busy}>none</button>
                    </span>
                  ))}
                </div>
                {!plan.length && <p className="sg-warn">Enter the length and width of this image above to see the sizes.</p>}
                {plan.length > 0 && (
                  <div className="sg-table-wrap">
                    <table className="sg-table">
                      <thead>
                        <tr>
                          <th />
                          <th>Size</th>
                          <th>Preview</th>
                          <th title="Collar to hem, in inches">Length</th>
                          <th title="Sleeve tip to sleeve tip, in inches">Width</th>
                          <th title="How much longer and wider than the size before it, in inches (length / width)">Δ vs previous</th>
                          <th title="Pixel size of the file that will be made">Output</th>
                          <th title="How far to trust this size; the key is above the table">Note</th>
                        </tr>
                      </thead>
                      <tbody>
                        {SIZE_GROUPS.map((group) => (
                          <React.Fragment key={group.id}>
                            <tr className="sg-group-row"><td colSpan={8}>{group.label}</td></tr>
                            {group.sizes.map((s) => {
                              const p = planBySize[s];
                              if (!p) return null;
                              const px = pixels[s];
                              return (
                                <tr key={s} className={s === baseSize ? 'sg-base-row' : selected.has(s) ? 'sg-on' : ''}>
                                  <td><input type="checkbox" checked={selected.has(s)} disabled={busy} onChange={() => toggle(s)} aria-label={`Generate ${s}`} /></td>
                                  <td><b>{s}</b></td>
                                  <td>
                                    <div className={`sg-thumb ${source.light ? 'sg-dark' : ''}`}>
                                      {thumbs[s] && <img src={thumbs[s]} alt={s} style={{ width: `${Math.max(12, (p.width / maxWidthIn) * 100)}%` }} />}
                                    </div>
                                  </td>
                                  <td>{fmt(p.length)}&quot;</td>
                                  <td>{fmt(p.width)}&quot;</td>
                                  <td>{p.dLength === null ? '—' : `${signed(p.dLength)} / ${signed(p.dWidth)}`}</td>
                                  <td>{px ? `${px.w} × ${px.h}px${px.capped ? ' (capped)' : ''}` : '—'}</td>
                                  <td><span className={`sg-pill sg-pill-${p.note.replace(/\s+/g, '-')}`} title={NOTE_HELP[p.note]}>{p.note}</span></td>
                                </tr>
                              );
                            })}
                          </React.Fragment>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

              </section>

              <div className="sg-anchor" ref={colorsRef}>
                <SizeGeneratorColors
                  state={pal} dispatch={dispatchPal} thumbFor={thumbFor} disabled={busy} onMessage={setError}
                  base={{ hex: baseHex, nearest: baseNearest }}
                />
              </div>

              <section className="sg-card sg-anchor" ref={makeRef}>
                <h3>5 · Make the files</h3>
                <div className="sg-actions">
                  <button className="sg-btn sg-btn-primary" onClick={generate} disabled={!chosen.length || busy || totalFiles > MAX_FILES}>
                    {busy ? `Making ${progress.label}… (${Math.min(progress.done + 1, progress.total)} of ${progress.total})` : `Generate ${totalFiles || ''} file${totalFiles === 1 ? '' : 's'}`}
                  </button>
                  {!busy && chosen.length > 0 && (
                    <span className="sg-muted">{chosen.length} size{chosen.length === 1 ? '' : 's'} × {colors.length || 1} colour{colors.length > 1 ? 's' : ' (the original)'}</span>
                  )}
                  {!chosen.length && !busy && <span className="sg-muted">Tick the sizes you want. The size of this image can be included to get it trimmed.</span>}
                  {busy && <span className="sg-bar"><span style={{ width: `${(progress.done / progress.total) * 100}%` }} /></span>}
                </div>
                {totalFiles > MAX_FILES && <p className="sg-warn">{totalFiles} files is more than can be made at once ({MAX_FILES}). Tick fewer sizes or colours and make the rest in a second run.</p>}
              </section>

              {results.length > 0 && (
                <section className="sg-card">
                  <div className="sg-results-head">
                    <h3>{busy ? 'Generating…' : `${results.length} file${results.length === 1 ? '' : 's'} ready`}</h3>
                    {!busy && <button className="sg-btn sg-btn-primary" onClick={downloadZip} disabled={zipping}>{zipping ? 'Making the ZIP…' : 'Download all (ZIP)'}</button>}
                  </div>
                  {resultGroups.map((g) => (
                    <div key={g.name || 'all'} className="sg-result-group">
                      {g.name && <h4><span className="sg-swatch" style={{ background: g.hex }} />{g.name} <small>{g.hex} · {g.items.length} file{g.items.length === 1 ? '' : 's'}</small></h4>}
                      <ul className="sg-results">
                        {g.items.map((r) => (
                          <li key={r.key}>
                            <div className={`sg-thumb sg-thumb-result ${r.light ? 'sg-dark' : ''}`}><img src={r.url} alt={r.name} /></div>
                            <div className="sg-result-text">
                              <b>{r.name}</b>
                              <span>{r.w} × {r.h}px · garment {fmt(r.length)}&quot; × {fmt(r.width)}&quot; · {kb(r.blob.size)}{r.capped ? ' · capped at 6000px' : ''}</span>
                            </div>
                            <button className="sg-btn" onClick={() => saveBlob(r.blob, r.name)}>Download</button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </section>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

export default SizeGenerator;
