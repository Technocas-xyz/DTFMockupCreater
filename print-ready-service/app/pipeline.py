"""The print-ready pipeline.

Reported to the user as the eight steps in their familiar order, but executed
in the order that keeps quality highest:

  inspect → plan print size → [reduce, if the source is bigger than the print]
  → restore (denoise/deblock) → enlarge, if needed → restore (detail definition)
  → edges → colour → DTF → export

Noise is removed before enlarging (afterwards it would be enlarged too), and
the target size is known before enlarging so the image is resampled exactly
once to its final pixel size.
"""
import math
import re

import cv2
import numpy as np

from . import color, config, dtf, edges, export, restoration, sizing, upscale
from .imaging import (bleed_rgb, load_image, open_image_header, preview_png, resize,
                      to_float, to_uint8)
from .inspection import inspect

STEPS = [
    ("inspect", "Image inspection"),
    ("upscale", "AI upscaling"),
    ("restore", "Image restoration"),
    ("edges", "Edge refinement"),
    ("color", "Color optimization"),
    ("sizing", "Print sizing"),
    ("dtf", "DTF preparation"),
    ("export", "Final export"),
]


def output_base_name(filename: str) -> str:
    stem = re.sub(r"\.[A-Za-z0-9]{1,5}$", "", filename or "artwork")
    stem = re.sub(r"[^A-Za-z0-9._-]+", "-", stem).strip("-._") or "artwork"
    return f"{stem[:80]}-print-ready"


