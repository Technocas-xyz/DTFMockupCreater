"""Flare reconstruction: /v1/images/edits through the Batch API, cropped Sunburst artworks as references.

Planning (this module) turns accepted crops into Flare jobs:
  * per source collage, artworks in cell order, groups of up to `flare.group_size` (8)
  * a short last group gets a grid sized for it and empty cells, never filler designs
  * individual mode: one artwork per job
  * every job stores the ordered sources and the exact crop versions used
    (ai_files role 'flare_reference' + ai_artwork_links group_position)

Submission and results use batching.py exactly as Sunburst does.
"""
from __future__ import annotations

import base64
import hashlib
import logging

from psycopg.types.json import Jsonb

from . import batching, db, jobs
from .openai_client import OpenAIClient

log = logging.getLogger("flare")

ENDPOINT = "/v1/images/edits"
QUEUED, PROCESSING, DONE = "Flare Queued", "Flare Processing", "Flare Completed"
KINDS = ("flare", "flare_single")

# Grid and size per number of artworks in one Flare request. Each artwork gets a larger
# cell than in the Sunburst sheet. Totals stay within 2560x1440 worth of pixels, the
# limit above which GPT-Image-2.5 resolutions are documented as experimental.
DEFAULT_GRIDS = {
    "1": {"cols": 1, "rows": 1, "size": "1920x1920"},
    "2": {"cols": 2, "rows": 1, "size": "2560x1280"},
    "3": {"cols": 3, "rows": 1, "size": "2688x896"},
    "4": {"cols": 2, "rows": 2, "size": "1920x1920"},
    "5": {"cols": 3, "rows": 2, "size": "2304x1536"},
    "6": {"cols": 3, "rows": 2, "size": "2304x1536"},
    "7": {"cols": 4, "rows": 2, "size": "2560x1280"},
    "8": {"cols": 4, "rows": 2, "size": "2560x1280"},
}


def groups(artworks: list, group_size: int) -> list[list]:
    """Fixed order (cell index), consecutive chunks; the last one may be short."""
    ordered = sorted(artworks, key=lambda a: a["cell_index"])
    size = max(1, min(int(group_size), 16))
    return [ordered[i:i + size] for i in range(0, len(ordered), size)]


def grid_for(n: int, settings: dict) -> dict:
    grids = {**DEFAULT_GRIDS, **((settings.get("flare") or {}).get("grids") or {})}
    g = grids.get(str(n))
    if not g:
        raise ValueError(f"No Flare grid is configured for {n} artworks")
    if g["cols"] * g["rows"] < n:
        raise ValueError(f"The Flare grid for {n} artworks has only {g['cols'] * g['rows']} cells")
    return g


def compose_prompt(sources: list, cols: int, rows: int, size: str, plan: dict) -> str:
    n = len(sources)
    cells = cols * rows
    lines = [
        f"Reconstruct the {n} attached reference artwork{'s' if n > 1 else ''} as ONE new design sheet of {size} pixels"
        + (f", a strict grid of {cols} columns by {rows} rows." if cells > 1 else "."),
        f"The reference images are attached in a fixed order. Reference image k belongs in cell k "
        "(reading order: left to right, top to bottom)." if cells > 1 else "",
        "",
        "For every artwork:",
        "- Reproduce the same design faithfully: the same concept, subject, composition, layout, typography and lettering style, colour palette and illustration style.",
        "- Do not add, remove, rename, move or reinterpret any element. Do not change the wording or meaning of any text.",
        "- Redraw it cleanly at a higher level of detail: sharper line work, crisper edges, cleaner flat colour fills, refined small details and clearer lettering.",
        "- Keep it complete and centred in its own cell with a clear empty margin; nothing may touch or cross a cell edge or another artwork." if cells > 1
        else "- Keep it complete and centred with a clear empty margin on every side.",
        "",
        "Sheet rules: solid pure white (#FFFFFF) background everywhere, no borders, frames, grid lines, labels, numbers or watermarks, "
        "no garments, mockups or product photos, and no artworks other than the references.",
    ]
    if cells > n:
        lines.append(f"Cells {n + 1} to {cells} must stay completely empty white. Do not put any design in them.")
    if plan.get("art_style"):
        lines.append(f"Shared style of the set, for reference only: {plan['art_style']}")
    lines += ["", "Cells:"]
    for s in sources:
        r, c = divmod(s["position"] - 1, cols)
        text = (s.get("text_on_artwork") or "").strip()
        where = f"Cell {s['position']} (row {r + 1}, column {c + 1})" if cells > 1 else "The artwork"
        lines.append(f"{where} = reference image {s['position']}: {s['title']}. "
                     + (f'Text, spelled exactly: "{text}".' if text else "No text."))
    return "\n".join(l for l in lines if l is not None)


