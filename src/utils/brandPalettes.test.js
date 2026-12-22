import { describe, expect, it } from 'vitest';
import {
  activePalette, allPalettes, builtInPalettes, cleanColors, cleanPalette, copyPalette, emptyState, exportPalettes, fileSafe,
  findColorInName, findPalette, importPalettes, loadState, paletteLabel, parseState, reducePalettes, saveState, stemForColor,
  tickedColors, DEFAULT_PALETTE_ID, STORE_KEY,
} from './brandPalettes';
import { BRAND_PALETTES } from '../constants/brandPalettes.generated.js';

describe('built-in palettes', () => {
  it('cover Gildan and the other US brands, with valid hex for every colour', () => {
    const all = builtInPalettes();
    const brands = new Set(all.map((p) => p.brand));
    for (const b of ['Gildan', 'Bella + Canvas', 'Next Level', 'Comfort Colors']) expect(brands.has(b)).toBe(true);
    expect(all.find((p) => p.id === DEFAULT_PALETTE_ID)).toBeTruthy();
    for (const p of all) {
      expect(p.builtIn).toBe(true);
      expect(p.colors.length).toBeGreaterThan(0);
      for (const c of p.colors) { expect(c.name).toBeTruthy(); expect(c.hex).toMatch(/^#[0-9a-f]{6}$/); }
      expect(new Set(p.colors.map((c) => c.name.toLowerCase())).size).toBe(p.colors.length);   // no duplicate names
    }
    expect(new Set(all.map((p) => p.id)).size).toBe(all.length);
    expect(BRAND_PALETTES.length).toBe(all.length);
  });

  it('say where a palette is from in its label', () => {
    expect(paletteLabel(builtInPalettes().find((p) => p.id === 'gildan-5000'))).toMatch(/^Gildan 5000 · /);
  });
});

describe('cleaning what the user types or imports', () => {
  it('keeps valid colours, fixes hex, drops bad rows, the later duplicate wins', () => {
    const out = cleanColors([{ name: ' Navy ', hex: '123' }, { name: 'Bad', hex: 'red' }, { name: '', hex: '#fff' }, ['Gold', '#EEAD1A'], { name: 'navy', hex: '#000080' }, 5, null]);
    expect(out).toEqual([{ name: 'navy', hex: '#000080' }, { name: 'Gold', hex: '#eead1a' }]);
  });

  it('makes a my-palette only from something with content, and gives it a safe id', () => {
    expect(cleanPalette(null)).toBeNull();
    expect(cleanPalette({})).toBeNull();
    const p = cleanPalette({ brand: 'Hanes', style: 'Beefy-T', colors: [['Black', '#000']] });
    expect(p).toMatchObject({ brand: 'Hanes', style: 'Beefy-T', builtIn: false, colors: [{ name: 'Black', hex: '#000000' }] });
    expect(p.id).toMatch(/^u-[a-z0-9]+$/);
    expect(cleanPalette({ colors: [['Red', '#f00']] }).brand).toBe('My brand');
  });

  it('copies a built-in palette into an editable one without touching the original', () => {
    const src = builtInPalettes()[0];
    const copy = copyPalette(src);
    expect(copy.builtIn).toBe(false);
    expect(copy.id).not.toBe(src.id);
    expect(copy.style).toBe(`${src.style} (mine)`);
    expect(copy.colors).toEqual(src.colors);
    copy.colors[0].hex = '#123456';
    expect(src.colors[0].hex).not.toBe('#123456');
  });
});

describe('saving in the browser', () => {
  const fake = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), m }; };

  it('round-trips palettes, ticked colours and the last palette', () => {
    const s = fake();
    const mine = cleanPalette({ brand: 'Hanes', style: '5250', colors: [['Black', '#000000'], ['Navy', '#1a2330']] });
    const state = { palettes: [mine], selection: { [mine.id]: ['Navy'], 'gildan-5000': ['White', 'Black'] }, last: mine.id };
    expect(saveState(state, s)).toBe(true);
    expect(loadState(s)).toEqual(state);
    expect(s.m.has(STORE_KEY)).toBe(true);
  });

  it('survives garbage, tampering and a missing or full storage', () => {
    expect(loadState({ getItem: () => 'not json' })).toEqual(emptyState());
    expect(loadState({ getItem: () => null })).toEqual(emptyState());
    expect(loadState({ getItem: () => { throw new Error('blocked'); } })).toEqual(emptyState());
    expect(saveState(emptyState(), { setItem: () => { throw new Error('full'); } })).toBe(false);
    const hostile = parseState(JSON.stringify({
      palettes: [{ id: '../../x', brand: 'A', colors: [['Red', '#f00']] }, { id: 'u-ok1', brand: 'B', colors: [['Blue', '#00f'], ['Bad', 'zz']] }, { id: 'u-ok1', brand: 'dup', colors: [['X', '#000']] }],
      selection: { a: ['x', 5, null], b: 'nope' }, last: 7,
    }));
    expect(hostile.palettes.map((p) => p.id)).toEqual(['u-ok1']);
    expect(hostile.palettes[0].colors).toEqual([{ name: 'Blue', hex: '#0000ff' }]);
    expect(hostile.selection).toEqual({ a: ['x'] });
    expect(hostile.last).toBe(DEFAULT_PALETTE_ID);
  });
});

