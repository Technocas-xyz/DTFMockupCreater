"""Step 4 — Edge refinement.

Rules that protect the original artwork:

* Halo removal recolours *semi-transparent* fringe pixels only, using the
  colour of the solid artwork right next to them. Fully opaque pixels are never
  recoloured, so a deliberate white or black outline stays exactly as drawn,
  and no pixel's transparency is changed by this step.
* Jagged-edge smoothing only acts in a narrow band at the silhouette, and any
  stroke that smoothing would thin away is restored from the original alpha.
* Boundary clean-up removes only what cannot print: near-invisible alpha dust
  and isolated specks smaller than the configured size.
"""
import cv2
import numpy as np

from .imaging import ellipse, luminance, odd

ALPHA_FLOOR = 8 / 255      # below this nothing reaches the film
ALPHA_CEIL = 247 / 255     # above this a pixel is meant to be solid


def _remove_halos(rgb, alpha, radius_px):
    semi = (alpha > 0) & (alpha < 0.999)
    if not semi.any():
        return rgb, 0, 0
    wgt = (alpha >= 0.999).astype(np.float32)
    k = odd(max(5, radius_px * 2 + 1))
    den = cv2.blur(wgt, (k, k))
    num = cv2.blur(rgb * wgt[..., None], (k, k))
    ok = semi & (den > 0.02)
    if not ok.any():
        return rgb, 0, 0
    inner = num[ok] / den[ok][:, None]
    own = rgb[ok]
    li, lo = luminance(inner), luminance(own)
    light = (lo - li > 0.15) & (lo > 0.6)
    dark = (li - lo > 0.15) & (lo < 0.4)
    fix = light | dark
    out = rgb.copy()
    vals = own.copy()
    vals[fix] = inner[fix]
    out[ok] = vals
    return out, int(np.count_nonzero(light)), int(np.count_nonzero(dark))


def _smooth_jagged(alpha, sigma, reach_px):
    """Anti-alias a stair-stepped silhouette without moving or thinning it.

    `reach_px` (one source pixel, in output pixels) is the furthest the
    smoothed edge may extend beyond the original artwork: the true edge of a
    staircase lies within it, so anything further out is blur, not artwork.
    """
    solid = alpha >= 0.5
    limit = cv2.dilate(solid.astype(np.uint8), ellipse(odd(2 * reach_px + 1))) > 0
    edge = cv2.morphologyEx(solid.astype(np.uint8), cv2.MORPH_GRADIENT, np.ones((3, 3), np.uint8)) > 0
    band = cv2.dilate(edge.astype(np.uint8), ellipse(odd(sigma * 4 + 1))) > 0
    blurred = cv2.GaussianBlur(alpha, (0, 0), sigma)
    # Re-steepen after the blur so the result is a ~1px anti-aliased edge (like
    # a vector render), not a soft, semi-transparent rim.
    gain = max(2.0, sigma * 1.6)
    sharpened = np.clip((blurred - 0.5) * gain + 0.5, 0, 1)
    out = np.where(band, sharpened, alpha).astype(np.float32)
    out[~limit] = 0
    out[out < ALPHA_FLOOR] = 0
    # Preserve fine outlines: anything that was solid and is now gone gets the
    # original alpha back in its neighbourhood.
    lost = solid & (out < 0.5)
    restored = 0
    if lost.any():
        near = cv2.dilate(lost.astype(np.uint8), ellipse(odd(sigma * 2 + 1))) > 0
        out = np.where(near, np.maximum(out, alpha), out)
        restored = int(np.count_nonzero(lost))
    return out, restored


def refine(rgb, alpha, opts, insp, ppi, scale):
    report = {"halo_light_fixed": 0, "halo_dark_fixed": 0, "smoothed": False,
              "outline_pixels_protected": 0, "dust_cleared": 0, "specks_removed": 0,
              "solidified": 0, "steps": []}
    alpha_used = insp["transparency"]["alpha_used"]
    if not alpha_used:
        report["steps"].append("No transparency in the source, so there are no edges to refine.")
        return rgb, alpha, report

    if opts.edge_clean:
        dust = (alpha > 0) & (alpha < ALPHA_FLOOR)
        near_solid = alpha > ALPHA_CEIL
        report["dust_cleared"] = int(np.count_nonzero(dust))
        report["solidified"] = int(np.count_nonzero(near_solid & (alpha < 1)))
        alpha = np.where(dust, 0, np.where(near_solid, 1, alpha)).astype(np.float32)
        report["steps"].append("Cleared invisible alpha dust and made near-solid pixels fully solid.")

    smooth = opts.edge_smooth == "on" or (opts.edge_smooth == "auto" and insp["edges"]["aliased"])
    if smooth:
        sigma = float(np.clip(0.6 * max(1.0, scale), 0.6, 4.0))
        alpha, protected = _smooth_jagged(alpha, sigma, max(1, int(round(scale))))
        report["smoothed"] = True
        report["outline_pixels_protected"] = protected
        report["steps"].append(f"Smoothed jagged edges (σ {sigma:.1f}px); thin strokes protected.")

    if opts.edge_halo:
        radius = max(2, int(round(scale)) + 1)
        rgb, light, dark = _remove_halos(rgb, alpha, radius)
        report["halo_light_fixed"], report["halo_dark_fixed"] = light, dark
        if light or dark:
            report["steps"].append(f"Recoloured {light + dark:,} fringe pixels to the adjacent artwork colour.")
        else:
            report["steps"].append("No halo found at the edges.")

    if opts.edge_clean and opts.speck_mm > 0:
        speck_px = max(4, int(round((opts.speck_mm * ppi / 25.4) ** 2)))
        mask = (alpha > 0).astype(np.uint8)
        n, labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
        small = np.flatnonzero(stats[1:, cv2.CC_STAT_AREA] < speck_px) + 1
        if small.size:
            lut = np.zeros(n, bool)
            lut[small] = True
            alpha = np.where(lut[labels], 0, alpha).astype(np.float32)
            report["specks_removed"] = int(small.size)
            report["steps"].append(f"Removed {small.size:,} isolated specks smaller than {opts.speck_mm} mm.")
        del labels

    return rgb, alpha, report
