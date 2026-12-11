"""Step 1 — Image inspection.

Measures the source before anything touches it. Every later step reads these
numbers to decide whether (and how hard) to act, so an already-clean artwork
passes through with as little change as possible.
"""
import math

import cv2
import numpy as np

from .imaging import border_values, luminance, to_float

# Laplacian-variance thresholds on a 0..255 grey scale. 100 is the widely used
# "blurry" cut-off; above ~300 the image reads as crisp.
SHARP_BLURRY = 100.0
SHARP_SOFT = 300.0


def _rate(value, cuts, labels):
    for cut, label in zip(cuts, labels):
        if value < cut:
            return label
    return labels[-1]


def _sample_mask(mask: np.ndarray, limit: int = 4_000_000) -> np.ndarray:
    """Indices of at most `limit` True pixels, evenly spread."""
    idx = np.flatnonzero(mask)
    if idx.size > limit:
        idx = idx[:: idx.size // limit + 1]
    return idx


def _checkerboard_baked_in(rgb_u8: np.ndarray) -> bool:
    """A fake 'transparent' background: the grey/white checkerboard drawn into
    the pixels. It looks transparent on screen and prints as a grey box."""
    border = np.concatenate([
        rgb_u8[0, :], rgb_u8[-1, :], rgb_u8[:, 0], rgb_u8[:, -1]
    ]).astype(np.int16)
    if border.shape[0] < 64:
        return False
    neutral = (np.abs(border[:, 0] - border[:, 1]) < 8) & (np.abs(border[:, 1] - border[:, 2]) < 8)
    light = border[:, 1] > 150
    q = (border[neutral & light, 1] // 8)
    if q.size < border.shape[0] * 0.8:
        return False
    values, counts = np.unique(q, return_counts=True)
    order = np.argsort(counts)[::-1]
    if values.size < 2:
        return False
    top2 = counts[order[:2]].sum() / q.size
    gap = abs(int(values[order[0]]) - int(values[order[1]])) * 8
    return top2 > 0.85 and 20 <= gap <= 80


ANALYSIS_PX = 16_000_000


def _blockiness(gray: np.ndarray, interior: np.ndarray) -> float:
    """JPEG 8×8 blocking: how much stronger the steps are on the block grid
    than on the lines right next to it.

    Taken as the *median* over all grid lines. Artwork whose shape edges
    happen to sit on a multiple of 8 lifts a few lines; real JPEG blocking
    lifts nearly every one — only the latter moves the median.
    """
    ratios = []
    for axis in (1, 0):
        d = np.abs(np.diff(gray, axis=axis))
        m = (interior[:, 1:] & interior[:, :-1]) if axis == 1 else (interior[1:, :] & interior[:-1, :])
        count = m.sum(axis=0 if axis == 1 else 1)
        prof = (d * m).sum(axis=0 if axis == 1 else 1) / np.maximum(count, 1)
        n = prof.shape[0]
        idx = np.arange(7, n - 1, 8)
        if idx.size < 4:
            continue
        enough = count[idx] >= max(16, 0.05 * count.max())
        idx = idx[enough & (count[idx - 1] > 0) & (count[idx + 1] > 0)]
        if idx.size < 4:
            continue
        around = (prof[idx - 1] + prof[idx + 1]) / 2
        ok = around > 0.05
        if np.count_nonzero(ok) >= 4:
            ratios.append(float(np.median(prof[idx][ok] / around[ok])))
    return float(np.mean(ratios)) if ratios else 1.0


def inspect(rgba: np.ndarray, meta: dict) -> dict:
    h, w = rgba.shape[:2]
    total = h * w
    alpha8 = rgba[..., 3]

    transparent = int(np.count_nonzero(alpha8 == 0))
    opaque = int(np.count_nonzero(alpha8 == 255))
    semi = total - transparent - opaque
    content = total - transparent
    border = border_values(alpha8)
    border_clear = float(np.count_nonzero(border == 0)) / border.size * 100

    rows = np.flatnonzero(alpha8.any(axis=1))
    cols = np.flatnonzero(alpha8.any(axis=0))
    bbox = None
    if rows.size:
        bbox = {"x": int(cols[0]), "y": int(rows[0]),
                "width": int(cols[-1] - cols[0] + 1), "height": int(rows[-1] - rows[0] + 1)}

    alpha_used = transparent + semi > 0
    warnings, notes = [], []

    if not alpha_used:
        if _checkerboard_baked_in(rgba[..., :3]):
            warnings.append("The background is a checkerboard drawn into the pixels, not real "
                            "transparency. It will print as a grey box.")
        else:
            warnings.append("No transparency: every pixel is opaque, so the full rectangle "
                            "will print, including its background.")
    elif border_clear < 95:
        notes.append(f"Only {border_clear:.0f}% of the canvas edge is transparent; the artwork "
                     "touches or crosses the canvas edge.")

    # Large sources: texture (sharpness, noise, JPEG blocks) is measured on a
    # full-resolution crop from the middle of the artwork, edges and fine
    # detail on a reduced copy (stroke widths scaled back). Measuring every
    # pixel of a 40+ MP file took minutes and gigabytes for the same answer.
    tex, geo, f = rgba, rgba, 1.0
    if total > ANALYSIS_PX:
        side = int(math.sqrt(ANALYSIS_PX))
        cx = bbox["x"] + bbox["width"] // 2 if bbox else w // 2
        cy = bbox["y"] + bbox["height"] // 2 if bbox else h // 2
        x0 = max(0, min(w - side, cx - side // 2))
        y0 = max(0, min(h - side, cy - side // 2))
        tex = rgba[y0:y0 + side, x0:x0 + side]
        f = math.sqrt(ANALYSIS_PX / total)
        geo = cv2.resize(rgba, (max(1, round(w * f)), max(1, round(h * f))), interpolation=cv2.INTER_AREA)
        notes.append("Large image: texture measured on a full-resolution crop, edges and detail on a reduced copy.")

    # Regions used for the measurements. "interior" stays clear of the
    # transparent boundary so the edge itself does not read as detail or noise.
    t_alpha8 = tex[..., 3]
    solid = (t_alpha8 == 255).astype(np.uint8)
    interior = cv2.erode(solid, np.ones((5, 5), np.uint8)) > 0
    if np.count_nonzero(interior) < 2000:
        interior = t_alpha8 > 0
    gray = (luminance(tex[..., :3].astype(np.float32) / 255.0) * 255.0).astype(np.float32)

    # Sharpness: variance of the Laplacian inside the artwork.
    lap = cv2.Laplacian(gray, cv2.CV_32F, ksize=3)
    sample = _sample_mask(interior)
    lap_var = float(lap.reshape(-1)[sample].var()) if sample.size else 0.0
    sharp_rating = _rate(lap_var, [SHARP_BLURRY, SHARP_SOFT], ["blurry", "soft", "sharp"])

    # Noise: Immerkær's fast estimator on flat interior areas (edges excluded,
    # otherwise artwork detail is counted as noise).
    kernel = np.array([[1, -2, 1], [-2, 4, -2], [1, -2, 1]], np.float32)
    resp = np.abs(cv2.filter2D(gray, cv2.CV_32F, kernel))
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    grad = cv2.magnitude(gx, gy)
    sigma = 0.0
    if sample.size:
        flat_cut = np.percentile(grad.reshape(-1)[sample], 60)
        flat = interior & (grad <= flat_cut)
        fs = _sample_mask(flat)
        if fs.size > 500:
            sigma = float(math.sqrt(math.pi / 2) * resp.reshape(-1)[fs].mean() / 6.0)
    noise_rating = _rate(sigma, [1.5, 4.0, 8.0], ["clean", "low", "moderate", "high"])

    block = _blockiness(gray, interior)
    is_jpeg = (meta.get("format") or "").upper() in ("JPEG", "JPG", "MPO")
    compression = "visible" if block > 1.3 else "mild" if block > 1.12 else "none"
    if is_jpeg and compression == "none":
        compression = "possible (JPEG source)"

    # Edges: the boundary between artwork and transparency.
    edges = {"boundary_pixels": 0, "antialiased": None, "aliased": False,
             "light_halo_pct": 0.0, "dark_halo_pct": 0.0, "quality": "n/a"}
    # From here on: the (possibly reduced) whole image.
    alpha8 = geo[..., 3]
    rgb = geo[..., :3].astype(np.float32) / 255.0
    if alpha_used and content:
        clear = (alpha8 == 0).astype(np.uint8)
        boundary = (alpha8 > 0) & (cv2.dilate(clear, np.ones((3, 3), np.uint8)) > 0)
        nb = int(np.count_nonzero(boundary))
        band = cv2.dilate(boundary.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
        semi_band = int(np.count_nonzero(band & (alpha8 > 0) & (alpha8 < 255)))
        aa_ratio = semi_band / max(nb, 1)
        edges["boundary_pixels"] = nb
        edges["antialiased"] = round(aa_ratio, 2)
        edges["aliased"] = nb > 200 and aa_ratio < 0.3

        semi_mask = (alpha8 > 0) & (alpha8 < 255)
        if np.count_nonzero(semi_mask) > 50:
            wgt = (alpha8 >= 250).astype(np.float32)
            den = cv2.blur(wgt, (7, 7))
            num = cv2.blur(rgb * wgt[..., None], (7, 7))
            ok = semi_mask & (den > 0.02)
            if np.count_nonzero(ok) > 50:
                inner = luminance(num[ok] / den[ok][:, None])
                own = luminance(rgb[ok])
                light = np.count_nonzero((own - inner > 0.2) & (own > 0.75))
                dark = np.count_nonzero((inner - own > 0.2) & (own < 0.25))
                edges["light_halo_pct"] = round(light / ok.sum() * 100, 1)
                edges["dark_halo_pct"] = round(dark / ok.sum() * 100, 1)
        q = "clean"
        if edges["aliased"]:
            q = "jagged (no anti-aliasing)"
        if edges["light_halo_pct"] > 10 or edges["dark_halo_pct"] > 10:
            q = "halo around edges"
        edges["quality"] = q
        if q != "clean":
            warnings.append(f"Edge quality: {q}.")

    # Fine detail: stroke widths from the distance transform's ridge.
    detail = {"min_stroke_px": None, "thin_stroke_pct": 0.0}
    mask = (alpha8 >= 128).astype(np.uint8)
    if np.count_nonzero(mask) > 100:
        # A transparent frame guarantees the transform has a zero to measure
        # from (a fully opaque image would otherwise return infinities).
        dist = cv2.distanceTransform(cv2.copyMakeBorder(mask, 1, 1, 1, 1, cv2.BORDER_CONSTANT, value=0),
                                     cv2.DIST_L2, 3)[1:-1, 1:-1]
        ridge = (dist >= cv2.dilate(dist, np.ones((3, 3), np.uint8)) - 1e-3) & (mask > 0)
        widths = dist[ridge] * 2.0
        widths = widths / f                      # back to source pixels
        if widths.size:
            detail["min_stroke_px"] = round(float(np.percentile(widths, 2)), 1)
            detail["thin_stroke_pct"] = round(float(np.count_nonzero(widths < 3.0)) / widths.size * 100, 1)

    if sharp_rating == "blurry":
        warnings.append("The artwork is blurry; it will be sharpened, but lost detail cannot be fully recovered.")
    if noise_rating in ("moderate", "high"):
        notes.append(f"Noise level is {noise_rating} (σ≈{sigma:.1f}).")
    if compression == "visible":
        notes.append("JPEG compression blocks are visible.")

    return {
        "file": {
            "format": meta.get("format"), "mode": meta.get("mode"),
            "bit_depth": meta.get("bit_depth"), "dpi": meta.get("dpi"),
            "icc_profile": meta.get("icc_profile"), "icc_converted_to_srgb": meta.get("icc_converted"),
        },
        "dimensions": {"width": w, "height": h, "megapixels": round(total / 1e6, 2), "content_bbox": bbox},
        "transparency": {
            "has_alpha_channel": bool(meta.get("has_alpha_channel")),
            "alpha_used": alpha_used,
            "transparent_pct": round(transparent / total * 100, 2),
            "semi_transparent_pct": round(semi / total * 100, 2),
            "opaque_pct": round(opaque / total * 100, 2),
            "border_transparent_pct": round(border_clear, 1),
        },
        "sharpness": {"laplacian_variance": round(lap_var, 1), "rating": sharp_rating},
        "noise": {"sigma": round(sigma, 2), "rating": noise_rating},
        "compression": {"blockiness": round(block, 3), "artifacts": compression},
        "edges": edges,
        "detail": detail,
        "warnings": warnings,
        "notes": notes,
    }
