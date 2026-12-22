import React, { useMemo, useRef, useState } from 'react';
import { BRAND_PALETTES_FETCHED } from '../constants/brandPalettes.generated.js';
import {
  activePalette, allPalettes, exportPalettes, importPalettes, paletteLabel,
} from '../utils/brandPalettes';
import { normalizeHex } from '../utils/recolor';

// The "4 · Colours" card of the Size Generator: pick a brand's palette, tick the
// colours to make, and keep your own palettes. All the changes go through
// reducePalettes (utils/brandPalettes.js); this file only draws and dispatches.

// A text box that keeps what is typed until you leave it (or press Enter), so a
// name can be cleared and retyped without the palette changing on every key.
function CommitText({ value, onCommit, className, label }) {
  const [draft, setDraft] = useState(null);
  const shown = draft ?? value;
  const done = () => { if (draft !== null && draft !== value) onCommit(draft); setDraft(null); };
  return (
    <input
      className={className} value={shown} aria-label={label}
      onChange={(e) => setDraft(e.target.value)} onBlur={done}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') { setDraft(null); e.currentTarget.blur(); } }}
    />
  );
}

const Chip = React.memo(function Chip({ color, on, thumb, editing, disabled, onTick, onEdit, onRemove }) {
  return (
    <li className={`sg-chip ${on ? 'on' : ''}`}>
      <label className="sg-chip-main">
        <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => onTick(color.name, e.target.checked)} aria-label={`Make ${color.name}`} />
        <span className="sg-chip-thumb">{thumb ? <img src={thumb} alt="" /> : <span className="sg-chip-fallback" style={{ background: color.hex }} />}</span>
        {!editing && (
          <span className="sg-chip-text">
            <b title={color.name}><span className="sg-swatch" style={{ background: color.hex }} />{color.name}</b>
            <small>{color.hex}</small>
          </span>
        )}
      </label>
      {editing && (
        <div className="sg-chip-edit">
          <CommitText value={color.name} label={`Name of ${color.name}`} onCommit={(name) => onEdit(color.name, { name })} />
          <span className="sg-chip-hex">
            <input type="color" value={color.hex} aria-label={`Colour of ${color.name}`} onChange={(e) => onEdit(color.name, { hex: e.target.value })} />
            <CommitText value={color.hex} label={`Hex of ${color.name}`} onCommit={(hex) => onEdit(color.name, { hex })} />
          </span>
          <button className="sg-chip-x" onClick={() => onRemove(color.name)} title="Remove this colour" aria-label={`Remove ${color.name}`}>×</button>
        </div>
      )}
    </li>
  );
});

