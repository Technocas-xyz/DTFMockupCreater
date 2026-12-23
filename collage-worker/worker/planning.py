"""Astra planning logic that needs no network or database.

Everything the model returns is treated as untrusted: it is validated, checked
against the sources the search tool actually returned, de-duplicated and
reshaped into collage boards here before anything is stored.
"""
from __future__ import annotations

import hashlib
import re
from urllib.parse import urlparse

TREND_TYPES = ("emerging", "established", "seasonal", "evergreen")
COLLAGE_TYPES = ("Illustrative", "Typographic", "Mixed")
MAX_BOARDS_PER_PLAN = 5
MAX_DESIGNS_PER_PLAN = 48

# Strict structured-output schema: every property required, no extras.
_STR = {"type": "string"}
ASTRA_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["plans"],
    "properties": {
        "plans": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": [
                    "category", "niche", "sub_niche", "nano_niche", "trend_type", "collage_type",
                    "audience", "art_style", "occasions", "evidence", "recommended_artwork_count",
                    "density", "density_reason", "style_brief", "designs",
                ],
                "properties": {
                    "category": _STR,
                    "niche": _STR,
                    "sub_niche": _STR,
                    "nano_niche": _STR,
                    "trend_type": {"type": "string", "enum": list(TREND_TYPES)},
                    "collage_type": {"type": "string", "enum": list(COLLAGE_TYPES)},
                    "audience": _STR,
                    "art_style": _STR,
                    "occasions": {"type": "array", "items": _STR},
                    "evidence": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "additionalProperties": False,
                            "required": ["claim", "source_title", "source_url", "observed_on"],
                            "properties": {
                                "claim": _STR,
                                "source_title": _STR,
                                "source_url": _STR,
                                "observed_on": _STR,
                            },
                        },
                    },
                    "recommended_artwork_count": {"type": "integer"},
                    "density": {"type": "integer"},
                    "density_reason": _STR,
                    "style_brief": _STR,
                    "designs": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "additionalProperties": False,
                            "required": ["title", "concept", "text_on_artwork", "visual_elements", "palette"],
                            "properties": {
                                "title": _STR,
                                "concept": _STR,
                                "text_on_artwork": _STR,
                                "visual_elements": {"type": "array", "items": _STR},
                                "palette": {"type": "array", "items": _STR},
                            },
                        },
                    },
                },
            },
        }
    },
}


def norm(text: str | None) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9]+", " ", (text or "").lower())).strip()


def canon_url(url: str | None) -> str:
    """Host without www plus path, no query or fragment, for comparing sources."""
    try:
        p = urlparse((url or "").strip())
    except ValueError:
        return ""
    if p.scheme not in ("http", "https") or not p.netloc:
        return ""
    return p.netloc.lower().removeprefix("www.") + p.path.rstrip("/")


def plan_fingerprint(plan: dict) -> str:
    key = "|".join(norm(plan.get(k)) for k in ("niche", "sub_niche", "nano_niche"))
    return hashlib.sha1(key.encode()).hexdigest()


def design_key(design: dict) -> str:
    key = norm(design.get("title")) + "|" + norm(design.get("text_on_artwork"))
    return hashlib.sha1(key.encode()).hexdigest()


def allowed_densities(settings: dict) -> list[int]:
    """Densities that are both enabled and have a grid configured."""
    grids = settings.get("grids") or {}
    enabled = (settings.get("sunburst") or {}).get("densities") or []
    return sorted(int(d) for d in enabled if str(d) in grids)


def choose_density(requested: int, available: int, allowed: list[int]) -> int | None:
    """Largest allowed density not above the requested one that the designs can fill."""
    limit = min(requested, available) if requested in allowed else available
    fits = [d for d in allowed if d <= limit]
    return max(fits) if fits else None


