"""Shared image helpers.

Working representation throughout the pipeline:
  rgb   float32 H×W×3, sRGB-encoded, 0..1, *straight* (not premultiplied)
  alpha float32 H×W,   0..1

Colour and alpha are always processed separately. That is the core rule that
keeps an already-transparent artwork intact: nothing here decides what is
"background" from colour, so a black outline can never be mistaken for it.
"""
import io

import cv2
import numpy as np
from PIL import Image, ImageCms

Image.MAX_IMAGE_PIXELS = None  # the service enforces its own pixel limits

LUMA = np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)


def srgb_profile_bytes() -> bytes:
    return ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()


def luminance(rgb: np.ndarray) -> np.ndarray:
    return rgb @ LUMA


def odd(n: float) -> int:
    n = max(1, int(round(n)))
    return n if n % 2 else n + 1


def ellipse(diameter: int) -> np.ndarray:
    d = max(1, int(diameter))
    return cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (d, d))


def open_image_header(path):
    """Size and format without decoding pixels (decompression-bomb guard)."""
    with Image.open(path) as img:
        return img.size, img.format, img.mode


def load_image(path):
    """Decode any supported file to RGBA uint8 in sRGB.

    Returns (rgba_uint8, meta). An embedded ICC profile is honoured: pixels are
    converted to sRGB, because every later step (and the exported file) is sRGB.
    """
    img = Image.open(path)
    img.seek(0)
    img.load()

    meta = {
        "format": img.format or "unknown",
        "mode": img.mode,
        "width": img.width,
        "height": img.height,
        "dpi": None,
        "icc_profile": None,
        "icc_converted": False,
        "bit_depth": 16 if img.mode in ("I;16", "I;16B", "I;16L", "I") else 8,
    }
    dpi = img.info.get("dpi")
    if dpi and dpi[0]:
        meta["dpi"] = [round(float(dpi[0]), 2), round(float(dpi[1] or dpi[0]), 2)]

    bands = img.getbands()
    meta["has_alpha_channel"] = "A" in bands or (img.mode == "P" and "transparency" in img.info)

    icc = img.info.get("icc_profile")
    src_profile = None
    if icc:
        try:
            src_profile = ImageCms.ImageCmsProfile(io.BytesIO(icc))
            meta["icc_profile"] = ImageCms.getProfileDescription(src_profile).strip() or "embedded"
        except Exception:
            meta["icc_profile"] = "unreadable embedded profile"
            src_profile = None

    # 16-bit greyscale has no direct RGBA conversion in Pillow.
    if img.mode in ("I;16", "I;16B", "I;16L", "I"):
        arr = np.asarray(img, dtype=np.float32)
        peak = 65535.0 if arr.max() > 255 else 255.0
        img = Image.fromarray(np.clip(arr / peak * 255.0, 0, 255).astype(np.uint8), "L")
    elif img.mode == "F":
        arr = np.asarray(img, dtype=np.float32)
        img = Image.fromarray(np.clip(arr * (255.0 if arr.max() <= 1.0 else 1.0), 0, 255).astype(np.uint8), "L")

    alpha = None
    if img.mode == "CMYK":
        if src_profile is not None:
            img = ImageCms.profileToProfile(img, src_profile, ImageCms.createProfile("sRGB"), outputMode="RGB")
            meta["icc_converted"] = True
        else:
            img = img.convert("RGB")
    else:
        if img.mode == "RGBa":
            img = img.convert("RGBA")
        if img.mode not in ("RGB", "RGBA"):
            img = img.convert("RGBA")
        if img.mode == "RGBA":
            alpha = img.getchannel("A")
            img = img.convert("RGB")
        desc = (meta["icc_profile"] or "").lower()
        if src_profile is not None and "srgb" not in desc:
            try:
                img = ImageCms.profileToProfile(img, src_profile, ImageCms.createProfile("sRGB"), outputMode="RGB")
                meta["icc_converted"] = True
            except Exception:
                meta["icc_profile"] += " (could not convert; treated as sRGB)"

    rgb = np.asarray(img.convert("RGB"), dtype=np.uint8)
    a = np.asarray(alpha, dtype=np.uint8) if alpha is not None else np.full(rgb.shape[:2], 255, np.uint8)
    rgba = np.dstack([rgb, a])
    return rgba, meta


def to_float(rgba: np.ndarray):
    rgb = rgba[..., :3].astype(np.float32) / 255.0
    alpha = rgba[..., 3].astype(np.float32) / 255.0
    return rgb, alpha


