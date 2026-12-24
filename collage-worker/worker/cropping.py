"""Split a Sunburst collage into its artworks. Pure image logic, no database.

Geometry starts from the grid the plan asked for (cols x rows of equal cells) and
then moves every inner boundary to the middle of the nearest blank gutter, so a
grid the model drew slightly off still crops cleanly. A boundary with no blank
gutter nearby means artwork runs across it (overlap); that is reported, not hidden.

Crops are cut from the original pixels: never resized, never re-encoded lossy.
"""
from __future__ import annotations

import io
from dataclasses import dataclass, field

import numpy as np
from PIL import Image

DEFAULTS = {
    "bg_tolerance": 24,        # max per-channel difference from the background that still counts as background
    "search_pct": 0.12,        # how far (fraction of a cell) a boundary may move to find a gutter
    "padding_pct": 0.04,       # margin kept around the artwork, fraction of the cell size
    "min_fill": 0.004,         # below this share of foreground pixels a cell is "empty"
    "center_tolerance": 0.25,  # content centre further than this (fraction of cell) from the cell centre is "off_center"
    "noise_px": 2,             # rows/columns with at most this many foreground pixels count as blank
    "aspect_tolerance": 0.03,  # returned image aspect vs requested size
}


@dataclass
class Cell:
    index: int                 # 1-based, reading order
    row: int
    col: int
    cell_box: tuple            # (left, top, right, bottom) in source pixels
    content_box: tuple | None  # tight box of the artwork, or None when empty
    crop_box: tuple | None     # what is saved: content box + padding, clamped to the cell
    fill: float
    flags: list = field(default_factory=list)


@dataclass
class CropResult:
    width: int
    height: int
    background: tuple
    col_edges: list
    row_edges: list
    clean_cols: list           # per inner column boundary: a blank gutter was found
    clean_rows: list
    cells: list
    problems: list             # collage-level problems (count mismatch, aspect …)


def _background(rgb: np.ndarray) -> tuple:
    """Median colour of a 2 px frame around the sheet."""
    frame = np.concatenate([rgb[:2].reshape(-1, 3), rgb[-2:].reshape(-1, 3),
                            rgb[:, :2].reshape(-1, 3), rgb[:, -2:].reshape(-1, 3)])
    return tuple(int(v) for v in np.median(frame, axis=0))


def foreground_mask(img: Image.Image, tolerance: int) -> tuple[np.ndarray, tuple]:
    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
        rgba = np.asarray(img.convert("RGBA"))
        alpha = rgba[..., 3]
        if alpha.min() < 250:  # real transparency: alpha decides
            return alpha > 16, (0, 0, 0, 0)
        rgb = rgba[..., :3].astype(np.int16)
    else:
        rgb = np.asarray(img.convert("RGB")).astype(np.int16)
    bg = _background(rgb)
    diff = np.abs(rgb - np.array(bg, dtype=np.int16)).max(axis=2)
    return diff > tolerance, bg


def _snap(profile: np.ndarray, nominal: float, reach: int, noise: int) -> tuple[int, bool]:
    """Move a boundary to the centre of the widest blank run within reach of its nominal place."""
    lo, hi = max(int(nominal - reach), 1), min(int(nominal + reach), len(profile) - 1)
    blank_all = profile <= noise
    blank = blank_all[lo:hi]
    best, run_start, best_len = None, None, 0
    for i, b in enumerate(np.append(blank, False)):
        if b and run_start is None:
            run_start = i
        elif not b and run_start is not None:
            # A run that reaches the window edge continues outside it: measure the whole gutter,
            # so the boundary lands in its middle rather than in the middle of the visible part.
            start, end = lo + run_start, lo + i
            while start > 1 and blank_all[start - 1]:
                start -= 1
            while end < len(profile) - 1 and blank_all[end]:
                end += 1
            length = end - start
            centre = min(max((start + end) / 2, nominal - reach), nominal + reach)
            # widest run wins; on a tie, the one closer to the nominal position
            if length > best_len or (length == best_len and best is not None and abs(centre - nominal) < abs(best - nominal)):
                best, best_len = centre, length
            run_start = None
    if best is None:
        return int(round(nominal)), False
    return int(round(best)), True


def _bbox(mask: np.ndarray, noise: int):
    rows = np.where(mask.sum(axis=1) > noise)[0]
    cols = np.where(mask.sum(axis=0) > noise)[0]
    if not len(rows) or not len(cols):
        return None
    return int(cols[0]), int(rows[0]), int(cols[-1]) + 1, int(rows[-1]) + 1


