"""Job state, event log, locking and cost recording."""
from __future__ import annotations

from decimal import Decimal

from psycopg import sql
from psycopg.types.json import Jsonb

# Columns a transition may set. Anything else is a bug, not input.
_FIELDS = {
    "model", "requested_model", "quality", "size", "submission_state", "openai_batch_id",
    "openai_file_id", "openai_request_id", "attempts", "next_attempt_at", "locked_by",
    "locked_until", "estimated_cost_usd", "actual_cost_usd", "review_reason",
    "submitted_at", "completed_at", "duration_ms", "request_payload", "batch_id", "custom_id",
}


class LockLost(Exception):
    """Another worker took the job after our lock expired."""


def log(cur, job_id: int, message: str, *, level: str = "info", detail=None,
        from_state: str | None = None, to_state: str | None = None) -> None:
    cur.execute(
        "INSERT INTO ai_job_events (job_id, level, from_state, to_state, message, detail) "
        "VALUES (%s, %s, %s, %s, %s, %s)",
        (job_id, level, from_state, to_state, message[:2000], Jsonb(detail) if detail is not None else None),
    )


def transition(cur, job_id: int, to_state: str, message: str, *, level: str = "info",
               detail=None, **fields) -> None:
    bad = set(fields) - _FIELDS
    if bad:
        raise ValueError(f"Unknown job fields: {sorted(bad)}")
    cur.execute("SELECT state FROM ai_jobs WHERE id = %s FOR UPDATE", (job_id,))
    row = cur.fetchone()
    if not row:
        raise LookupError(f"Job {job_id} does not exist")
    sets = [sql.SQL("state = %s"), sql.SQL("updated_at = NOW()")]
    params: list = [to_state]
    for name, value in fields.items():
        sets.append(sql.SQL("{} = %s").format(sql.Identifier(name)))
        params.append(Jsonb(value) if name == "request_payload" else value)
    params.append(job_id)
    cur.execute(sql.SQL("UPDATE ai_jobs SET {} WHERE id = %s").format(sql.SQL(", ").join(sets)), params)
    log(cur, job_id, message, level=level, detail=detail, from_state=row["state"], to_state=to_state)


def set_fields(cur, job_id: int, **fields) -> None:
    bad = set(fields) - _FIELDS
    if bad:
        raise ValueError(f"Unknown job fields: {sorted(bad)}")
    sets = [sql.SQL("updated_at = NOW()")]
    params: list = []
    for name, value in fields.items():
        sets.append(sql.SQL("{} = %s").format(sql.Identifier(name)))
        params.append(Jsonb(value) if name == "request_payload" else value)
    params.append(job_id)
    cur.execute(sql.SQL("UPDATE ai_jobs SET {} WHERE id = %s").format(sql.SQL(", ").join(sets)), params)


def claim(cur, kind: str, queued: str, processing: str, worker_id: str, lock_seconds: int):
    """Take one queued job, or one whose worker died mid-run. Returns the row or None."""
    cur.execute(
        """
        WITH picked AS (
            SELECT id, state AS prev_state FROM ai_jobs
            WHERE kind = %(kind)s AND deleted_at IS NULL AND (
                  (state = %(queued)s AND (next_attempt_at IS NULL OR next_attempt_at <= NOW()))
               OR (state = %(processing)s AND locked_until < NOW()))
            ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1)
        UPDATE ai_jobs j SET state = %(processing)s, locked_by = %(worker)s,
               locked_until = NOW() + make_interval(secs => %(lock)s), updated_at = NOW()
        FROM picked WHERE j.id = picked.id
        RETURNING j.*, picked.prev_state
        """,
        {"kind": kind, "queued": queued, "processing": processing, "worker": worker_id, "lock": lock_seconds},
    )
    return cur.fetchone()


def heartbeat(cur, job_id: int, worker_id: str, lock_seconds: int) -> None:
    cur.execute(
        "UPDATE ai_jobs SET locked_until = NOW() + make_interval(secs => %s) "
        "WHERE id = %s AND locked_by = %s",
        (lock_seconds, job_id, worker_id),
    )
    if cur.rowcount != 1:
        raise LockLost(f"Job {job_id} is no longer locked by this worker")


def prices(cur, model: str, mode: str) -> dict[str, Decimal]:
    """Latest effective price per metric for a model, in USD per million tokens."""
    cur.execute(
        "SELECT DISTINCT ON (metric) metric, usd_per_million FROM ai_pricing "
        "WHERE model = %s AND mode = %s AND effective_from <= NOW() "
        "ORDER BY metric, effective_from DESC",
        (model, mode),
    )
    return {r["metric"]: Decimal(r["usd_per_million"]) for r in cur.fetchall()}