def _estimate(cur, model: str, quality: str, size: str):
    cur.execute("SELECT AVG(actual_cost_usd) AS a FROM ai_jobs WHERE kind = ANY(%s) AND state = %s AND model = %s "
                "AND quality = %s AND size = %s AND is_test = FALSE AND actual_cost_usd IS NOT NULL",
                (list(KINDS), DONE, model, quality, size))
    a = cur.fetchone()["a"]
    return float(a) if a is not None else None


def effective_model(cur, settings: dict) -> tuple[str | None, str]:
    """Batch only: the configured Flare model if it supports Batch, else its fallback."""
    models = settings.get("models") or {}
    primary, fallback = models.get("flare") or "", models.get("flare_fallback") or ""
    cur.execute("SELECT model, supports_batch, available FROM ai_model_capabilities WHERE model = ANY(%s)", ([primary, fallback],))
    ok = {r["model"] for r in cur.fetchall() if r["supports_batch"] and r["available"] is not False}
    if primary in ok:
        return primary, primary
    if fallback in ok:
        return fallback, primary
    return None, primary


def plan_for_job(cur, sb_job: dict, settings: dict, *, individual: bool | None = None, created_by=None) -> list[str]:
    """Create Flare jobs for the accepted crops of one Sunburst job. Returns the new job codes."""
    fcfg = settings.get("flare") or {}
    individual = bool(fcfg.get("individual_mode")) if individual is None else individual
    model, requested = effective_model(cur, settings)
    if not model:
        jobs.log(cur, sb_job["id"], f"Not sent to Flare: no Batch-capable Flare model ({requested} and its fallback)", level="error")
        return []
    quality = fcfg.get("quality") or "medium"

    # Eligible: accepted crops of this collage that are not already in Flare. Lock them so two
    # planners cannot send the same artwork twice.
    cur.execute(
        """SELECT a.id, a.code, a.cell_index, a.name, a.brief, f.id AS crop_id, f.rel_path, f.sha256, f.width, f.height
           FROM ai_artworks a
           JOIN LATERAL (SELECT * FROM ai_files x WHERE x.artwork_id = a.id AND x.role = 'sunburst_crop'
                         ORDER BY x.version DESC LIMIT 1) f ON TRUE
           WHERE a.board_id = %s AND a.stage = 'Cropped' AND a.deleted_at IS NULL
           ORDER BY a.cell_index FOR UPDATE OF a""", (sb_job["board_id"],))
    eligible = cur.fetchall()
    if not eligible:
        return []
    cur.execute("SELECT * FROM ai_plans WHERE id = %s", (sb_job["plan_id"],))
    plan = cur.fetchone() or {}

    made = []
    for grp in groups(eligible, 1 if individual else int(fcfg.get("group_size", 8))):
        grid = grid_for(len(grp), settings)
        sources = [{"position": i + 1, "artwork_id": a["id"], "code": a["code"], "cell_index": a["cell_index"],
                    "title": a["name"] or (a["brief"] or {}).get("title") or a["code"],
                    "text_on_artwork": (a["brief"] or {}).get("text_on_artwork", ""),
                    "crop_file_id": a["crop_id"], "sha256": a["sha256"]} for i, a in enumerate(grp)]
        prompt = compose_prompt(sources, grid["cols"], grid["rows"], grid["size"], plan)
        key = "flare:" + hashlib.sha1(",".join(f"{s['artwork_id']}@{s['crop_file_id']}" for s in sources).encode()).hexdigest()
        cur.execute(
            """INSERT INTO ai_jobs (kind, plan_id, board_id, parent_job_id, state, model, requested_model, quality, size, density,
                   idempotency_key, estimated_cost_usd, request_payload, is_test, created_by)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
               ON CONFLICT (idempotency_key) DO NOTHING RETURNING id, code""",
            ("flare_single" if len(grp) == 1 and individual else "flare", sb_job["plan_id"], sb_job["board_id"], sb_job["id"],
             QUEUED, model, requested, quality, grid["size"], len(grp), key, _estimate(cur, model, quality, grid["size"]),
             Jsonb({"prompt": prompt, "cols": grid["cols"], "rows": grid["rows"], "sources": sources,
                    "source_job": sb_job["code"], "individual": individual}),
             sb_job["is_test"], created_by))
        row = cur.fetchone()
        if not row:
            continue  # this exact set was already sent
        for s, a in zip(sources, grp):
            cur.execute("INSERT INTO ai_files (role, artwork_id, job_id, version, parent_file_id, rel_path, sha256, width, height, "
                        "bytes, mime, meta, is_test) SELECT 'flare_reference', %s, %s, 1, id, rel_path, sha256, width, height, bytes, "
                        "mime, %s, is_test FROM ai_files WHERE id = %s",
                        (a["id"], row["id"], Jsonb({"position": s["position"]}), a["crop_id"]))
            cur.execute("INSERT INTO ai_artwork_links (source_artwork_id, flare_job_id, group_position) VALUES (%s, %s, %s)",
                        (a["id"], row["id"], s["position"]))
            cur.execute("UPDATE ai_artworks SET stage = %s, flare_job_id = %s, updated_at = NOW() WHERE id = %s",
                        (QUEUED, row["id"], a["id"]))
        span = f"{grp[0]['cell_index']:02d}–{grp[-1]['cell_index']:02d}"
        jobs.log(cur, row["id"], f"Queued from {sb_job['code']} designs {span} ({len(grp)} artworks, {grid['cols']}x{grid['rows']}, {grid['size']})",
                 to_state=QUEUED)
        made.append(row["code"])
    if made:
        jobs.log(cur, sb_job["id"], f"Sent to Flare: {', '.join(made)}")
        jobs.refresh_plan_status(cur, sb_job["plan_id"])
    return made


