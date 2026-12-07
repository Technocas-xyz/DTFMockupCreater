"""Step 5 — Colour optimisation and ICC profile management.

Defaults are neutral: with every slider at 0 and auto-correct off, colours
pass through untouched. Colour management is always on:

* the source's embedded profile (if any) was converted to sRGB at load time;
* the output embeds sRGB IEC61966-2.1, the standard working space DTF RIPs
  expect for RGB input — the RIP applies the printer/ink/film profile;
* if a printer profile is installed and selected, the artwork is soft-proofed
  against it and the out-of-gamut share is reported (pixels are not converted:
  a CMYK conversion would discard the alpha channel and double-apply the
  RIP's own profile).
"""
import cv2
import numpy as np
from PIL import Image, ImageCms

from . import config
from .imaging import luminance


def list_profiles():
    if not config.PROFILE_DIR.is_dir():
        return []
    out = []
    for p in sorted(config.PROFILE_DIR.iterdir()):
        if p.suffix.lower() in (".icc", ".icm") and p.is_file():
            try:
                prof = ImageCms.getOpenProfile(str(p))
                out.append({"file": p.name, "description": ImageCms.getProfileDescription(prof).strip(),
                            "color_space": prof.profile.xcolor_space.strip()})
            except Exception:
                continue
    return out


def adjust(rgb, alpha, opts):
    report = {"applied": [], "auto_levels": None}
    out = rgb
    content = alpha > 0

    if opts.auto_color and content.any():
        lum = luminance(out)[content]
        lo, hi = np.percentile(lum, [0.5, 99.5])
        if hi - lo < 0.9 and hi - lo > 0.2:
            # Conservative: stretch half way towards the full range.
            nlo, nhi = lo * 0.5, hi + (1 - hi) * 0.5
            out = np.clip((out - lo) / (hi - lo) * (nhi - nlo) + nlo, 0, 1)
            report["auto_levels"] = {"from": [round(float(lo), 3), round(float(hi), 3)],
                                     "to": [round(float(nlo), 3), round(float(nhi), 3)]}
            report["applied"].append("auto levels")
        else:
            report["auto_levels"] = "Tonal range already full; no correction needed."

    if opts.brightness:
        out = out + opts.brightness / 100.0 * 0.2
        report["applied"].append(f"brightness {opts.brightness:+g}")
    if opts.contrast:
        f = 1 + opts.contrast / 100.0
        out = (out - 0.5) * f + 0.5
        report["applied"].append(f"contrast {opts.contrast:+g}")
    if opts.saturation or opts.vibrance:
        out = np.clip(out, 0, 1)
        lum = luminance(out)[..., None]
        factor = 1 + opts.saturation / 100.0
        if opts.vibrance:
            sat = out.max(axis=2, keepdims=True) - out.min(axis=2, keepdims=True)
            factor = factor + (opts.vibrance / 100.0) * (1 - sat)
        out = lum + (out - lum) * factor
        if opts.saturation:
            report["applied"].append(f"saturation {opts.saturation:+g}")
        if opts.vibrance:
            report["applied"].append(f"vibrance {opts.vibrance:+g}")

    out = np.clip(out, 0, 1).astype(np.float32)
    if not report["applied"]:
        report["applied"].append("none (colours unchanged)")
    return out, report


def soft_proof(rgb, alpha, profile_name):
    """Out-of-gamut share of the artwork for a printer profile (ΔE76 > 10)."""
    path = config.PROFILE_DIR / profile_name
    if not path.is_file():
        return {"profile": profile_name, "error": "Profile not found on the server"}
    prof = ImageCms.getOpenProfile(str(path))
    space = prof.profile.xcolor_space.strip()
    mode = {"CMYK": "CMYK", "RGB": "RGB", "GRAY": "L"}.get(space)
    if mode is None:
        return {"profile": profile_name, "error": f"Unsupported profile colour space {space}"}

    h, w = alpha.shape
    scale = min(1.0, 1000 / max(h, w))
    size = (max(1, int(w * scale)), max(1, int(h * scale)))
    small = cv2.resize(rgb, size, interpolation=cv2.INTER_AREA)
    a = cv2.resize(alpha, size, interpolation=cv2.INTER_AREA)
    img = Image.fromarray(np.clip(np.rint(small * 255), 0, 255).astype(np.uint8), "RGB")
    srgb = ImageCms.createProfile("sRGB")
    intent = ImageCms.Intent.RELATIVE_COLORIMETRIC
    to_dev = ImageCms.buildTransform(srgb, prof, "RGB", mode, renderingIntent=intent)
    back = ImageCms.buildTransform(prof, srgb, mode, "RGB", renderingIntent=intent)
    proof = ImageCms.applyTransform(ImageCms.applyTransform(img, to_dev), back)
    lab_a = cv2.cvtColor(np.asarray(img, np.float32) / 255, cv2.COLOR_RGB2Lab)
    lab_b = cv2.cvtColor(np.asarray(proof, np.float32) / 255, cv2.COLOR_RGB2Lab)
    de = np.sqrt(((lab_a - lab_b) ** 2).sum(axis=2))
    content = a > 0.5
    n = max(np.count_nonzero(content), 1)
    return {
        "profile": profile_name,
        "description": ImageCms.getProfileDescription(prof).strip(),
        "color_space": space,
        "mean_delta_e": round(float(de[content].mean()) if content.any() else 0.0, 2),
        "out_of_gamut_pct": round(float(np.count_nonzero(de[content] > 10)) / n * 100, 2),
        "note": "Soft-proof only; the RIP applies the printer profile when printing.",
    }


def manage(rgb, alpha, opts, load_meta):
    rgb, report = adjust(rgb, alpha, opts)
    report["source_profile"] = load_meta.get("icc_profile") or "none embedded (assumed sRGB)"
    report["converted_to_srgb"] = bool(load_meta.get("icc_converted"))
    report["output_profile"] = "sRGB IEC61966-2.1 (embedded)"
    report["printer_profiles_installed"] = len(list_profiles())
    if opts.printer_profile:
        try:
            report["soft_proof"] = soft_proof(rgb, alpha, opts.printer_profile)
        except Exception as exc:
            report["soft_proof"] = {"profile": opts.printer_profile, "error": f"{type(exc).__name__}: {exc}"}
    return rgb, report