def analyse(img: Image.Image, cols: int, rows: int, expected: int, *, requested_size: str | None = None,
            options: dict | None = None) -> CropResult:
    o = {**DEFAULTS, **(options or {})}
    w, h = img.size
    mask, bg = foreground_mask(img, int(o["bg_tolerance"]))
    noise = int(o["noise_px"])
    col_profile, row_profile = mask.sum(axis=0), mask.sum(axis=1)
    cw, ch = w / cols, h / rows

    col_edges, clean_cols = [0], []
    for k in range(1, cols):
        x, ok = _snap(col_profile, k * cw, int(cw * o["search_pct"]), noise)
        col_edges.append(x)
        clean_cols.append(ok)
    col_edges.append(w)
    row_edges, clean_rows = [0], []
    for k in range(1, rows):
        y, ok = _snap(row_profile, k * ch, int(ch * o["search_pct"]), noise)
        row_edges.append(y)
        clean_rows.append(ok)
    row_edges.append(h)

    problems = []
    if requested_size:
        try:
            rw, rh = (int(v) for v in requested_size.lower().split("x"))
            if abs((w / h) - (rw / rh)) / (rw / rh) > o["aspect_tolerance"]:
                problems.append(f"Image is {w}x{h} but {requested_size} was requested; the grid may not match")
        except ValueError:
            pass

    cells = []
    for r in range(rows):
        for c in range(cols):
            idx = r * cols + c + 1
            if idx > expected:
                break
            left, top, right, bottom = col_edges[c], row_edges[r], col_edges[c + 1], row_edges[r + 1]
            sub = mask[top:bottom, left:right]
            area = max(sub.size, 1)
            fill = float(sub.sum()) / area
            box = _bbox(sub, noise)
            cell = Cell(idx, r + 1, c + 1, (left, top, right, bottom), None, None, round(fill, 5))
            if box is None or fill < o["min_fill"]:
                cell.flags.append("empty")
                cells.append(cell)
                continue
            bl, bt, br, bb = box
            content = (left + bl, top + bt, left + br, top + bb)
            cell.content_box = content
            # Content touching a cell side: the sheet edge means cut off, an inner edge means it runs into the neighbour.
            touches = {"left": bl <= 0, "top": bt <= 0, "right": br >= right - left, "bottom": bb >= bottom - top}
            outer = {"left": c == 0, "top": r == 0, "right": c == cols - 1, "bottom": r == rows - 1}
            for side, hit in touches.items():
                if not hit:
                    continue
                if outer[side]:
                    cell.flags.append(f"clipped_{side}")
                else:
                    cell.flags.append(f"overlap_{side}")
            ccx, ccy = (content[0] + content[2]) / 2, (content[1] + content[3]) / 2
            if abs(ccx - (left + right) / 2) > (right - left) * o["center_tolerance"] or \
               abs(ccy - (top + bottom) / 2) > (bottom - top) * o["center_tolerance"]:
                cell.flags.append("off_center")
            pad = int(round(min(right - left, bottom - top) * o["padding_pct"]))
            cell.crop_box = (max(left, content[0] - pad), max(top, content[1] - pad),
                             min(right, content[2] + pad), min(bottom, content[3] + pad))
            cells.append(cell)

    found = sum(1 for c in cells if c.content_box)
    if found != expected:
        problems.append(f"Expected {expected} artworks, found {found}")
    if cols * rows < expected:
        problems.append(f"A {cols}x{rows} grid cannot hold {expected} artworks")
    return CropResult(w, h, bg[:3] if len(bg) > 3 else bg, col_edges, row_edges, clean_cols, clean_rows, cells, problems)


def cut(img: Image.Image, box: tuple) -> bytes:
    """Lossless PNG of one region at source resolution, keeping the source mode (alpha included)."""
    region = img.crop(box)
    if region.mode not in ("RGB", "RGBA", "L", "LA"):
        region = region.convert("RGBA")
    out = io.BytesIO()
    region.save(out, "PNG", optimize=True)
    return out.getvalue()


BLOCKING = ("empty", "clipped_", "overlap_")


def needs_review(cell: Cell) -> bool:
    """Flags that make a crop unusable without a person looking at it. off_center alone is a warning."""
    return any(f.startswith(BLOCKING) for f in cell.flags)
