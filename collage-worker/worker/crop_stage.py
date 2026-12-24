"""Crop completed Sunburst collages into individual artworks.

Job states: 'Sunburst Completed' → 'Cropping' → 'Cropped' (or 'Manual Review Required').
Artwork stages: 'Cropped', or 'Manual Review Required' with flags.

Files are written before the database rows, under names that include the content
hash, so a crash mid-way leaves only unreferenced files and a re-run never
collides with them. The original collage is only read.
"""
from __future__ import annotations

import hashlib
import io
import logging
from datetime import datetime, timezone

from PIL import Image
from psycopg.types.json import Jsonb

from . import config, cropping, db, imaging, jobs
from .storage import LocalStorage

log = logging.getLogger("crop")

READY, RUNNING, DONE = "Sunburst Completed", "Cropping", "Cropped"
REVIEW = "Manual Review Required"
# Artwork stages that must not be touched by a re-crop (later steps own them).
LOCKED_STAGES = ("Flare Queued", "Flare Processing", "Flare Completed", "Final Cropping",
                 "Ready for Processing", "Completed")


def _options(settings: dict, job: dict) -> dict:
    o = dict(cropping.DEFAULTS)
    o.update({k: v for k, v in (settings.get("crop") or {}).items() if k in o})
    o.update({k: v for k, v in ((job.get("request_payload") or {}).get("crop") or {}).items() if k in o})
    return o


