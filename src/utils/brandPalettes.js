// Brand colour palettes for the Size Generator.
//
// Built-in palettes come from src/constants/brandPalettes.generated.js (made by
// scripts/fetch-brand-colors.mjs from Printful's catalogue). A palette the user
// makes, or a copy of a built-in one they edit, is a "my palette": it is kept in
// this browser, together with which colours were ticked for each palette.
import { BRAND_PALETTES } from '../constants/brandPalettes.generated.js';
import { normalizeHex } from './recolor.js';

export const STORE_KEY = 'sizegen.brandPalettes.v1';
export const MAX_USER_PALETTES = 60;
export const MAX_COLORS = 300;
export const DEFAULT_PALETTE_ID = 'gildan-5000';

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** The built-in palettes as { id, brand, style, name, builtIn, colors: [{ name, hex }] }. */
export const builtInPalettes = () => BRAND_PALETTES.map((p) => ({
  id: p.id, brand: p.brand, style: p.style, name: p.name || '', builtIn: true,
  colors: p.colors.map(([name, hex]) => ({ name, hex })),
}));

/** "Gildan 5000 · Unisex Classic Tee" */
export const paletteLabel = (p) => [[p.brand, p.style].filter(Boolean).join(' '), p.name].filter(Boolean).join(' · ') || 'Palette';

/** Valid, de-duplicated colours: names up to 60 characters, hex normalised, the later of two equal names wins. */
export function cleanColors(list) {
  const byName = new Map();
  for (const c of Array.isArray(list) ? list : []) {
    const name = clip(Array.isArray(c) ? c[0] : c?.name, 60);
    const hex = normalizeHex(Array.isArray(c) ? c[1] : c?.hex);
    if (name && hex) byName.set(name.toLowerCase(), { name, hex });
    if (byName.size >= MAX_COLORS) break;
  }
  return [...byName.values()];
}

