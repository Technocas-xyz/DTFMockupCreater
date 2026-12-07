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
