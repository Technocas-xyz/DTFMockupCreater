"""Step 8 — Final export and validation.

PNG is always written: RGBA, 8 bits per channel, straight (unassociated)
alpha, PPI in the pHYs chunk, sRGB profile embedded. TIFF is optional: RGBA,
LZW, unassociated alpha, same PPI and profile. Each written file is opened
again and checked against what was intended, so a file that reports the wrong
size or lost its alpha never reaches production silently.
"""
import os

import numpy as np
from PIL import Image

from .imaging import srgb_profile_bytes


def _validate(path, expect_rgba, ppi, kind):
    with Image.open(path) as img:
        img.load()
        dpi = img.info.get("dpi") or (0, 0)
        w, h = img.size
        mode = img.mode
        arr = np.asarray(img) if mode in ("RGBA", "L") else None
    exp_h, exp_w = expect_rgba.shape[:2]
    checks = {
        "dimensions": (w, h) == (exp_w, exp_h),
        "ppi": abs(float(dpi[0]) - ppi) < 0.6 and abs(float(dpi[1] or dpi[0]) - ppi) < 0.6,
        "mode": mode == ("L" if kind == "underbase" else "RGBA"),
        "alpha_preserved": True,
    }
    if kind != "underbase":
        checks["alpha_preserved"] = arr is not None and arr.ndim == 3 and np.array_equal(arr[..., 3], expect_rgba[..., 3])
    else:
        checks["alpha_preserved"] = arr is not None and np.array_equal(arr, expect_rgba)
    return {
        "width_px": w, "height_px": h, "mode": mode,
        "ppi": [round(float(dpi[0]), 2), round(float(dpi[1] or dpi[0]), 2)],
        "bytes": os.path.getsize(path),
        "checks": checks,
        "valid": all(checks.values()),
    }


PALETTE_SAMPLE = 2_000_000      # pixels used to choose the solid colours