def text_cost(p: dict[str, Decimal], input_tokens: int, cached: int, output_tokens: int):
    """Cost in USD and whether every needed price was known."""
    fresh = max(input_tokens - cached, 0)
    needed = [("text_in", fresh), ("text_cached_in", cached), ("text_out", output_tokens)]
    priced = all(m in p for m, n in needed if n > 0)
    cost = sum((p.get(m, Decimal(0)) * n for m, n in needed), Decimal(0)) / Decimal(1_000_000)
    return cost, priced


def record_text_usage(cur, job_id: int, role: str, model: str, *, input_tokens: int, cached: int,
                      output_tokens: int, tool_calls: int, duration_ms: int, mode: str = "standard",
                      is_test: bool = False) -> Decimal:
    cost, priced = text_cost(prices(cur, model, mode), input_tokens, cached, output_tokens)
    cur.execute(
        "INSERT INTO ai_usage (job_id, role, model, mode, text_in_tokens, text_cached_tokens, "
        "text_out_tokens, cost_usd, priced, tool_calls, duration_ms, is_test) "
        "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
        (job_id, role, model, mode, max(input_tokens - cached, 0),
         cached, output_tokens, cost, priced, tool_calls, duration_ms, is_test),
    )
    return cost


def image_cost(p: dict[str, Decimal], text_in: int, image_in: int, image_out: int):
    """Cost in USD of an image request and whether every needed price was known."""
    needed = [("text_in", text_in), ("image_in", image_in), ("image_out", image_out)]
    priced = all(m in p for m, n in needed if n > 0)
    cost = sum((p.get(m, Decimal(0)) * n for m, n in needed), Decimal(0)) / Decimal(1_000_000)
    return cost, priced


def record_image_usage(cur, job_id: int, role: str, model: str, *, mode: str, custom_id: str | None,
                       text_in: int, image_in: int, image_out: int, duration_ms: int | None,
                       is_test: bool = False) -> tuple[Decimal, bool]:
    cost, priced = image_cost(prices(cur, model, mode), text_in, image_in, image_out)
    cur.execute(
        "INSERT INTO ai_usage (job_id, role, model, mode, custom_id, text_in_tokens, image_in_tokens, "
        "image_out_tokens, cost_usd, priced, duration_ms, is_test) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
        (job_id, role, model, mode, custom_id, text_in, image_in, image_out, cost, priced, duration_ms, is_test),
    )
    return cost, priced


PLAN_PROGRESS = ["Sunburst Queued", "Sunburst Processing", "Sunburst Completed", "Cropping", "Cropped",
                 "Flare Queued", "Flare Processing", "Flare Completed"]


def refresh_plan_status(cur, plan_id: int | None) -> None:
    """Derive a plan's status from its collages.

    Per Sunburst collage: once it has Flare jobs, those decide (a Sunburst job left in review
    after its crops were resolved and sent on no longer matters); otherwise its newest Sunburst job.
    A Flare job replaced by a retry is ignored.
    """
    if not plan_id:
        return
    cur.execute(
        """WITH sb AS (SELECT DISTINCT ON (board_id) board_id, state FROM ai_jobs
                       WHERE plan_id = %s AND kind = 'sunburst' AND deleted_at IS NULL ORDER BY board_id, id DESC),
                fl AS (SELECT j.board_id, j.state FROM ai_jobs j
                       WHERE j.plan_id = %s AND j.kind IN ('flare','flare_single') AND j.deleted_at IS NULL
                         AND NOT EXISTS (SELECT 1 FROM ai_jobs r WHERE r.request_payload->>'retry_of' = j.id::text
                                         AND r.deleted_at IS NULL))
           SELECT fl.state FROM fl
           UNION ALL
           SELECT sb.state FROM sb WHERE NOT EXISTS (SELECT 1 FROM fl WHERE fl.board_id = sb.board_id)""",
        (plan_id, plan_id))
    states = [r["state"] for r in cur.fetchall()]
    if not states:
        return
    if any(s in ("Failed", "Manual Review Required") for s in states):
        status = "Manual Review Required"
    else:
        # The plan is as far along as its least advanced collage.
        known = [s for s in states if s in PLAN_PROGRESS]
        status = min(known, key=PLAN_PROGRESS.index) if known else "Sunburst Queued"
    cur.execute(
        "UPDATE ai_plans SET status = %s, updated_at = NOW() WHERE id = %s "
        "AND status = ANY(%s) AND status <> %s", (status, plan_id, [*PLAN_PROGRESS, "Manual Review Required"], status))