def run(job_dir, src_path, opts, filename, report):
    """`report` is the job reporter: step(id, status, data), progress(id, f),
    file(key, name)."""
    # ── 1. Inspection ──
    report.step("inspect", "running")
    try:
        (w, h), _, _ = open_image_header(src_path)
    except Exception:
        raise ValueError("This file is not an image the server can read (PNG, JPEG, WebP or TIFF expected).")
    if w * h > config.MAX_INPUT_MP * 1e6:
        raise ValueError(f"The image is {w * h / 1e6:.0f} MP; this server accepts up to {config.MAX_INPUT_MP:g} MP.")
    rgba, meta = load_image(src_path)
    insp = inspect(rgba, meta)
    report.step("inspect", "warn" if insp["warnings"] else "done", insp)

    # Trim empty transparent margins, so the print size applies to the artwork.
    trim = None
    if opts.trim and insp["transparency"]["alpha_used"]:
        visible = rgba[..., 3] >= 8          # below this nothing reaches the film
        rows = np.flatnonzero(visible.any(axis=1))
        cols = np.flatnonzero(visible.any(axis=0))
        if rows.size and (rows[0] > 0 or cols[0] > 0 or rows[-1] < h - 1 or cols[-1] < w - 1):
            y0, y1, x0, x1 = int(rows[0]), int(rows[-1]) + 1, int(cols[0]), int(cols[-1]) + 1
            rgba = np.ascontiguousarray(rgba[y0:y1, x0:x1])
            trim = {"from_px": [w, h], "to_px": [x1 - x0, y1 - y0],
                    "removed_px": {"left": x0, "top": y0, "right": w - x1, "bottom": h - y1}}
            w, h = x1 - x0, y1 - y0

    preview_png(rgba, job_dir / "preview-before.png", config.PREVIEW_MAX_SIDE)
    report.file("preview_before", "preview-before.png")

    # ── 6. Print sizing (planned now, applied at the resample) ──
    ai = upscale.status() if opts.upscale != "off" else {"available": False, "error": "turned off"}
    plan = sizing.plan(w, h, opts, ai["available"])
    plan["ai_engine"] = ai
    plan["trim"] = trim
    if trim:
        r = trim["removed_px"]
        plan["notes"].insert(0, f"Trimmed empty transparent margins ({trim['from_px'][0]}×{trim['from_px'][1]} → "
                                f"{w}×{h}px; left {r['left']}, top {r['top']}, right {r['right']}, bottom {r['bottom']}), "
                                "so the size below is the size of the artwork itself.")
    elif opts.trim and insp["transparency"]["alpha_used"]:
        plan["notes"].insert(0, "The artwork already fills the canvas; nothing to trim.")
    report.step("sizing", "warn" if plan["warnings"] else "done", plan)
    tw, th = plan["target_px"]
    out_ppi = plan["output_ppi"]

    rgb, alpha = to_float(rgba)
    del rgba

    # A source larger than the print is reduced FIRST. Cleaning it up at full
    # size cost minutes and gigabytes on CPU for pixels the area average is
    # about to merge anyway; averaging also lowers the noise by itself.
    # Colour is averaged premultiplied, so the hidden colour of transparent
    # pixels cannot bleed into the edge.
    pre_reduced = plan["resample"] == "downscale"
    insp_r = insp
    if pre_reduced:
        a_small = cv2.resize(alpha, (tw, th), interpolation=cv2.INTER_AREA)
        c_small = cv2.resize(rgb * alpha[..., None], (tw, th), interpolation=cv2.INTER_AREA)
        rgb = np.where(a_small[..., None] > 1e-4, c_small / np.maximum(a_small[..., None], 1e-4), 0).astype(np.float32)
        alpha = np.clip(a_small, 0, 1).astype(np.float32)
        del a_small, c_small
        # Restoration strength was measured at source size; averaging k×k
        # pixels divides noise by k and blurs JPEG blocks away.
        s = plan["scale"]
        insp_r = {**insp, "noise": {**insp["noise"], "sigma": insp["noise"]["sigma"] * s},
                  "compression": {**insp["compression"], "blockiness": 1 + (insp["compression"]["blockiness"] - 1) * s}}
    bled = bleed_rgb(rgb, alpha)
    del rgb

    # ── 3a. Restoration before enlarging (after reducing) ──
    report.step("restore", "running")
    restored, before = restoration.restore_before(
        bled, alpha, insp_r, opts, plan["method"] == "ai",
        progress=lambda f: report.progress("restore", f * 0.5))
    del bled

    # ── 2. Upscaling / resampling ──
    report.step("upscale", "running")
    if plan["method"] == "ai":
        rgb, alpha_out, up = upscale.ai_upscale(
            restored, alpha, tw, th, plan["ai_factor"], insp["noise"]["sigma"], restored,
            progress=lambda f: report.progress("upscale", f))
        up_status = "done"
    elif plan["method"] == "keep":
        rgb, alpha_out = restored, alpha
        up = {"engine": "none", "reason": "Pixels already match the print size; no resampling."}
        up_status = "skipped"
    elif pre_reduced:
        rgb, alpha_out = restored, alpha
        up = {"engine": "Area averaging (premultiplied), before clean-up",
              "reason": (plan["notes"] + plan["warnings"])[-1] if (plan["notes"] or plan["warnings"]) else ""}
        up_status = "skipped"
    else:
        rgb = resize(restored, tw, th)
        alpha_out = resize(alpha, tw, th)
        up = {"engine": "Lanczos" if plan["method"] == "lanczos" else "Area averaging",
              "reason": (plan["notes"] + plan["warnings"])[-1] if (plan["notes"] or plan["warnings"]) else ""}
        up_status = "skipped" if plan["resample"] == "downscale" else "done"
    up.update(from_px=plan["source_px"], to_px=[tw, th], scale=plan["scale"])
    report.step("upscale", up_status, up)
    del restored

    # ── 3b. Restoration after resizing (detail definition) ──
    rgb, after = restoration.restore_after(rgb, alpha_out, insp, opts, plan["scale"])
    applied = before["applied"] or after["applied"]
    report.step("restore", "done" if applied else "skipped", {"before_resize": before, "after_resize": after})

    # ── 4. Edges ──
    report.step("edges", "running")
    rgb, alpha_out, edge_report = edges.refine(rgb, alpha_out, opts, insp, out_ppi, max(plan["scale"], 1.0))
    report.step("edges", "done" if insp["transparency"]["alpha_used"] else "skipped", edge_report)

    # ── 5. Colour ──
    report.step("color", "running")
    rgb, color_report = color.manage(rgb, alpha_out, opts, meta)
    proof = color_report.get("soft_proof") or {}
    report.step("color", "warn" if proof.get("out_of_gamut_pct", 0) > 5 or proof.get("error") else "done", color_report)

    # ── 7. DTF ──
    report.step("dtf", "running")
    alpha_out, underbase, parts, dtf_report = dtf.prepare(rgb, alpha_out, opts, out_ppi, trimmed=trim is not None)
    report.step("dtf", {"pass": "done", "warn": "warn", "fail": "failed"}[dtf_report["status"]], dtf_report)

    # ── 8. Export ──
    report.step("export", "running")
    rgba_out = to_uint8(rgb, alpha_out)
    base = output_base_name(filename)
    files, validation = export.write(rgba_out, underbase, job_dir, base, out_ppi, opts)
    for key, name in files.items():
        report.file(key, name)

    preview_png(rgba_out, job_dir / "preview-after.png", config.PREVIEW_MAX_SIDE)
    report.file("preview_after", "preview-after.png")
    if underbase is not None:
        white = np.dstack([np.full(underbase.shape + (3,), 255, np.uint8), underbase])
        preview_png(white, job_dir / "preview-underbase.png", config.PREVIEW_MAX_SIDE)
        report.file("preview_underbase", "preview-underbase.png")
    if parts:
        scale = config.PREVIEW_MAX_SIDE / max(tw, th)
        grow = max(3, int(math.ceil(2 / scale)) if scale < 1 else 3)
        o_rgb, o_a = dtf.detail_overlay(rgb, alpha_out, parts, grow)
        preview_png(to_uint8(o_rgb, o_a), job_dir / "preview-detail.png", config.PREVIEW_MAX_SIDE)
        report.file("preview_detail", "preview-detail.png")

    valid = all(v["valid"] for v in validation.values())
    size_report = validation["png"].get("size_reduction")
    final = {
        "output_type": opts.output_type,
        "file_size": size_report,
        "files": files,
        "validation": validation,
        "valid": valid,
        "width_px": tw, "height_px": th,
        "width_in": round(tw / out_ppi, 3), "height_in": round(th / out_ppi, 3),
        "ppi": out_ppi,
        "color_profile": "sRGB IEC61966-2.1",
        "alpha": ("8-bit palette PNG with transparency (DTG file-size limit)"
                  if size_report and size_report.get("method") == "8-bit"
                  else "8-bit straight (unassociated) alpha preserved"),
    }
    report.step("export", "done" if valid else "failed", final)
    if not valid:
        raise RuntimeError("Final file validation failed — see the export step for details.")

    warnings = list(insp["warnings"]) + list(plan["warnings"])
    warnings += [c["message"] for c in dtf_report["checks"] if c["status"] != "pass"]
    if size_report and not size_report["under_limit"]:
        warnings.append(f"DTG file is {size_report['final_bytes'] / 1048576:.1f} MB even as 8-bit, above the "
                        f"{size_report['limit_mb']:g} MB limit. Reduce the print size or resolution.")
    return {
        "output": final,
        "warnings": warnings,
        "dtf_status": dtf_report["status"],
    }