def compose_board_prompt(plan: dict, designs: list[dict], cols: int, rows: int, size: str) -> str:
    """The exact text sent to the image model for one collage."""
    n = len(designs)
    lines = [
        f"Create ONE flat design sheet ({size} pixels) containing exactly {n} separate, original "
        f"artworks for printing on apparel, arranged in a strict grid of {cols} columns by {rows} rows.",
        "",
        "Layout rules (follow exactly):",
        f"- The sheet is divided into {n} equal rectangular cells. Exactly one artwork per cell, centered in its cell.",
        "- Leave a clear empty margin of at least 8% of the cell size on every side of each artwork.",
        "- No artwork may touch, cross or be cut off by its cell edge, and no two artworks may overlap.",
        "- All cells use the same solid pure white (#FFFFFF) background. No gradients, textures or shadows behind artwork.",
        "- Do not draw borders, frames, grid lines, numbers, captions, labels or watermarks.",
        "- Artwork only: no garments, mockups, models, hangers, mugs or any product photography.",
        "- Each artwork is a self-contained print graphic with its own complete composition. Do not repeat a design.",
        "- Original artwork only: no brand logos, trademarks, celebrity likenesses or licensed characters.",
        "",
        f"Theme: {plan.get('niche', '')} / {plan.get('sub_niche', '')} / {plan.get('nano_niche', '')}.",
        f"Audience: {plan.get('audience', '')}.",
        f"Style direction: {plan.get('style_brief') or plan.get('art_style', '')}",
        "",
        "Artworks, in reading order (left to right, top to bottom):",
    ]
    for i, d in enumerate(designs):
        r, c = divmod(i, cols)
        text = (d.get("text_on_artwork") or "").strip()
        parts = [f"Cell {i + 1} (row {r + 1}, column {c + 1}): {d.get('title', '').strip()}. {d.get('concept', '').strip()}"]
        if d.get("visual_elements"):
            parts.append("Elements: " + ", ".join(d["visual_elements"]) + ".")
        if d.get("palette"):
            parts.append("Palette: " + ", ".join(d["palette"]) + ".")
        parts.append(f'Text on artwork, spelled exactly: "{text}".' if text else "No text on this artwork.")
        lines.append(" ".join(parts))
    return "\n".join(lines)


