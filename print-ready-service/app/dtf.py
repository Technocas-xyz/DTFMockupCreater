"""Step 7 — DTF preparation.

Standard DTF behaviour, the same way RIP software (Cadlink, AcroRIP, …) builds
it by default:

* White underbase = the artwork's alpha (white density follows opacity),
  choked inward so white can never peek out past the colour layer.
* Spread grows the colour layer outward over the underbase. Default 0, because
  spreading changes the artwork's outline.
* Minimum-detail validation flags lines and dots too small to transfer, and
  details the choke removes from the underbase entirely (they would print with
  no white behind them).
* Transparency verification confirms the file is genuinely transparent around
  the artwork and reports semi-transparent areas, which DTF reproduces poorly.

The underbase is produced as a separate grayscale file and a preview. The
print file itself stays a normal RGBA PNG for the RIP.
"""
import cv2
import numpy as np

from .imaging import border_values, ellipse, odd


def _status(checks):
    if any(c["status"] == "fail" for c in checks):
        return "fail"
    if any(c["status"] == "warn" for c in checks):
        return "warn"
    return "pass"


def prepare(rgb, alpha, opts, ppi, trimmed=False):
    px_mm = ppi / 25.4
    report = {"px_per_mm": round(px_mm, 2), "checks": []}
    checks = report["checks"]

    # Spread (colour layer). rgb is bled, so newly covered pixels already
    # carry the neighbouring artwork colour.
    spread_px = int(round(opts.spread_mm * px_mm))
    if spread_px > 0:
        alpha = cv2.dilate(alpha, ellipse(2 * spread_px + 1))
    report["spread_px"] = spread_px

    # Underbase
    choke_px = int(round(opts.choke_mm * px_mm))
    underbase = None
    if opts.underbase:
        ub = alpha.copy()
        if choke_px > 0:
            ub = cv2.erode(ub, ellipse(2 * choke_px + 1))
        underbase = np.clip(np.rint(ub * 255), 0, 255).astype(np.uint8)
    report["choke_px"] = choke_px
    report["underbase"] = "generated from alpha, choked" if opts.underbase else "not generated"

    # ── Transparency verification ──
    a8 = np.clip(np.rint(alpha * 255), 0, 255).astype(np.uint8)
    total = a8.size
    content = int(np.count_nonzero(a8))
    semi = int(np.count_nonzero((a8 > 0) & (a8 < 255)))
    border_clear = float(np.count_nonzero(border_values(a8) == 0)) / border_values(a8).size * 100
    coverage = content / total * 100

    if content == 0:
        checks.append({"id": "transparency", "status": "fail", "label": "Transparency",
                       "message": "The image is empty after processing."})
    elif coverage >= 99.9:
        checks.append({"id": "transparency", "status": "fail", "label": "Transparency",
                       "message": "No transparent area: the whole rectangle will print."})
    else:
        checks.append({"id": "transparency", "status": "pass", "label": "Transparency",
                       "message": f"Alpha channel present; {100 - coverage:.1f}% of the canvas is transparent."})
    if trimmed:
        # Trimmed on purpose: the canvas is the artwork's own size, so it
        # touches every edge. The gang sheet adds the gap between designs.
        checks.append({"id": "border", "status": "pass", "label": "Canvas edge",
                       "message": "Canvas trimmed to the artwork, so the artwork reaches the canvas edge by design."})
    else:
        checks.append({"id": "border", "status": "pass" if border_clear >= 99 else "warn", "label": "Canvas edge",
                       "message": f"{border_clear:.1f}% of the canvas edge is transparent."
                       + ("" if border_clear >= 99 else " Artwork touching the edge may be cut on the gang sheet.")})
    semi_pct = semi / max(content, 1) * 100
    checks.append({"id": "semi", "status": "pass" if semi_pct <= 15 else "warn", "label": "Semi-transparency",
                   "message": f"{semi_pct:.1f}% of the artwork is semi-transparent."
                   + ("" if semi_pct <= 15 else " Soft or faded areas print with reduced white and may look washed out.")})

    # ── Minimum detail ──
    mask = (a8 >= 128).astype(np.uint8)
    overlay_parts = {}
    if mask.any():
        min_line_px = max(2, int(round(opts.min_line_mm * px_mm)))
        opened = cv2.morphologyEx(mask, cv2.MORPH_OPEN, ellipse(min_line_px))
        thin = (mask > 0) & (opened == 0)
        # Corners of large shapes also disappear in an opening; only count thin
        # pixels that are genuinely away from any wide area.
        if opened.any():
            far = cv2.distanceTransform((opened == 0).astype(np.uint8), cv2.DIST_L2, 3)
            thin &= far > min_line_px * 0.5
        thin_pct = float(np.count_nonzero(thin)) / max(np.count_nonzero(mask), 1) * 100
        checks.append({"id": "min_line", "status": "pass" if thin_pct < 0.5 else "warn",
                       "label": f"Lines ≥ {opts.min_line_mm} mm",
                       "message": f"{thin_pct:.2f}% of the artwork is thinner than {opts.min_line_mm} mm "
                                  f"({min_line_px}px)." + ("" if thin_pct < 0.5 else
                                                          " These lines may break up or not transfer.")})
        overlay_parts["thin"] = thin

        dot_px = opts.min_dot_mm * px_mm
        min_area = max(4, int(np.pi * (dot_px / 2) ** 2))
        n, labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
        areas = stats[1:, cv2.CC_STAT_AREA]
        small_ids = np.flatnonzero(areas < min_area) + 1
        checks.append({"id": "min_dot", "status": "pass" if small_ids.size == 0 else "warn",
                       "label": f"Dots ≥ {opts.min_dot_mm} mm",
                       "message": f"{small_ids.size:,} separate element(s) smaller than a {opts.min_dot_mm} mm dot."})
        if small_ids.size:
            lut = np.zeros(n, bool)
            lut[small_ids] = True
            overlay_parts["small"] = lut[labels]

        if underbase is not None:
            present = np.unique(labels[(underbase >= 128) & (mask > 0)])
            all_ids = np.arange(1, n)
            lost_ids = np.setdiff1d(all_ids, present)
            lost_area = int(areas[lost_ids - 1].sum()) if lost_ids.size else 0
            checks.append({"id": "underbase_loss", "status": "pass" if lost_ids.size == 0 else "warn",
                           "label": "Underbase coverage",
                           "message": "Every element keeps white underneath after the choke." if lost_ids.size == 0 else
                           f"{lost_ids.size:,} small element(s) ({lost_area:,}px) lose all white after a "
                           f"{opts.choke_mm} mm choke and will print without underbase."})
            if lost_ids.size:
                lut = np.zeros(n, bool)
                lut[lost_ids] = True
                overlay_parts["lost"] = lut[labels]
        del labels

    report["status"] = _status(checks)
    report["semi_transparent_pct"] = round(semi_pct, 2)
    report["coverage_pct"] = round(coverage, 2)
    return alpha, underbase, overlay_parts, report


def detail_overlay(rgb, alpha, parts, grow_px=3):
    """Faded artwork with problem areas painted: red = thin lines,
    orange = tiny dots, magenta = no underbase. `grow_px` widens the marks so
    they stay visible once the overlay is reduced to preview size."""
    out = (rgb * 0.35 + 0.65).astype(np.float32)
    a = alpha.copy()
    colours = {"thin": (0.9, 0.1, 0.1), "small": (1.0, 0.55, 0.0), "lost": (0.85, 0.0, 0.85)}
    kernel = ellipse(odd(grow_px))
    for key, colour in colours.items():
        m = parts.get(key)
        if m is not None and m.any():
            grown = cv2.dilate(m.astype(np.uint8), kernel) > 0
            out[grown] = colour
            a[grown] = 1.0
    return out, a