def _quantize(rgba_u8):
    """256-colour palette with transparency: Photoshop's "Smaller File (8-bit)".

    A plain RGBA quantizer mixes alpha into the colour clusters, so solid
    pixels come back slightly see-through. Here the palette is split instead:
      entry 0          fully transparent pixels
      next K entries   solid pixels (alpha 255): median-cut colours, dithered
      last S entries   soft-edge pixels (0 < alpha < 255): their mean RGBA
    so solid stays exactly solid and transparent exactly transparent.
    Returns (palette image, transparency bytes, engine name).
    """
    a = rgba_u8[..., 3]
    solid = a == 255
    soft = (a > 0) & ~solid
    n_soft = int(soft.sum())
    visible = int(solid.sum()) + n_soft
    s_slots = 0 if n_soft == 0 else (96 if n_soft > 0.05 * max(visible, 1) else 32)
    k_slots = 255 - s_slots

    idx = np.zeros(a.shape, np.uint8)
    pal = np.zeros((256, 3), np.uint8)
    trns = np.zeros(256, np.uint8)

    if solid.any():
        px = rgba_u8[..., :3][solid]
        if len(px) > PALETTE_SAMPLE:
            px = px[np.random.default_rng(0).choice(len(px), PALETTE_SAMPLE, replace=False)]
        strip = Image.fromarray(px.reshape(1, -1, 3), "RGB")
        chooser = strip.quantize(colors=k_slots, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
        colours = np.array(chooser.getpalette()[:3 * k_slots], np.uint8).reshape(-1, 3)
        used = len(colours)
        # Dithered against those colours (the whole picture, so the error
        # spreads naturally); only solid pixels keep the result.
        mapped = np.asarray(Image.fromarray(np.ascontiguousarray(rgba_u8[..., :3]), "RGB")
                            .quantize(palette=chooser, dither=Image.Dither.FLOYDSTEINBERG))
        idx[solid] = (np.minimum(mapped[solid], used - 1).astype(np.int32) + 1).astype(np.uint8)
        pal[1:1 + used] = colours
        trns[1:1 + used] = 255

    if n_soft:
        # Soft edges are grouped by how transparent they are first (16 bands),
        # then by colour inside each band, so their transparency stays close.
        slot = 256 - s_slots
        bands = 16
        per_band = s_slots // bands
        sp = rgba_u8[soft]
        band = np.minimum((sp[:, 3].astype(np.int32) - 1) * bands // 254, bands - 1)
        sub = np.zeros(len(sp), np.int32)
        for b in range(bands):
            m = band == b
            if not m.any():
                continue
            px = sp[m]
            if per_band > 1 and len(px) > per_band:
                q = Image.fromarray(np.ascontiguousarray(px[:, :3]).reshape(1, -1, 3), "RGB").quantize(
                    colors=per_band, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
                local = np.asarray(q).reshape(-1).astype(np.int64)
            else:
                local = np.zeros(len(px), np.int64)
            groups = np.unique(local)
            for gi, g in enumerate(groups):
                gm = local == g
                pal[slot] = np.clip(np.round(px[gm, :3].mean(axis=0)), 0, 255).astype(np.uint8)
                trns[slot] = int(np.clip(np.round(px[gm, 3].mean()), 1, 254))   # soft stays soft
                local[gm] = -1 - slot
                slot += 1
            sub[m] = (-1 - local).astype(np.int32)
        idx[soft] = sub.astype(np.uint8)

    out = Image.fromarray(idx, "P")
    out.putpalette(pal.reshape(-1).tolist())
    return out, bytes(trns.tolist()), "median cut, split solid / soft-edge palette"


def _palette_validate(path, expect_rgba, ppi):
    """Checks for an 8-bit palette PNG, plus how far it is from the full file."""
    with Image.open(path) as img:
        img.load()
        dpi = img.info.get("dpi") or (0, 0)
        w, h = img.size
        mode = img.mode
        has_alpha = mode == "P" and "transparency" in img.info
        back = np.asarray(img.convert("RGBA"), dtype=np.int16)
    exp = expect_rgba.astype(np.int16)
    exp_h, exp_w = expect_rgba.shape[:2]
    a_diff = np.abs(back[..., 3] - exp[..., 3])
    opaque = expect_rgba[..., 3] >= 128
    c_diff = np.abs(back[..., :3] - exp[..., :3]).mean(axis=2)[opaque] if opaque.any() else np.zeros(1)
    mse = float(((back[..., :3] - exp[..., :3]) ** 2)[opaque].mean()) if opaque.any() else 0.0
    checks = {
        "dimensions": (w, h) == (exp_w, exp_h),
        "ppi": abs(float(dpi[0]) - ppi) < 0.6 and abs(float(dpi[1] or dpi[0]) - ppi) < 0.6,
        "mode": mode == "P",
        "transparency_kept": has_alpha or not (expect_rgba[..., 3] < 255).any(),
        # Solid pixels stay solid and empty ones stay empty.
        "solid_kept": bool((back[..., 3][expect_rgba[..., 3] == 255] == 255).all()),
        "empty_kept": bool((back[..., 3][expect_rgba[..., 3] == 0] == 0).all()),
    }
    return {
        "width_px": w, "height_px": h, "mode": "P (8-bit palette)",
        "ppi": [round(float(dpi[0]), 2), round(float(dpi[1] or dpi[0]), 2)],
        "bytes": os.path.getsize(path),
        "checks": checks,
        "valid": all(checks.values()),
        "difference": {
            "colour_mean": round(float(c_diff.mean()), 2),       # 0–255 per channel, opaque pixels
            "psnr_db": round(10 * np.log10(255 ** 2 / mse), 1) if mse > 0 else None,
            "alpha_mean": round(float(a_diff.mean()), 2),
            "alpha_max": int(a_diff.max()),
        },
    }


def fit_dtg(img, rgba_u8, path, ppi, icc, limit_mb, first):
    """Bring the PNG under `limit_mb` with as little loss as needed.

    1. Already under: kept as it is.
    2. Re-saved with maximum lossless compression (pixels unchanged).
    3. Saved as an 8-bit palette PNG (256 colours + transparency, dithered).
    Pixel size and PPI never change. Returns (validation, size_report).
    """
    limit = limit_mb * 1024 * 1024
    report = {"limit_mb": limit_mb, "original_bytes": first["bytes"], "steps": []}
    if first["bytes"] <= limit:
        report.update(method="none", final_bytes=first["bytes"], under_limit=True)
        return first, report

    img.save(path, "PNG", dpi=(ppi, ppi), icc_profile=icc, compress_level=9)
    lossless = _validate(path, rgba_u8, ppi, "png")
    report["steps"].append({"step": "Maximum lossless compression", "bytes": lossless["bytes"]})
    if lossless["bytes"] <= limit:
        report.update(method="lossless", final_bytes=lossless["bytes"], under_limit=True)
        return lossless, report

    pal, trns, engine = _quantize(rgba_u8)
    pal.save(path, "PNG", dpi=(ppi, ppi), icc_profile=icc, compress_level=9, transparency=trns)
    del pal
    v = _palette_validate(path, rgba_u8, ppi)
    report["steps"].append({"step": f"8-bit palette, 256 colours ({engine})", "bytes": v["bytes"]})
    report.update(method="8-bit", final_bytes=v["bytes"], under_limit=v["bytes"] <= limit)
    return v, report


def write(rgba_u8, underbase_u8, out_dir, base_name, ppi, opts):
    icc = srgb_profile_bytes()
    img = Image.fromarray(rgba_u8, "RGBA")
    files, validation = {}, {}

    png = f"{base_name}.png"
    # Level 4: within a few percent of level 9's size, several times faster on
    # 50+ MP prints.
    img.save(out_dir / png, "PNG", dpi=(ppi, ppi), icc_profile=icc, compress_level=4)
    files["png"] = png
    validation["png"] = _validate(out_dir / png, rgba_u8, ppi, "png")
    if opts.output_type == "dtg":
        validation["png"], size_report = fit_dtg(img, rgba_u8, out_dir / png, ppi, icc, opts.max_file_mb, validation["png"])
        validation["png"]["size_reduction"] = size_report

    if opts.export_tiff:
        tif = f"{base_name}.tif"
        img.save(out_dir / tif, "TIFF", dpi=(ppi, ppi), icc_profile=icc, compression="tiff_lzw")
        files["tiff"] = tif
        validation["tiff"] = _validate(out_dir / tif, rgba_u8, ppi, "tiff")

    if underbase_u8 is not None:
        ub = f"{base_name}-underbase.png"
        Image.fromarray(underbase_u8, "L").save(out_dir / ub, "PNG", dpi=(ppi, ppi), compress_level=6)
        files["underbase"] = ub
        validation["underbase"] = _validate(out_dir / ub, underbase_u8, ppi, "underbase")

    return files, validation