def process(job: dict, storage: LocalStorage | None = None) -> str:
    """Crop one claimed job. Returns the final job state."""
    storage = storage or LocalStorage()
    with db.tx() as cur:
        settings = db.load_settings(cur)
        cur.execute("SELECT * FROM ai_files WHERE job_id = %s AND role = 'sunburst_collage' ORDER BY version DESC LIMIT 1",
                    (job["id"],))
        collage = cur.fetchone()
        cur.execute("SELECT grid_cols, grid_rows, density, size FROM ai_plan_boards WHERE id = %s", (job["board_id"],))
        board = cur.fetchone()
        cur.execute("SELECT a.*, p.code AS plan_code FROM ai_artworks a LEFT JOIN ai_plans p ON p.id = a.plan_id "
                    "WHERE a.board_id = %s AND a.deleted_at IS NULL ORDER BY a.cell_index", (job["board_id"],))
        artworks = cur.fetchall()

    def stop(message: str) -> str:
        with db.tx() as cur:
            jobs.transition(cur, job["id"], REVIEW, message, level="error", review_reason="Cropping needs review",
                            locked_by=None, locked_until=None)
            jobs.refresh_plan_status(cur, job["plan_id"])
        return REVIEW

    if not collage:
        return stop("No stored collage to crop")
    if not board:
        return stop("The collage has no grid definition")
    if any(a["stage"] in LOCKED_STAGES for a in artworks):
        return stop("Some artworks from this collage are already in Flare; they were not re-cropped")

    opts = _options(settings, job)
    data = storage.read(collage["rel_path"])
    if hashlib.sha256(data).hexdigest() != collage["sha256"]:
        return stop("The stored collage does not match its recorded checksum; not cropped")
    img = Image.open(io.BytesIO(data))
    img.load()
    result = cropping.analyse(img, board["grid_cols"], board["grid_rows"], board["density"],
                              requested_size=board["size"], options=opts)
    by_cell = {a["cell_index"]: a for a in artworks}
    if len(by_cell) != board["density"]:
        result.problems.append(f"The plan has {len(by_cell)} artwork records for {board['density']} cells")

    # Write every crop and preview before touching the database.
    folder = collage["rel_path"].rsplit("/", 1)[0] + "/crops"
    written = {}
    for cell in result.cells:
        art = by_cell.get(cell.index)
        if not art or not cell.crop_box:
            continue
        png = cropping.cut(img, cell.crop_box)
        thumb = imaging.thumbnail(png, 320)
        sha = hashlib.sha256(png).hexdigest()
        rel = f"{folder}/{art['code']}-{sha[:10]}.png"
        storage.put(rel, png)
        t_rel = f"{folder}/{art['code']}-{sha[:10]}.webp"
        t_sha, t_size = storage.put(t_rel, thumb)
        written[cell.index] = (rel, sha, len(png), t_rel, t_sha, t_size)

    blocking = [c for c in result.cells if cropping.needs_review(c)]
    # Grid suspect: the image shape is wrong or most cells are bad, so every crop may be off.
    geometry_suspect = any("requested" in p or "cannot hold" in p or "artwork records" in p for p in result.problems) \
        or len(blocking) > len(result.cells) / 2
    # The collage needs a person (incomplete or suspect), but clean crops of a sound grid stay usable.
    board_review = bool(result.problems) or geometry_suspect
    now = datetime.now(timezone.utc)

    with db.tx() as cur:
        cur.execute("SELECT state, locked_by FROM ai_jobs WHERE id = %s FOR UPDATE", (job["id"],))
        current = cur.fetchone()
        if current["state"] != RUNNING or current["locked_by"] != config.WORKER_ID:
            log.warning("Job %s changed while cropping; results not recorded", job["code"])
            return current["state"]
        for cell in result.cells:
            art = by_cell.get(cell.index)
            if not art:
                continue
            meta = {"cell_box": cell.cell_box, "content_box": cell.content_box, "crop_box": cell.crop_box,
                    "fill": cell.fill, "flags": cell.flags, "row": cell.row, "col": cell.col,
                    "source_size": [result.width, result.height], "options": opts}
            if cell.index in written:
                rel, sha, size, t_rel, t_sha, t_size = written[cell.index]
                cur.execute("SELECT COALESCE(MAX(version), 0) + 1 AS v FROM ai_files WHERE artwork_id = %s AND role = 'sunburst_crop'",
                            (art["id"],))
                version = cur.fetchone()["v"]
                w, h = cell.crop_box[2] - cell.crop_box[0], cell.crop_box[3] - cell.crop_box[1]
                cur.execute("INSERT INTO ai_files (role, artwork_id, job_id, version, parent_file_id, rel_path, sha256, width, height, "
                            "bytes, mime, meta, is_test) VALUES ('sunburst_crop', %s, %s, %s, %s, %s, %s, %s, %s, %s, 'image/png', %s, %s) "
                            "RETURNING id", (art["id"], job["id"], version, collage["id"], rel, sha, w, h, size, Jsonb(meta), job["is_test"]))
                crop_id = cur.fetchone()["id"]
                cur.execute("INSERT INTO ai_files (role, artwork_id, job_id, version, parent_file_id, rel_path, sha256, bytes, mime, is_test) "
                            "VALUES ('thumbnail', %s, %s, %s, %s, %s, %s, %s, 'image/webp', %s)",
                            (art["id"], job["id"], version, crop_id, t_rel, t_sha, t_size, job["is_test"]))
            stage = REVIEW if (cropping.needs_review(cell) or geometry_suspect) else DONE
            cur.execute("UPDATE ai_artworks SET stage = %s, flags = %s, sunburst_job_id = %s, updated_at = NOW() WHERE id = %s",
                        (stage, Jsonb(cell.flags), job["id"], art["id"]))

        found = sum(1 for c in result.cells if c.content_box)
        summary = {"expected": board["density"], "found": found, "flagged": {c.index: c.flags for c in result.cells if c.flags},
                   "problems": result.problems, "col_edges": result.col_edges, "row_edges": result.row_edges,
                   "gutters_clean": {"cols": result.clean_cols, "rows": result.clean_rows}}
        if board_review:
            state, level = REVIEW, "error"
            msg = "Cropping needs review: " + ("; ".join(result.problems) if result.problems else f"{len(blocking)} of {len(result.cells)} artworks flagged")
        else:
            state, level = DONE, "warn" if blocking else "info"
            msg = f"Cropped {found} of {board['density']} artworks" + (f"; {len(blocking)} flagged for review" if blocking else "")
        jobs.transition(cur, job["id"], state, msg, level=level, detail=summary, locked_by=None, locked_until=None,
                        review_reason="Cropping needs review" if board_review else None)
        jobs.refresh_plan_status(cur, job["plan_id"])
    log.info("%s: %s", job["code"], msg)
    return state


def tick() -> None:
    """Crop one collage per tick; claims are crash-safe through the job lock."""
    with db.tx() as cur:
        job = jobs.claim(cur, "sunburst", READY, RUNNING, config.WORKER_ID, config.LOCK_SECONDS)
    if not job:
        return
    try:
        process(job)
    except Exception as exc:
        log.exception("Cropping %s failed", job["code"])
        with db.tx() as cur:
            jobs.transition(cur, job["id"], REVIEW, f"Cropping error: {type(exc).__name__}: {exc}", level="error",
                            review_reason="Cropping error", locked_by=None, locked_until=None)
            jobs.refresh_plan_status(cur, job["plan_id"])