def to_uint8(rgb: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    a8 = np.clip(np.rint(alpha * 255.0), 0, 255).astype(np.uint8)
    c8 = np.clip(np.rint(rgb * 255.0), 0, 255).astype(np.uint8)
    c8[a8 == 0] = 0  # no hidden colour under fully transparent pixels
    return np.dstack([c8, a8])


def bleed_rgb(rgb: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    """Extend artwork colours into transparent areas.

    Transparent pixels usually store black (or whatever the exporting app left
    there). Any filter or resampler that looks at neighbours would drag that
    hidden colour into the artwork edge and create a dark fringe. Filling the
    transparent area with nearby artwork colours first removes the problem at
    the source. Alpha is untouched; the filled colour is invisible.
    """
    weight = np.where(alpha > 0, alpha, 0).astype(np.float32)
    have = weight > 0
    if have.all():
        return rgb.copy()
    out = rgb.copy()
    if not have.any():
        out[:] = 0.5
        return out
    filled = have.copy()
    premult = rgb * weight[..., None]
    for k in (3, 7, 15, 31, 63, 127, 255, 511):
        den = cv2.blur(weight, (k, k))
        newly = (~filled) & (den > 1e-5)
        if newly.any():
            num = cv2.blur(premult, (k, k))
            out[newly] = num[newly] / den[newly][:, None]
            filled |= newly
        if filled.all():
            break
    if not filled.all():
        out[~filled] = (premult.reshape(-1, 3).sum(0) / max(weight.sum(), 1e-6))
    return np.clip(out, 0, 1)


def resize(arr: np.ndarray, width: int, height: int) -> np.ndarray:
    """Lanczos when enlarging, area averaging when reducing (no aliasing).

    Enlarging uses anti-ringing: Lanczos overshoots at hard edges, which would
    leave a faint ghost ring of alpha (or a light/dark rim of colour) a couple
    of pixels outside the artwork. The result is clamped to the range of the
    source pixels around each point, which removes the ring and keeps the
    sharpness.
    """
    h, w = arr.shape[:2]
    if (w, h) == (width, height):
        return arr.copy()
    size = (width, height)
    if width * height <= w * h:
        return np.clip(cv2.resize(arr, size, interpolation=cv2.INTER_AREA), 0, 1)
    out = cv2.resize(arr, size, interpolation=cv2.INTER_LANCZOS4)
    # Range of the 2×2 source pixels each output pixel lies between.
    k = np.ones((2, 2), np.uint8)
    hi = cv2.dilate(arr, k, anchor=(0, 0), borderType=cv2.BORDER_REPLICATE)
    lo = cv2.erode(arr, k, anchor=(0, 0), borderType=cv2.BORDER_REPLICATE)
    iy, ix = _footprint(h, height), _footprint(w, width)
    out = np.clip(out, lo[iy][:, ix], hi[iy][:, ix])
    return np.clip(out, 0, 1)


def _footprint(n_src: int, n_dst: int) -> np.ndarray:
    """For each output pixel, the top/left source pixel of its 2×2 footprint."""
    s = (np.arange(n_dst) + 0.5) * (n_src / n_dst) - 0.5
    return np.clip(np.floor(s).astype(np.int64), 0, n_src - 1)


def preview_png(rgba_u8: np.ndarray, path, max_side: int, checker: bool = False):
    """Small PNG for the browser. Optionally flattened onto a checkerboard."""
    h, w = rgba_u8.shape[:2]
    scale = min(1.0, max_side / max(h, w))
    small = rgba_u8
    if scale < 1.0:
        size = (max(1, int(round(w * scale))), max(1, int(round(h * scale))))
        # Premultiply in 8-bit and reduce before going to float: a preview of
        # a 40+ MP file otherwise spends most of its time (and ~1 GB) on
        # full-size float copies.
        a8 = rgba_u8[..., 3:4].astype(np.uint16)
        pre = (rgba_u8[..., :3].astype(np.uint16) * a8 // 255).astype(np.uint8)
        pre = cv2.resize(pre, size, interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
        a = cv2.resize(rgba_u8[..., 3], size, interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
        rgb = np.where(a[..., None] > 1e-3, pre / np.maximum(a[..., None], 1e-3), 0)
        small = to_uint8(np.clip(rgb, 0, 1), a)
    img = Image.fromarray(small, "RGBA")
    if checker:
        sh, sw = small.shape[:2]
        yy, xx = np.mgrid[0:sh, 0:sw]
        board = np.where(((yy // 12) + (xx // 12)) % 2 == 0, 255, 220).astype(np.uint8)
        bg = Image.fromarray(np.dstack([board, board, board, np.full_like(board, 255)]), "RGBA")
        img = Image.alpha_composite(bg, img)
    img.save(path, "PNG", optimize=False, compress_level=6)


def border_values(arr: np.ndarray) -> np.ndarray:
    return np.concatenate([arr[0, :], arr[-1, :], arr[1:-1, 0], arr[1:-1, -1]])