function SizeGeneratorColors({ state, dispatch, thumbFor, base, disabled, onMessage }) {
  const active = activePalette(state);
  const all = useMemo(() => allPalettes(state), [state]);
  const brands = useMemo(() => {
    const out = new Map();
    for (const p of all) if (p.builtIn) out.set(p.brand, [...(out.get(p.brand) || []), p]);
    return [...out.entries()];
  }, [all]);
  const mine = all.filter((p) => !p.builtIn);
  const ticked = useMemo(() => new Set(state.selection[active.id] || []), [state.selection, active.id]);

  const [filter, setFilter] = useState('');
  const [editing, setEditing] = useState(false);
  const [add, setAdd] = useState({ name: '', hex: '#808080' });
  const [fresh, setFresh] = useState(null);                 // { brand, style } while naming a new palette
  const [confirmDelete, setConfirmDelete] = useState(false);
  const importRef = useRef(null);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? active.colors.filter((c) => c.name.toLowerCase().includes(q) || c.hex.includes(q)) : active.colors;
  }, [active, filter]);

  const tick = (name, on) => dispatch({ type: 'tick', id: active.id, name, on });
  const edit = (name, patch) => dispatch({ type: 'editColor', id: active.id, name, patch });
  const remove = (name) => dispatch({ type: 'removeColor', id: active.id, name });

  const addColor = () => {
    const hex = normalizeHex(add.hex);
    if (!add.name.trim() || !hex) { onMessage('Give the colour a name and a hex code such as #1a2330.'); return; }
    dispatch({ type: 'addColor', id: active.id, name: add.name, hex });
    setAdd({ name: '', hex: add.hex });
  };

  const doImport = async (file) => {
    if (!file) return;
    try { dispatch({ type: 'import', palettes: importPalettes(await file.text()) }); onMessage(''); } catch (e) { onMessage(e.message); }
  };
  const doExport = () => {
    const blob = new Blob([exportPalettes(mine)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'size-generator-palettes.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  };

  return (
    <section className="sg-card sg-colors">
      <h3>4 · Colours <small>(optional)</small></h3>

      <div className="sg-colors-top">
        <label>Brand and style
          <select value={active.id} onChange={(e) => { dispatch({ type: 'select', id: e.target.value }); setEditing(false); setConfirmDelete(false); }}>
            {brands.map(([brand, list]) => (
              <optgroup key={brand} label={brand}>{list.map((p) => <option key={p.id} value={p.id}>{paletteLabel(p)} ({p.colors.length})</option>)}</optgroup>
            ))}
            {mine.length > 0 && (
              <optgroup label="My palettes">{mine.map((p) => <option key={p.id} value={p.id}>{paletteLabel(p)} ({p.colors.length})</option>)}</optgroup>
            )}
          </select>
        </label>
        <div className="sg-base-color" title="The colour of the garment in your image, measured from its pixels">
          <span className="sg-swatch" style={{ background: base.hex }} />
          <span>Your image is <b>{base.hex}</b>{base.nearest ? <> · closest in this palette: <b>{base.nearest.name}</b></> : null}</span>
        </div>
      </div>

      <div className="sg-colors-tools">
        <input className="sg-search" placeholder="Find a colour…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Find a colour" />
        <button className="sg-btn" disabled={disabled} onClick={() => dispatch({ type: 'tickMany', id: active.id, names: [...new Set([...ticked, ...shown.map((c) => c.name)])] })}>{filter ? 'Tick shown' : 'Tick all'}</button>
        <button className="sg-btn" disabled={disabled} onClick={() => dispatch({ type: 'tickMany', id: active.id, names: [] })}>None</button>
        <span className="sg-muted">{ticked.size} of {active.colors.length} ticked</span>
      </div>

      {active.colors.length === 0 && <p className="sg-warn">This palette has no colours yet. Add one below.</p>}
      <ul className="sg-chips">
        {shown.map((c) => (
          <Chip key={c.name} color={c} on={ticked.has(c.name)} thumb={thumbFor(c.hex)} editing={editing} disabled={disabled}
            onTick={tick} onEdit={edit} onRemove={remove} />
        ))}
      </ul>
      {filter && shown.length === 0 && <p className="sg-hint">No colour matches &ldquo;{filter}&rdquo;.</p>}

      <div className="sg-colors-edit">
        <button className={`sg-btn ${editing ? 'sg-btn-on' : ''}`} onClick={() => setEditing(!editing)}
          title={active.builtIn ? 'Editing makes your own copy of this palette; the built-in one stays as it is' : 'Rename, recolour or remove colours'}>
          {editing ? 'Done editing' : 'Edit colours'}
        </button>
        <span className="sg-add">
          <input placeholder="New colour name" value={add.name} onChange={(e) => setAdd({ ...add, name: e.target.value })} aria-label="New colour name"
            onKeyDown={(e) => { if (e.key === 'Enter') addColor(); }} />
          <input type="color" value={normalizeHex(add.hex) || '#808080'} onChange={(e) => setAdd({ ...add, hex: e.target.value })} aria-label="New colour" />
          <input className="sg-add-hex" value={add.hex} onChange={(e) => setAdd({ ...add, hex: e.target.value })} aria-label="New colour hex" />
          <button className="sg-btn" onClick={addColor}>Add colour</button>
        </span>
      </div>

      <div className="sg-colors-manage">
        {fresh ? (
          <span className="sg-add">
            <input placeholder="Brand (e.g. Hanes)" value={fresh.brand} onChange={(e) => setFresh({ ...fresh, brand: e.target.value })} aria-label="Brand name" />
            <input placeholder="Style (e.g. 5250)" value={fresh.style} onChange={(e) => setFresh({ ...fresh, style: e.target.value })} aria-label="Style name" />
            <button className="sg-btn" onClick={() => { dispatch({ type: 'newPalette', ...fresh }); setFresh(null); setEditing(true); }}>Create</button>
            <button className="sg-btn" onClick={() => setFresh(null)}>Cancel</button>
          </span>
        ) : (
          <>
            <button className="sg-btn" onClick={() => setFresh({ brand: '', style: '' })}>New palette</button>
            <button className="sg-btn" onClick={() => dispatch({ type: 'copy', id: active.id })} title="Keep a copy under My palettes to change freely">Copy to my palettes</button>
            <button className="sg-btn" onClick={() => importRef.current?.click()}>Import</button>
            <button className="sg-btn" onClick={doExport} disabled={!mine.length} title="Download my palettes as a file to share or back up">Export mine</button>
            {!active.builtIn && (confirmDelete
              ? <button className="sg-btn sg-btn-danger" onClick={() => { dispatch({ type: 'delete', id: active.id }); setConfirmDelete(false); setEditing(false); }}>Really delete?</button>
              : <button className="sg-btn" onClick={() => setConfirmDelete(true)}>Delete palette</button>)}
          </>
        )}
        <input ref={importRef} type="file" accept=".json,application/json" hidden onChange={(e) => { doImport(e.target.files[0]); e.target.value = ''; }} />
      </div>

      {!active.builtIn && !fresh && (
        <div className="sg-rename">
          <label>Brand<CommitText value={active.brand} label="Brand" onCommit={(brand) => dispatch({ type: 'rename', id: active.id, brand })} /></label>
          <label>Style<CommitText value={active.style} label="Style" onCommit={(style) => dispatch({ type: 'rename', id: active.id, style })} /></label>
        </div>
      )}

      <p className="sg-hint">
        {active.builtIn
          ? <>Brand colours from Printful&apos;s catalogue ({BRAND_PALETTES_FETCHED}). The hex codes are screen versions of each dye, so edit any that differ from your swatches. Your changes and ticked colours are saved in this browser. </>
          : <>This is your palette, saved in this browser. Use Export to move it to another computer. </>}
        Each ticked colour is made for every ticked size, and the cloth is recoloured to exactly that code with the folds and shadows kept. A plain, light blank gives the best result.
      </p>
    </section>
  );
}

export default SizeGeneratorColors;
