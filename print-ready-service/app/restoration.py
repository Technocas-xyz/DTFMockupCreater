"""Step 3 — Image restoration.

Two passes around the resize:

* before: compression-artifact and noise removal at source resolution, where
  the defects actually are (and where it is cheapest). Strength comes from the
  measured noise sigma and JPEG blockiness — a clean file is left alone.
* after: detail definition, an unsharp mask on luminance only, gated so that
  noise is not sharpened and kept away from the transparent edge so it cannot
  draw a bright or dark ring around the artwork.

Engines: OpenCV non-local means (default, fast on CPU) or SwinIR colour JPEG
artifact reduction (much slower on CPU; used only when chosen and installed).
"""
import threading

import cv2
import numpy as np

from . import config
from .imaging import luminance

_swin = {"checked": False, "desc": None, "error": None}
_swin_lock = threading.Lock()


def swinir_status() -> dict:
    with _swin_lock:
        if not _swin["checked"]:
            _swin["checked"] = True
            try:
                if not config.SWINIR_CAR_MODEL.exists():
                    raise FileNotFoundError("SwinIR model file is not installed")
                from spandrel import ModelLoader
                from .upscale import _torch
                _torch()
                desc = ModelLoader().load_from_file(str(config.SWINIR_CAR_MODEL))
                desc.model.eval()
                _swin["desc"] = desc
            except Exception as exc:  # pragma: no cover - environment dependent
                _swin["error"] = f"{type(exc).__name__}: {exc}"
        return {"available": _swin["desc"] is not None, "error": _swin["error"]}


MULT = {"light": 0.6, "auto": 1.0, "strong": 1.5}


def restore_before(rgb_bled: np.ndarray, alpha: np.ndarray, insp: dict, opts, ai_will_run: bool, progress=None):
    """Returns (rgb, report)."""
    mode = opts.restore
    sigma = insp["noise"]["sigma"]
    block = insp["compression"]["blockiness"]
    report = {"applied": False, "engine": None, "strength": 0, "reason": ""}

    if mode == "off":
        report["reason"] = "Restoration turned off."
        return rgb_bled, report

    needs_noise = sigma > 2.0
    needs_deblock = block > 1.12
    if mode == "auto" and not (needs_noise or needs_deblock):
        report["reason"] = f"Source is clean (noise σ {sigma:.1f}, blockiness {block:.2f}); nothing to restore."
        return rgb_bled, report

    h = float(np.clip(sigma * 1.1, 2.0, 10.0))
    if needs_deblock:
        h = max(h, 3.0 + (block - 1.12) * 25.0)
    h *= MULT.get(mode, 1.0)
    if ai_will_run:
        # Real-ESRGAN removes noise too; doing all of it twice would flatten
        # fine texture.
        h *= 0.6
    h = float(np.clip(h, 1.5, 15.0))

    engine = "opencv"
    if opts.restore_engine == "swinir" and needs_deblock:
        mp = alpha.size / 1e6
        if not swinir_status()["available"]:
            report["note"] = "SwinIR is not installed on this server; OpenCV used instead."
        elif mp > config.SWINIR_MAX_INPUT_MP:
            # SwinIR is a transformer: minutes per megapixel on CPU. Above the
            # cap one job would hold the queue for far too long.
            report["note"] = (f"Source is {mp:.1f} MP; SwinIR runs only up to "
                              f"{config.SWINIR_MAX_INPUT_MP:g} MP on CPU, so OpenCV was used.")
        else:
            engine = "swinir"

    if engine == "swinir":
        from .upscale import run_tiled
        out = run_tiled(_swin["desc"], rgb_bled, progress)
        report.update(engine="SwinIR colour JPEG artifact reduction (CPU)", strength=None)
    else:
        u8 = np.clip(np.rint(rgb_bled * 255), 0, 255).astype(np.uint8)
        den = cv2.fastNlMeansDenoisingColored(u8[..., ::-1], None, h, h, 5, 15)[..., ::-1]
        out = den.astype(np.float32) / 255.0
        report.update(engine="OpenCV non-local means", strength=round(h, 1))
        if progress:
            progress(1.0)

    # Only artwork pixels change; the invisible bleed area keeps its fill.
    keep = (alpha <= 0)[..., None]
    out = np.where(keep, rgb_bled, out).astype(np.float32)
    reasons = []
    if needs_noise:
        reasons.append(f"noise σ {sigma:.1f}")
    if needs_deblock:
        reasons.append(f"JPEG blockiness {block:.2f}")
    report.update(applied=True, reason="Removed " + (", ".join(reasons) or "noise/artifacts") + ".")
    return out, report


SHARPEN = {"light": 0.6, "auto": 1.0, "strong": 1.6}


def restore_after(rgb: np.ndarray, alpha: np.ndarray, insp: dict, opts, scale: float):
    """Detail definition after resizing. Returns (rgb, report)."""
    mode = opts.sharpen
    rating = insp["sharpness"]["rating"]
    report = {"applied": False, "amount": 0, "radius_px": 0, "reason": ""}
    if mode == "off":
        report["reason"] = "Sharpening turned off."
        return rgb, report

    base = {"blurry": 0.9, "soft": 0.55, "sharp": 0.25}[rating]
    if scale <= 1.0 and rating == "sharp" and mode == "auto":
        report["reason"] = "Already sharp and not enlarged; left unchanged."
        return rgb, report
    amount = base * SHARPEN.get(mode, 1.0)
    radius = float(np.clip(0.8 * max(1.0, scale ** 0.5), 0.8, 3.0))

    lum = luminance(rgb)
    detail = lum - cv2.GaussianBlur(lum, (0, 0), radius)
    # Noise gate: tiny differences are grain, not detail.
    gate = 0.012
    detail = np.sign(detail) * np.maximum(np.abs(detail) - gate, 0)
    # Stay away from the transparent boundary (halo risk) — feathered mask.
    solid = (alpha >= 0.999).astype(np.uint8)
    inner = cv2.erode(solid, np.ones((3, 3), np.uint8), iterations=max(1, int(round(radius))))
    mask = cv2.GaussianBlur(inner.astype(np.float32), (0, 0), radius)
    out = rgb + (amount * detail * mask)[..., None]
    report.update(applied=True, amount=round(amount, 2), radius_px=round(radius, 2),
                  reason=f"Source rated {rating}; luminance-only unsharp mask, edges protected.")
    return np.clip(out, 0, 1).astype(np.float32), report