describe('editing and saving palettes', () => {
  const start = () => emptyState();
  const run = (state, ...actions) => actions.reduce(reducePalettes, state);
  const names = (p) => p.colors.map((c) => c.name);

  it('ticks colours per palette and remembers them', () => {
    let s = run(start(), { type: 'tick', id: 'gildan-5000', name: 'Black', on: true }, { type: 'tick', id: 'gildan-5000', name: 'Navy', on: true },
      { type: 'tick', id: 'gildan-64000', name: 'Black', on: true }, { type: 'tick', id: 'gildan-5000', name: 'Black', on: false });
    expect(s.selection).toEqual({ 'gildan-5000': ['Navy'], 'gildan-64000': ['Black'] });
    expect(tickedColors(s, findPalette(s, 'gildan-5000')).map((c) => c.name)).toEqual(['Navy']);
    s = run(s, { type: 'tickMany', id: 'gildan-5000', names: ['White', 'Red', 'Not a colour'] });
    expect(s.selection['gildan-5000']).toEqual(['White', 'Red']);
    expect(tickedColors(s, findPalette(s, 'gildan-5000')).map((c) => c.name)).toEqual(['Red', 'White']);   // palette order
  });

  it('switches palettes, ignoring ones that do not exist', () => {
    expect(run(start(), { type: 'select', id: 'bella-canvas-3001' }).last).toBe('bella-canvas-3001');
    expect(run(start(), { type: 'select', id: 'nope' }).last).toBe(DEFAULT_PALETTE_ID);
    expect(activePalette({ ...start(), last: 'zzz' }).id).toBe(DEFAULT_PALETTE_ID);
  });

  it('editing a built-in palette edits a copy and leaves the built-in alone', () => {
    const before = findPalette(start(), 'gildan-5000').colors.length;
    let s = run(start(), { type: 'tick', id: 'gildan-5000', name: 'White', on: true },
      { type: 'addColor', id: 'gildan-5000', name: 'Our Maroon', hex: '#5b1a2c' });
    expect(s.palettes).toHaveLength(1);
    const mine = s.palettes[0];
    expect(s.last).toBe(mine.id);
    expect(mine.builtIn).toBe(false);
    expect(mine.colors).toHaveLength(before + 1);
    expect(mine.colors.find((c) => c.name === 'Our Maroon').hex).toBe('#5b1a2c');
    expect(s.selection[mine.id].sort()).toEqual(['Our Maroon', 'White']);     // ticks carried over, new colour ticked
    expect(findPalette(start(), 'gildan-5000').colors).toHaveLength(before);   // built-in untouched
    // Further edits go to the same copy, not a new one.
    s = run(s, { type: 'editColor', id: mine.id, name: 'Our Maroon', patch: { hex: '#6b2a3c' } }, { type: 'addColor', id: mine.id, name: 'Gold Rush', hex: 'fc0' });
    expect(s.palettes).toHaveLength(1);
    expect(s.palettes[0].colors.find((c) => c.name === 'Our Maroon').hex).toBe('#6b2a3c');
    expect(s.palettes[0].colors.find((c) => c.name === 'Gold Rush').hex).toBe('#ffcc00');
  });

  it('renames, recolours and removes colours, keeping the ticks right', () => {
    let s = run(start(), { type: 'newPalette', brand: 'Hanes', style: '5250' });
    const id = s.palettes[0].id;
    s = run(s, { type: 'addColor', id, name: 'Black', hex: '#000' }, { type: 'addColor', id, name: 'Navy', hex: '#1a2330' }, { type: 'addColor', id, name: 'Red', hex: '#d80019' });
    expect(s.selection[id]).toEqual(['Black', 'Navy', 'Red']);
    s = run(s, { type: 'editColor', id, name: 'Navy', patch: { name: 'Deep Navy' } });
    expect(names(s.palettes[0])).toEqual(['Black', 'Deep Navy', 'Red']);
    expect(s.selection[id]).toEqual(['Black', 'Deep Navy', 'Red']);
    s = run(s, { type: 'editColor', id, name: 'Black', patch: { hex: 'not a colour', name: '   ' } });      // bad input changes nothing
    expect(s.palettes[0].colors[0]).toEqual({ name: 'Black', hex: '#000000' });
    s = run(s, { type: 'removeColor', id, name: 'Red' });
    expect(names(s.palettes[0])).toEqual(['Black', 'Deep Navy']);
    expect(s.selection[id]).toEqual(['Black', 'Deep Navy']);
    s = run(s, { type: 'addColor', id, name: 'black', hex: '#111111' });                                    // same name: replaced, not doubled
    expect(s.palettes[0].colors.filter((c) => c.name.toLowerCase() === 'black')).toEqual([{ name: 'black', hex: '#111111' }]);
    expect(run(s, { type: 'addColor', id, name: '', hex: '#fff' })).toBe(s);
    expect(run(s, { type: 'addColor', id, name: 'X', hex: 'zz' })).toBe(s);
  });

  it('makes, renames, copies and deletes my palettes', () => {
    let s = run(start(), { type: 'newPalette', brand: 'Fruit of the Loom', style: 'HD Cotton' });
    const id = s.palettes[0].id;
    expect(s.last).toBe(id);
    s = run(s, { type: 'rename', id, brand: 'Fruit of the Loom', style: 'HD Cotton 3930R', name: 'Adult tee' });
    expect(s.palettes[0]).toMatchObject({ style: 'HD Cotton 3930R', name: 'Adult tee' });
    expect(run(s, { type: 'rename', id: 'gildan-5000', style: 'x' })).toBe(s);                                // built-ins cannot be renamed
    s = run(s, { type: 'copy', id: 'gildan-5000' });
    expect(s.palettes).toHaveLength(2);
    expect(s.palettes[1].style).toBe('5000 (mine)');
    s = run(s, { type: 'delete', id: s.palettes[1].id });
    expect(s.palettes.map((p) => p.id)).toEqual([id]);
    expect(s.last).toBe(DEFAULT_PALETTE_ID);
    expect(run(s, { type: 'delete', id: 'gildan-5000' })).toBe(s);
    s = run(s, { type: 'delete', id });
    expect(s.palettes).toEqual([]);
    expect(Object.keys(s.selection)).not.toContain(id);
  });

  it('adds imported palettes, up to the limit', () => {
    const imported = importPalettes(exportPalettes([cleanPalette({ brand: 'A', style: '1', colors: [['Red', '#f00']] }), cleanPalette({ brand: 'B', style: '2', colors: [['Blue', '#00f']] })]));
    const s = run(start(), { type: 'import', palettes: imported });
    expect(s.palettes.map((p) => p.brand)).toEqual(['A', 'B']);
    expect(s.last).toBe(s.palettes[0].id);
    const full = { ...start(), palettes: Array.from({ length: 60 }, () => cleanPalette({ brand: 'X', colors: [['A', '#000']] })) };
    expect(run(full, { type: 'import', palettes: imported })).toBe(full);
    expect(run(full, { type: 'newPalette' })).toBe(full);
    expect(run(full, { type: 'copy', id: 'gildan-5000' })).toBe(full);
    expect(run(full, { type: 'addColor', id: 'gildan-5000', name: 'X', hex: '#000' })).toBe(full);
  });

  it('lists built-in palettes first, then mine', () => {
    const s = run(start(), { type: 'newPalette', brand: 'Mine' });
    const all = allPalettes(s);
    expect(all[all.length - 1].brand).toBe('Mine');
    expect(all[0].builtIn).toBe(true);
  });
});

