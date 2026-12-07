"""Step 2 — AI upscaling (Real-ESRGAN), CPU only.

Model: realesr-general-x4v3, the compact SRVGG Real-ESRGAN. It is ~10× faster
than RealESRGAN_x4plus on CPU and is the model Real-ESRGAN recommends for
general images. Its companion "wdn" (weak-denoise) weights are blended with it
exactly as Real-ESRGAN's own `--denoise_strength` does, so noise removal can be
tuned to what inspection measured instead of always smoothing at full strength.

Only colour goes through the network. Alpha is resized on its own with Lanczos,
so the artwork's silhouette is the original silhouette, just larger; a network
is never allowed to invent or remove transparency.

After the network runs, a preservation guard compares its output (reduced back
to source size) with the source. Wherever the network changed the artwork more
than restoration would explain — invented texture, altered shapes or colours —
the result falls back to the plain Lanczos enlargement for that area.
"""
import threading
import time

import cv2
import numpy as np

from . import config
from .imaging import resize

_lock = threading.Lock()
_state = {"checked": False, "available": False, "error": None, "base": None, "wdn": None, "models": {}}


def _torch():
    import torch  # imported lazily so the service starts even without it
    threads = config.TORCH_THREADS or None
    if threads:
        torch.set_num_threads(threads)
    return torch


def _load_state_dict(torch, path):
    sd = torch.load(str(path), map_location="cpu", weights_only=True)
    for key in ("params_ema", "params", "state_dict"):
        if isinstance(sd, dict) and key in sd and isinstance(sd[key], dict):
            sd = sd[key]
            break
    return sd


def status() -> dict:
    """Load the weights once and report whether AI upscaling can run."""
    with _lock:
        if not _state["checked"]:
            _state["checked"] = True
            try:
                torch = _torch()
                if not config.REALESRGAN_MODEL.exists():
                    raise FileNotFoundError(f"model file missing: {config.REALESRGAN_MODEL.name}")
                _state["base"] = _load_state_dict(torch, config.REALESRGAN_MODEL)
                if config.REALESRGAN_WDN_MODEL.exists():
                    _state["wdn"] = _load_state_dict(torch, config.REALESRGAN_WDN_MODEL)
                _model(1.0)  # proves the architecture loads
                _state["available"] = True
            except Exception as exc:  # pragma: no cover - environment dependent
                _state["error"] = f"{type(exc).__name__}: {exc}"
        return {"available": _state["available"], "error": _state["error"],
                "model": "Real-ESRGAN realesr-general-x4v3",
                "denoise_blend": _state["wdn"] is not None}


def _model(denoise: float):
    """Descriptor for a given denoise strength (0 = keep grain, 1 = full)."""
    from spandrel import ModelLoader

    key = round(float(np.clip(denoise, 0, 1)), 1)
    if key in _state["models"]:
        return _state["models"][key]
    base, wdn = _state["base"], _state["wdn"]
    if wdn is not None and key < 1.0:
        sd = {k: base[k] * key + wdn[k] * (1 - key) for k in base}
    else:
        sd = base
    desc = ModelLoader().load_from_state_dict(sd)
    desc.model.eval()
    _state["models"][key] = desc
    return desc


def _multiple_of(desc) -> int:
    req = getattr(desc, "size_requirements", None)
    return max(1, int(getattr(req, "multiple_of", 1) or 1))


def run_tiled(desc, rgb: np.ndarray, progress=None) -> np.ndarray:
    """Run a spandrel image model over `rgb` in overlapping tiles.

    Tiling keeps memory flat regardless of image size; the overlap is cropped
    away so tile seams never show.
    """
    torch = _torch()
    scale = int(desc.scale)
    tile, pad = config.TILE_SIZE, config.TILE_PAD
    mult = _multiple_of(desc)
    h, w = rgb.shape[:2]
    out = np.zeros((h * scale, w * scale, 3), np.float32)
    # Reflection needs the image to be larger than the border; tiny images
    # fall back to edge replication.
    border = cv2.BORDER_REFLECT_101 if min(h, w) > pad + mult else cv2.BORDER_REPLICATE
    padded = cv2.copyMakeBorder(rgb, pad, pad + mult, pad, pad + mult, border)
    ys = list(range(0, h, tile))
    xs = list(range(0, w, tile))
    total, done = len(ys) * len(xs), 0
    with torch.inference_mode():
        for y in ys:
            for x in xs:
                th, tw = min(tile, h - y), min(tile, w - x)
                ph = th + 2 * pad
                pw = tw + 2 * pad
                ph += (-ph) % mult
                pw += (-pw) % mult
                crop = padded[y:y + ph, x:x + pw]
                t = torch.from_numpy(np.ascontiguousarray(crop.transpose(2, 0, 1)))[None]
                res = desc(t)[0].clamp_(0, 1).numpy().transpose(1, 2, 0)
                out[y * scale:(y + th) * scale, x * scale:(x + tw) * scale] = \
                    res[pad * scale:(pad + th) * scale, pad * scale:(pad + tw) * scale]
                done += 1
                if progress:
                    progress(done / total)
    return out


def ai_upscale(rgb_bled: np.ndarray, alpha: np.ndarray, target_w: int, target_h: int,
               ai_factor: int, noise_sigma: float, guard_ref: np.ndarray, progress=None):
    """Returns (rgb, alpha, report) at exactly target_w × target_h."""
    src_h, src_w = rgb_bled.shape[:2]
    # Map measured noise to Real-ESRGAN's denoise strength. Clean artwork gets
    # a light touch so flat colour and fine lines are not smeared.
    denoise = float(np.clip(0.2 + noise_sigma / 10.0, 0.2, 1.0))
    t0 = time.time()
    desc = _model(denoise)
    sr = run_tiled(desc, rgb_bled, progress)          # native ×4
    model_seconds = time.time() - t0

    if ai_factor == 2:
        sr = resize(sr, src_w * 2, src_h * 2)
    sr = resize(sr, target_w, target_h)
    lanczos = resize(rgb_bled, target_w, target_h)
    alpha_up = resize(alpha, target_w, target_h)

    # Preservation guard. guard_ref is the (restored) source: the network may
    # differ from it by noise/compression clean-up, but not by more.
    back = cv2.resize(sr, (src_w, src_h), interpolation=cv2.INTER_AREA)
    diff = np.abs(back - guard_ref).max(axis=2)
    diff[alpha <= 0] = 0
    diff = cv2.GaussianBlur(diff, (0, 0), 1.5)
    threshold = 0.08
    weight = np.clip((diff - threshold) / threshold, 0, 1).astype(np.float32)
    content = alpha > 0
    guarded_pct = float(np.count_nonzero(weight[content] > 0.5)) / max(np.count_nonzero(content), 1) * 100
    if guarded_pct > 0:
        w_up = cv2.resize(weight, (target_w, target_h), interpolation=cv2.INTER_LINEAR)[..., None]
        sr = sr * (1 - w_up) + lanczos * w_up

    mean_shift = float(np.abs(back[content].mean(0) - guard_ref[content].mean(0)).max()) if content.any() else 0.0
    return np.clip(sr, 0, 1), alpha_up, {
        "engine": "Real-ESRGAN (realesr-general-x4v3, CPU, tiled)",
        "factor": ai_factor,
        "denoise_strength": round(denoise, 2),
        "model_seconds": round(model_seconds, 1),
        "guarded_pct": round(guarded_pct, 2),
        "mean_color_shift": round(mean_shift * 255, 2),
        "alpha": "resized separately with Lanczos (silhouette preserved)",
    }
