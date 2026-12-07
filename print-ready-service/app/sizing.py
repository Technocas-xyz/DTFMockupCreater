"""Step 6 — Print sizing.

Worked out *before* any processing, because it decides how much enlargement is
needed and therefore whether AI upscaling runs at all. The artwork's aspect
ratio is always kept: a width and height that disagree are treated as a box the
artwork must fit inside, never as a stretch.
"""
from . import config

# Within this much of the target the pixels are kept as they are and only the
# PPI written into the file changes — resampling would cost sharpness for a
# size difference nobody could measure on a shirt.
KEEP_TOLERANCE = 0.01
# Enlargements this small gain nothing from super-resolution.
AI_MIN_SCALE = 1.25


def plan(src_w: int, src_h: int, opts, ai_available: bool) -> dict:
    ppi = float(opts.ppi)
    aspect = src_w / src_h
    tw, th = opts.target_width_in, opts.target_height_in
    notes, warnings = [], []

    if tw and th:
        source = "target box"
        if tw / th > aspect:
            height_in, width_in = th, th * aspect
        else:
            width_in, height_in = tw, tw / aspect
        if abs((tw / th) / aspect - 1) > 0.01:
            notes.append(f'Requested {tw:g}" × {th:g}" does not match the artwork proportions; '
                         f'fitted inside it at {width_in:.2f}" × {height_in:.2f}".')
    elif tw:
        source, width_in, height_in = "target width", tw, tw / aspect
    elif th:
        source, height_in, width_in = "target height", th, th * aspect
    else:
        source = "default width"
        width_in = config.DEFAULT_WIDTH_IN
        height_in = width_in / aspect
        notes.append(f'No size given: width locked to {width_in}" with proportional height.')

    target_w = max(1, round(width_in * ppi))
    target_h = max(1, round(height_in * ppi))
    scale = target_w / src_w
    effective_ppi = src_w / width_in

    if target_w * target_h > config.MAX_OUTPUT_MP * 1e6:
        raise ValueError(f"{width_in:.2f}\" × {height_in:.2f}\" at {ppi:g} PPI is "
                         f"{target_w * target_h / 1e6:.0f} MP, above this server's "
                         f"{config.MAX_OUTPUT_MP:g} MP limit.")

    output_ppi = ppi
    if abs(scale - 1) <= KEEP_TOLERANCE:
        resample, method = "none", "keep"
        target_w, target_h = src_w, src_h
        output_ppi = effective_ppi
        notes.append(f"Source already gives {effective_ppi:.1f} PPI at this size; pixels kept unchanged.")
    elif scale < 1:
        resample, method = "downscale", "area"
        notes.append(f"Source has more pixels than needed ({effective_ppi:.0f} PPI); reduced to {ppi:g} PPI.")
    else:
        resample = "upscale"
        mode = opts.upscale
        if mode == "off":
            method = "lanczos"
            notes.append("AI upscaling is turned off; Lanczos resampling used.")
        elif mode == "auto" and scale <= AI_MIN_SCALE:
            method = "lanczos"
            notes.append(f"Only ×{scale:.2f} enlargement needed; AI upscaling not worthwhile.")
        elif not ai_available:
            method = "lanczos"
            warnings.append("The AI upscaling model is not available on this server; Lanczos used instead.")
        elif src_w * src_h > config.AI_MAX_INPUT_MP * 1e6:
            method = "lanczos"
            warnings.append(f"Source is {src_w * src_h / 1e6:.1f} MP, above the {config.AI_MAX_INPUT_MP:g} MP "
                            "CPU limit for AI upscaling; Lanczos used instead.")
        else:
            method = "ai"
        if scale > 8:
            warnings.append(f"The source is very small for this print size (×{scale:.1f} enlargement, "
                            f"{effective_ppi:.0f} PPI). Expect visible softness.")

    ai_factor = None
    if method == "ai":
        ai_factor = 2 if (opts.upscale == "2x" or (opts.upscale == "auto" and scale <= 2)) else 4

    return {
        "size_source": source,
        "width_in": round(width_in, 3),
        "height_in": round(height_in, 3),
        "target_ppi": ppi,
        "output_ppi": round(output_ppi, 3),
        "source_px": [src_w, src_h],
        "target_px": [target_w, target_h],
        "scale": round(scale, 4),
        "source_ppi_at_size": round(effective_ppi, 1),
        "resample": resample,
        "method": method,
        "ai_factor": ai_factor,
        "notes": notes,
        "warnings": warnings,
    }