def planner_tick() -> None:
    """Forward cleanly cropped collages once (auto), and any collage an operator sent."""
    with db.tx() as cur:
        settings = db.load_settings(cur)
        auto = (settings.get("flare") or {}).get("auto_queue", True)
        cur.execute(
            """SELECT * FROM ai_jobs WHERE kind = 'sunburst' AND deleted_at IS NULL AND (
                   (request_payload ? 'flare_request')
                OR (%s AND state = 'Cropped' AND NOT (request_payload ? 'flare_auto_done')
                    -- wait until no crop of this collage is still being reviewed, so groups stay whole
                    AND NOT EXISTS (SELECT 1 FROM ai_artworks a WHERE a.board_id = ai_jobs.board_id
                                    AND a.deleted_at IS NULL AND a.stage = 'Manual Review Required')))
               ORDER BY id LIMIT 5 FOR UPDATE SKIP LOCKED""", (bool(auto),))
        for j in cur.fetchall():
            req = (j["request_payload"] or {}).get("flare_request") or {}
            plan_for_job(cur, j, settings, individual=req.get("individual"), created_by=req.get("by"))
            cur.execute("UPDATE ai_jobs SET request_payload = (request_payload - 'flare_request') || %s WHERE id = %s",
                        (Jsonb({"flare_auto_done": True}), j["id"]))


def build_body(job: dict, storage) -> dict:
    """Edits request with every reference as a base64 data URL, in the stored order."""
    payload = job["request_payload"] or {}
    images = []
    with db.tx() as cur:
        for s in sorted(payload.get("sources") or [], key=lambda s: s["position"]):
            cur.execute("SELECT rel_path, sha256 FROM ai_files WHERE id = %s", (s["crop_file_id"],))
            f = cur.fetchone()
            if not f:
                raise batching.LineError(f"Reference {s['code']} is missing")
            data = storage.read(f["rel_path"])
            if hashlib.sha256(data).hexdigest() != s["sha256"]:
                raise batching.LineError(f"Reference {s['code']} changed on disk since it was queued")
            url = "data:image/png;base64," + base64.b64encode(data).decode()
            if len(url) > batching.MAX_IMAGE_URL_CHARS:
                raise batching.LineError(f"Reference {s['code']} is too large to send")
            images.append({"image_url": url})
    if not images or len(images) > 16:
        raise batching.LineError(f"A Flare request needs 1 to 16 references, this one has {len(images)}")
    return {"model": job["model"], "prompt": payload["prompt"], "images": images, "size": job["size"],
            "quality": job["quality"], "n": 1, "output_format": "png", "background": "opaque"}


def store_result(cur, storage, job, png, width, height, thumb) -> str:
    batching.store_collage(cur, storage, job, png, width, height, thumb, role="flare_collage", stem="flare-collage")
    cur.execute("UPDATE ai_artworks SET stage = %s, updated_at = NOW() WHERE id IN "
                "(SELECT source_artwork_id FROM ai_artwork_links WHERE flare_job_id = %s) AND stage IN (%s, %s)",
                (DONE, job["id"], QUEUED, PROCESSING))
    return f"Reconstructed collage stored ({width}x{height}, {job['density']} artworks)"


STAGE = batching.Stage(name="flare", kinds=KINDS, endpoint=ENDPOINT, queued=QUEUED, processing=PROCESSING, done=DONE,
                       build_body=build_body, store_result=store_result)


def startup_recovery() -> None:
    batching.startup_recovery(STAGE)


def tick() -> None:
    planner_tick()
    batching.tick(STAGE, lambda: OpenAIClient())