export const newPaletteId = () => `u-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

/** A clean "my palette" from anything shaped like one, or null when there is nothing in it. */
export function cleanPalette(raw, id = newPaletteId()) {
  if (!raw || typeof raw !== 'object') return null;
  const colors = cleanColors(raw.colors);
  const brand = clip(raw.brand, 60);
  const style = clip(raw.style, 60);
  if (!brand && !style && !colors.length) return null;
  return { id, brand: brand || 'My brand', style, name: clip(raw.name, 80), builtIn: false, colors };
}

/** An editable copy of a palette (built-in or mine). */
export const copyPalette = (p, style) => ({
  ...cleanPalette({ ...p, style: style ?? (p.builtIn ? `${p.style} (mine)` : `${p.style} copy`) }),
});

// ── what is saved ────────────────────────────────────────────────────────────
export const emptyState = () => ({ palettes: [], selection: {}, last: DEFAULT_PALETTE_ID });

export function parseState(text) {
  try {
    const raw = JSON.parse(text);
    const palettes = [];
    const seen = new Set();
    for (const p of Array.isArray(raw?.palettes) ? raw.palettes : []) {
      const id = typeof p?.id === 'string' && /^u-[a-z0-9]+$/.test(p.id) && !seen.has(p.id) ? p.id : null;
      const clean = id && cleanPalette(p, id);
      if (clean) { palettes.push(clean); seen.add(id); }
      if (palettes.length >= MAX_USER_PALETTES) break;
    }
    const selection = {};
    for (const [id, names] of Object.entries(raw?.selection && typeof raw.selection === 'object' ? raw.selection : {})) {
      if (Array.isArray(names)) selection[id] = names.filter((n) => typeof n === 'string').slice(0, MAX_COLORS);
    }
    return { palettes, selection, last: typeof raw?.last === 'string' ? raw.last : DEFAULT_PALETTE_ID };
  } catch { return emptyState(); }
}

export function loadState(storage = globalThis.localStorage) {
  try { return parseState(storage?.getItem(STORE_KEY) ?? ''); } catch { return emptyState(); }
}

export function saveState(state, storage = globalThis.localStorage) {
  try { storage?.setItem(STORE_KEY, JSON.stringify(state)); return true; } catch { return false; }
}

// ── editing ──────────────────────────────────────────────────────────────────
const BUILT_IN = builtInPalettes();

export const allPalettes = (state) => [...BUILT_IN, ...state.palettes];
export const findPalette = (state, id) => state.palettes.find((p) => p.id === id) || BUILT_IN.find((p) => p.id === id) || null;
export const activePalette = (state) => findPalette(state, state.last) || findPalette(state, DEFAULT_PALETTE_ID) || BUILT_IN[0];

/** Colours of the palette that are ticked, in the palette's order. */
export const tickedColors = (state, palette) => {
  const names = new Set(state.selection[palette.id] || []);
  return palette.colors.filter((c) => names.has(c.name));
};

// A built-in palette cannot change, so the first edit to one makes a copy of it
// (with the same colours ticked) and the edit goes to the copy.
function editable(state, id) {
  if (state.palettes.some((p) => p.id === id)) return { state, id };
  const src = BUILT_IN.find((p) => p.id === id);
  if (!src || state.palettes.length >= MAX_USER_PALETTES) return null;
  const copy = copyPalette(src);
  return {
    id: copy.id,
    state: { ...state, palettes: [...state.palettes, copy], selection: { ...state.selection, [copy.id]: [...(state.selection[id] || [])] }, last: copy.id },
  };
}

const withPalette = (state, id, fn) => ({ ...state, palettes: state.palettes.map((p) => (p.id === id ? fn(p) : p)) });
const setTicked = (state, id, names) => ({ ...state, selection: { ...state.selection, [id]: names } });

/**
 * What happens to the saved state for each action:
 *   select · tick · tickMany · addColor · editColor · removeColor
 *   newPalette · rename · copy · delete · import
 */
export function reducePalettes(state, action) {
  switch (action.type) {
    case 'select':
      return findPalette(state, action.id) ? { ...state, last: action.id } : state;

    case 'tick': {
      const cur = new Set(state.selection[action.id] || []);
      if (action.on) cur.add(action.name); else cur.delete(action.name);
      return setTicked(state, action.id, [...cur]);
    }

    case 'tickMany': {
      const p = findPalette(state, action.id);
      if (!p) return state;
      const valid = new Set(p.colors.map((c) => c.name));
      return setTicked(state, action.id, action.names.filter((n) => valid.has(n)));
    }

    case 'addColor': {
      const name = clip(action.name, 60);
      const hex = normalizeHex(action.hex);
      const e = name && hex && editable(state, action.id);
      if (!e) return state;
      const p = e.state.palettes.find((q) => q.id === e.id);
      const replaces = p.colors.find((c) => c.name.toLowerCase() === name.toLowerCase());
      if (!replaces && p.colors.length >= MAX_COLORS) return e.state;
      const colors = cleanColors([...p.colors, { name, hex }]);
      const ticked = new Set((e.state.selection[e.id] || []).filter((n) => n !== replaces?.name));
      ticked.add(name);
      return { ...setTicked(withPalette(e.state, e.id, (q) => ({ ...q, colors })), e.id, [...ticked]), last: e.id };
    }

    case 'editColor': {
      const e = editable(state, action.id);
      if (!e) return state;
      const p = e.state.palettes.find((q) => q.id === e.id);
      const cur = p.colors.find((c) => c.name === action.name);
      if (!cur) return e.state;
      const name = action.patch.name !== undefined ? clip(action.patch.name, 60) || cur.name : cur.name;
      const hex = action.patch.hex !== undefined ? normalizeHex(action.patch.hex) || cur.hex : cur.hex;
      const colors = cleanColors(p.colors.map((c) => (c === cur ? { name, hex } : c)));
      const ticked = (e.state.selection[e.id] || []).map((n) => (n === action.name ? name : n));
      return { ...setTicked(withPalette(e.state, e.id, (q) => ({ ...q, colors })), e.id, [...new Set(ticked)]), last: e.id };
    }

    case 'removeColor': {
      const e = editable(state, action.id);
      if (!e) return state;
      const colors = e.state.palettes.find((q) => q.id === e.id).colors.filter((c) => c.name !== action.name);
      return {
        ...setTicked(withPalette(e.state, e.id, (q) => ({ ...q, colors })), e.id, (e.state.selection[e.id] || []).filter((n) => n !== action.name)),
        last: e.id,
      };
    }

    case 'newPalette': {
      if (state.palettes.length >= MAX_USER_PALETTES) return state;
      const p = cleanPalette({ brand: action.brand || 'My brand', style: action.style || 'Colours', colors: [] });
      return { ...state, palettes: [...state.palettes, p], last: p.id };
    }

    case 'rename': {
      if (!state.palettes.some((p) => p.id === action.id)) return state;
      return withPalette(state, action.id, (p) => ({
        ...p, brand: clip(action.brand ?? p.brand, 60) || p.brand, style: clip(action.style ?? p.style, 60), name: clip(action.name ?? p.name, 80),
      }));
    }

    case 'copy': {
      const src = findPalette(state, action.id);
      if (!src || state.palettes.length >= MAX_USER_PALETTES) return state;
      const copy = copyPalette(src);
      return { ...state, palettes: [...state.palettes, copy], selection: { ...state.selection, [copy.id]: [...(state.selection[src.id] || [])] }, last: copy.id };
    }

    case 'delete': {
      if (!state.palettes.some((p) => p.id === action.id)) return state;
      const { [action.id]: _gone, ...selection } = state.selection;
      return { ...state, palettes: state.palettes.filter((p) => p.id !== action.id), selection, last: state.last === action.id ? DEFAULT_PALETTE_ID : state.last };
    }

    case 'import': {
      const room = MAX_USER_PALETTES - state.palettes.length;
      const added = action.palettes.slice(0, Math.max(0, room));
      return added.length ? { ...state, palettes: [...state.palettes, ...added], last: added[0].id } : state;
    }

    default:
      return state;
  }
}

// ── sharing palettes between browsers ────────────────────────────────────────
export function exportPalettes(palettes) {
  return JSON.stringify({
    kind: 'size-generator-palettes', version: 1,
    palettes: palettes.map((p) => ({ brand: p.brand, style: p.style, name: p.name, colors: p.colors })),
  }, null, 2);
}

/** Palettes from an exported file, with new ids. Throws an Error that says what is wrong. */
export function importPalettes(text) {
  let raw;
  try { raw = JSON.parse(text); } catch { throw new Error('That file is not a palette export (it is not valid JSON).'); }
  if (raw?.kind !== 'size-generator-palettes' || !Array.isArray(raw.palettes)) throw new Error('That file is not a Size Generator palette export.');
  const palettes = raw.palettes.slice(0, MAX_USER_PALETTES).map((p) => cleanPalette(p)).filter(Boolean);
  if (!palettes.length) throw new Error('The file has no palettes with colours in it.');
  return palettes;
}

// ── names ────────────────────────────────────────────────────────────────────
const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** The colour of `colors` named in a file name ("White-Hoodie-Front.png" → White); the longest name wins. */
export function findColorInName(filename, colors) {
  const text = ` ${words(String(filename || '').replace(/\.[A-Za-z0-9]{1,5}$/, ''))} `;
  let best = null;
  for (const c of colors) {
    const w = words(c.name);
    if (w && text.includes(` ${w} `) && (!best || w.length > words(best.name).length)) best = c;
  }
  return best;
}

export const fileSafe = (s) => String(s || '').replace(/[^A-Za-z0-9._ -]+/g, '').trim().replace(/\s+/g, '-') || 'Color';

/** A file stem for another colour: the old colour's name swapped for the new one's, or "-<Colour>" added. */
export function stemForColor(stem, fromName, toName) {
  const label = fileSafe(toName);
  const base = String(stem || '').trim() || 'garment';
  const from = words(fromName);
  if (from) {
    const re = new RegExp(`(^|[^A-Za-z0-9])${from.split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s_-]+')}(?![A-Za-z0-9])`, 'i');
    if (re.test(base)) return base.replace(re, `$1${label}`);
  }
  return `${base}-${label}`;
}
