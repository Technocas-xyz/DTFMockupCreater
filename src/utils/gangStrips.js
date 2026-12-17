// ── Custom strips on a gang sheet ───────────────────────────────────────────
// A strip is an uploaded image (a divider, a name band…) that goes across the
// roll at a position in the artwork list: "after image 5", or "after every 5
// images". The packing engine is not touched. The artwork list is cut at the
// strips, each group is packed exactly as the page packs a whole sheet, and
// the groups and strips are stacked down the roll in order:
//
//     group 1 (images 1–5, packed) · strip · group 2 (images 6–10, packed) · strip …
//
// Each strip is centred across the printable width. A stack that would run
// past the sheet's maximum height carries on on the next sheet, as usual. A
// strip marked `repeatNext` is also put across the top of every next sheet.

/** Positions (number of artworks before it) where a strip goes, for `count` artworks. */
export function stripPositions(strip, count) {
  if (strip.every > 0) {
    const out = [];
    for (let p = strip.every; p < count; p += strip.every) out.push(p);
    return out;
  }
  return [Math.max(0, Math.min(count, Math.round(strip.after || 0)))];
}

/** Every strip placement in roll order: [{ at, strip }]. */
export function stripPlacements(strips, count) {
  const out = [];
  strips.forEach((strip, order) => {
    for (const at of stripPositions(strip, count)) out.push({ at, order, strip });
  });
  return out.sort((a, b) => a.at - b.at || a.order - b.order);
}

/**
 * Lay out `artworks` with `strips` placed among them.
 *
 * `packGroup(groupArtworks, innerMargins)` is the page's own layout function;
 * it returns { sheets: [{ items, totalHeight }], strategy }. It is called with
 * top and bottom margins of 0: the sheet's top and bottom margins are added
 * once per sheet here, and the vertical gap separates the stacked pieces.
 */
export function layoutWithStrips(artworks, strips, { sheetWidth, vGap, margins, maxHeight, packGroup }) {
  const marg = margins || { top: 0, bottom: 0, left: 0, right: 0 };
  const usable = sheetWidth - marg.left - marg.right;

  const stripPiece = (strip) => {
    const k = strip.widthInches > usable ? usable / strip.widthInches : 1;
    const w = strip.widthInches * k;
    const h = strip.heightInches * k;
    if (!(w > 0 && h > 0)) return null;
    return {
      height: h, stripId: strip.id,
      items: [{ artworkId: `strip-${strip.id}`, isStrip: true, stripId: strip.id, dataUrl: strip.dataUrl,
        x: marg.left + (usable - w) / 2, y: 0, w, h, rotated: false }],
    };
  };

  // Strips set to repeat go across the top of every sheet after the first.
  // So that a packed group still fits on a sheet below them, groups are packed
  // with that much room held back at the top (as a top margin, which the
  // engine already supports) and moved up again afterwards.
  const repeats = strips.filter((s) => s.repeatNext).map(stripPiece).filter(Boolean);
  const reserve = repeats.length
    ? marg.top + marg.bottom + repeats.reduce((sum, p) => sum + p.height + vGap, 0)
    : 0;
  const inner = { ...marg, top: reserve, bottom: 0 };
  const pieces = [];
  let strategy = null;

  const addGroup = (group) => {
    if (!group.length) return;
    const r = packGroup(group, inner);
    if (!strategy && r.strategy) strategy = r.strategy;
    for (const s of r.sheets) {
      if (!s.items.length) continue;
      pieces.push({ items: s.items.map((it) => ({ ...it, y: it.y - reserve })), height: s.totalHeight - reserve });
    }
  };

  let start = 0;
  for (const { at, strip } of stripPlacements(strips, artworks.length)) {
    addGroup(artworks.slice(start, at));
    start = Math.max(start, at);
    const piece = stripPiece(strip);
    if (piece) pieces.push(piece);
  }
  addGroup(artworks.slice(start));

  const room = (maxHeight || Infinity) - marg.top - marg.bottom;
  const sheets = [];
  let cur = null;
  const close = () => { if (cur) sheets.push({ items: cur.items, totalHeight: marg.top + cur.used + marg.bottom }); cur = null; };
  const place = (piece) => {
    const gap = cur.items.length ? vGap : 0;
    const top = marg.top + cur.used + gap;
    for (const it of piece.items) cur.items.push({ ...it, y: it.y + top });
    cur.used += gap + piece.height;
  };
  for (const piece of pieces) {
    if (cur && cur.used + vGap + piece.height > room + 0.001) close();
    if (!cur) {
      cur = { items: [], used: 0 };
      // A sheet after the first opens with the repeating strips, unless the
      // piece starting it is one of them anyway.
      if (sheets.length) for (const r of repeats) if (r.stripId !== piece.stripId) place(r);
    }
    place(piece);
  }
  close();
  if (!sheets.length) return { sheets: [{ items: [], totalHeight: 0 }], totalSheets: 1, strategy };
  return { sheets, totalSheets: sheets.length, strategy };
}