describe('sharing palettes', () => {
  it('exports and imports with fresh ids, and refuses other files', () => {
    const mine = cleanPalette({ brand: 'Hanes', style: '5250', name: 'Beefy', colors: [['Black', '#000000']] });
    const back = importPalettes(exportPalettes([mine]));
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({ brand: 'Hanes', style: '5250', name: 'Beefy', colors: mine.colors });
    expect(back[0].id).not.toBe(mine.id);
    expect(() => importPalettes('nope')).toThrow(/not valid JSON/);
    expect(() => importPalettes('{"a":1}')).toThrow(/not a Size Generator palette export/);
    expect(() => importPalettes(JSON.stringify({ kind: 'size-generator-palettes', palettes: [{ colors: [] }] }))).toThrow(/no palettes with colours/);
  });
});

describe('colour names in file names', () => {
  const colors = [{ name: 'White', hex: '#fff' }, { name: 'Navy', hex: '#000' }, { name: 'Heather Navy', hex: '#000' }, { name: 'Antique Cherry Red', hex: '#000' }];

  it('finds the colour a file name already says, preferring the longest name', () => {
    expect(findColorInName('White-Hoodie-Front-Medium.png', colors).name).toBe('White');
    expect(findColorInName('Heather_Navy tee.png', colors).name).toBe('Heather Navy');
    expect(findColorInName('antique-cherry-red-L.png', colors).name).toBe('Antique Cherry Red');
    expect(findColorInName('Whitelock-front.png', colors)).toBeNull();
    expect(findColorInName('', colors)).toBeNull();
  });

  it('puts another colour in the name', () => {
    expect(stemForColor('White-Hoodie-Front-Medium', 'White', 'Antique Cherry Red')).toBe('Antique-Cherry-Red-Hoodie-Front-Medium');
    expect(stemForColor('Tee Heather Navy Front', 'Heather Navy', 'Sport Grey')).toBe('Tee Sport-Grey Front');
    expect(stemForColor('Hoodie-Front-Medium', 'White', 'Black')).toBe('Hoodie-Front-Medium-Black');
    expect(stemForColor('Hoodie', null, 'Black/Gold!')).toBe('Hoodie-BlackGold');
    expect(fileSafe('  ')).toBe('Color');
  });
});