def validate_plans(
    raw_plans: list,
    *,
    settings: dict,
    source_urls: set[str],
    existing_plan_fps: set[str],
    existing_design_keys: set[str],
    max_plans: int,
) -> tuple[list[dict], list[dict]]:
    """Return (accepted plans shaped for storage, rejected [{niche, reason}])."""
    allowed = allowed_densities(settings)
    grids = settings.get("grids") or {}
    accepted: list[dict] = []
    rejected: list[dict] = []
    seen_fps: set[str] = set()
    seen_keys: set[str] = set(existing_design_keys)

    def reject(p, why):
        rejected.append({"niche": str((p or {}).get("niche", ""))[:120], "reason": why})

    if not allowed:
        return [], [{"niche": "", "reason": "No collage density has a grid configured"}]

    for p in raw_plans if isinstance(raw_plans, list) else []:
        if len(accepted) >= max_plans:
            reject(p, "More plans than requested")
            continue
        if not isinstance(p, dict) or not norm(p.get("niche")):
            reject(p, "Missing niche")
            continue

        trend = str(p.get("trend_type", "")).lower()
        if trend not in TREND_TYPES:
            reject(p, f"Unknown trend type '{trend}'")
            continue
        collage_type = p.get("collage_type") if p.get("collage_type") in COLLAGE_TYPES else "Mixed"

        evidence = []
        for e in p.get("evidence") or []:
            if not isinstance(e, dict) or not canon_url(e.get("source_url")) or not norm(e.get("claim")):
                continue
            evidence.append({
                "claim": str(e["claim"]).strip()[:600],
                "source_title": str(e.get("source_title", "")).strip()[:300],
                "source_url": str(e["source_url"]).strip()[:1000],
                "observed_on": str(e.get("observed_on", "")).strip()[:40],
                # True only when the search tool itself returned this page.
                "verified": canon_url(e["source_url"]) in source_urls,
            })
        if not evidence:
            reject(p, "No usable evidence with a source link")
            continue
        if source_urls and not any(e["verified"] for e in evidence):
            reject(p, "None of the evidence links appear in the search results")
            continue

        fp = plan_fingerprint(p)
        if fp in existing_plan_fps or fp in seen_fps:
            reject(p, "Duplicate of an existing plan")
            continue

        designs, keys = [], set()
        for d in p.get("designs") or []:
            if not isinstance(d, dict) or not norm(d.get("title")) or not norm(d.get("concept")):
                continue
            k = design_key(d)
            if k in keys or k in seen_keys:
                continue
            keys.add(k)
            designs.append({
                "title": str(d["title"]).strip()[:120],
                "concept": str(d["concept"]).strip()[:700],
                "text_on_artwork": str(d.get("text_on_artwork", "")).strip()[:120],
                "visual_elements": [str(x).strip()[:60] for x in (d.get("visual_elements") or [])][:8],
                "palette": [str(x).strip()[:30] for x in (d.get("palette") or [])][:6],
                "key": k,
            })

        recommended = p.get("recommended_artwork_count")
        available = min(len(designs), MAX_DESIGNS_PER_PLAN)
        if isinstance(recommended, int) and 0 < recommended < available:
            available = recommended
        requested = p.get("density") if isinstance(p.get("density"), int) else 0
        density = choose_density(requested, available, allowed)
        if density is None:
            reject(p, f"Only {available} unique designs; smallest collage is {allowed[0]}")
            continue
        n_boards = min(available // density, MAX_BOARDS_PER_PLAN)
        designs = designs[: n_boards * density]

        grid = grids[str(density)]
        cols, rows, size = int(grid["cols"]), int(grid["rows"]), str(grid["size"])
        boards = []
        for b in range(n_boards):
            chunk = designs[b * density:(b + 1) * density]
            boards.append({
                "board_no": b + 1, "density": density, "cols": cols, "rows": rows, "size": size,
                "designs": chunk, "prompt": compose_board_prompt(p, chunk, cols, rows, size),
            })

        seen_fps.add(fp)
        seen_keys |= keys
        accepted.append({
            "category": str(p.get("category", "")).strip()[:120],
            "niche": str(p["niche"]).strip()[:200],
            "sub_niche": str(p.get("sub_niche", "")).strip()[:200],
            "nano_niche": str(p.get("nano_niche", "")).strip()[:200],
            "trend_type": trend,
            "collage_type": collage_type,
            "audience": str(p.get("audience", "")).strip()[:600],
            "art_style": str(p.get("art_style", "")).strip()[:600],
            "style_brief": str(p.get("style_brief", "")).strip()[:1500],
            "occasions": [str(x).strip()[:60] for x in (p.get("occasions") or [])][:10],
            "density_reason": str(p.get("density_reason", "")).strip()[:600],
            "evidence": evidence,
            "evidence_checked": bool(source_urls),
            "fingerprint": fp,
            "density": density,
            "artwork_count": n_boards * density,
            "boards": boards,
        })
    return accepted, rejected


def build_astra_input(*, today: str, focus: str, plan_count: int, allowed: list[int],
                      avoid_niches: list[str], categories: list[str]) -> str:
    """Instructions for the research run."""
    avoid = "; ".join(avoid_niches[:80]) or "none yet"
    cats = ", ".join(categories) or "any category that sells well on printed apparel"
    return f"""You are the trend researcher and creative planner for a print-on-demand apparel business (DTF and DTG t-shirt prints). Today is {today}.

Task: use web search to research current demand, then propose {plan_count} distinct artwork plans. Each plan is one niche direction that will become one or more collages of original artwork.

Research rules:
- Base every plan on evidence you actually found with web search: marketplace listings and rankings, search-interest data, seasonal calendars, retailer or industry trend reports. Do not invent trends or statistics.
- For each plan give at least two evidence items. Each needs the claim it supports, the page title, the exact URL you opened or received from search, and the date you observed it. Never fabricate a URL.
- Mix emerging, established, seasonal and evergreen trends, and label each correctly.
- Work from niche to sub-niche to nano-niche (for example Outdoors / Camping / Retro alpine sunset).
- Categories to focus on: {cats}.
- Extra operator focus: {focus or 'none'}.
- Avoid repeating these niches that were planned recently: {avoid}.

Artwork rules:
- Original concepts only. No brand names, trademarks, celebrity names or licensed characters in artwork or text.
- Give every artwork a distinct concept. Do not repeat a design inside or across plans.
- Pick the collage density per plan from {allowed} artworks per collage: use lower numbers (4 or 8) for detailed, illustrative or text-heavy artwork and higher numbers (16 or 24) for simple icons, badges and short slogans. Explain the choice in density_reason.
- recommended_artwork_count is the total artworks for the plan. Supply at least that many designs, and make it a multiple of the density.
- Keep text on artwork short and spell it exactly. Leave it empty for purely illustrative designs.
- style_brief is the shared visual direction (line weight, shading, colour limits, print-friendly flat colours) for the whole plan."""
