"""Sunburst collage generation through the OpenAI Batch API.

Money safety rules, in order of importance:
  1. A batch is created at OpenAI at most once per ai_batches row. Its key travels
     as batch metadata, so if the reply is lost the batch is found again, never recreated.
  2. A batch whose creation is still unknown after several checks goes to Manual Review.
     It is never recreated automatically.
  3. Only requests that provably did not run (expired, rate limited, server error) are
     queued again. Moderation and validation failures are final until an operator edits the plan.
  4. Each result line is stored exactly once: the job must still be 'Sunburst Processing'.
"""
from __future__ import annotations

import base64
import json
import logging
import os
import re
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

from . import config, db, imaging, jobs
from .openai_client import OpenAIClient, OpenAIError, RateLimited, Rejected, Uncertain, scrub
from .storage import LocalStorage

log = logging.getLogger("sunburst")

ENDPOINT = "/v1/images/generations"
QUEUED, PROCESSING, DONE = "Sunburst Queued", "Sunburst Processing", "Sunburst Completed"
IN_FLIGHT = {"validating", "in_progress", "finalizing", "cancelling"}
QUALITIES = {"low", "medium", "high", "xhigh", "max", "auto"}
# Failures that mean the request did not run, so another attempt cannot double-bill.
RETRYABLE = {"batch_expired", "server_error", "internal_error", "rate_limit_exceeded", "timeout"}
MAX_PROMPT_CHARS = 30000
UNCERTAIN_MAX_CHECKS = 4


def batch_dir() -> Path:
    p = Path(config.DATA_DIR) / "batches"
    p.mkdir(parents=True, exist_ok=True)
    return p


def valid_size(size: str) -> str | None:
    """Return a reason when the size is not accepted for these models, else None."""
    m = re.fullmatch(r"(\d{2,5})x(\d{2,5})", size or "")
    if not m:
        return f"Size '{size}' is not WIDTHxHEIGHT"
    w, h = int(m[1]), int(m[2])
    if w % 16 or h % 16:
        return "Width and height must be multiples of 16"
    if max(w, h) > 3840:
        return "Neither edge may exceed 3840 pixels"
    if max(w, h) / min(w, h) > 3:
        return "Aspect ratio must be between 1:3 and 3:1"
    if not 655_360 <= w * h <= 8_294_400:
        return "Total pixels must be between 655,360 and 8,294,400"
    return None


def build_line(job: dict) -> dict:
    """One JSONL request. custom_id is the job code, which is how results map back."""
    return {
        "custom_id": job["code"], "method": "POST", "url": ENDPOINT,
        "body": {
            "model": job["model"], "prompt": (job["request_payload"] or {})["prompt"],
            "size": job["size"], "quality": job["quality"], "n": 1,
            "output_format": "png", "background": "opaque",
        },
    }


def backoff_seconds(queue_cfg: dict, attempts: int) -> int:
    base = int(queue_cfg.get("backoff_base_seconds", 60))
    cap = int(queue_cfg.get("backoff_max_seconds", 3600))
    return min(base * (2 ** max(attempts - 1, 0)), cap)


def classify(code: str | None, status: int | None, err_type: str | None = None) -> bool:
    """True when the failure is safe and sensible to retry automatically."""
    if err_type == "image_generation_user_error" or code in ("moderation_blocked", "insufficient_quota",
                                                              "credit_balance_exhausted"):
        return False
    if code in RETRYABLE:
        return True
    return status is not None and (status == 429 or status >= 500)


# ── submission ───────────────────────────────────────────────────────────────

def _precheck(job: dict, caps: dict, queue_cfg: dict, budget: dict) -> str | None:
    cap = caps.get(job["model"])
    if not cap or not cap["supports_batch"] or cap["available"] is False:
        return f"{job['model']} is not marked as Batch-capable"
    if bad := valid_size(job["size"]):
        return bad
    if job["quality"] not in QUALITIES:
        return f"Quality '{job['quality']}' is not supported"
    prompt = (job["request_payload"] or {}).get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        return "The job has no prompt"
    if len(prompt) > MAX_PROMPT_CHARS:
        return f"Prompt is longer than {MAX_PROMPT_CHARS} characters"
    per_job = float(budget.get("per_job_usd") or 0)
    if budget.get("enforce") and per_job > 0 and job["estimated_cost_usd"] is not None \
            and float(job["estimated_cost_usd"]) > per_job:
        return f"Estimated cost ${float(job['estimated_cost_usd']):.2f} is above the per-collage limit ${per_job:.2f}"
    return None


def _spent(cur, unit: str) -> float:
    cur.execute(f"SELECT COALESCE(SUM(cost_usd), 0) AS s FROM ai_usage WHERE is_test = FALSE "
                f"AND recorded_at >= date_trunc('{unit}', NOW())")
    return float(cur.fetchone()["s"])


def _release(cur, batch_id: int, message: str, *, wait: int = 0, level: str = "warn") -> None:
    """Put a batch's jobs back in the queue. Only valid when nothing was created at OpenAI."""
    cur.execute("SELECT * FROM ai_jobs WHERE batch_id = %s AND state = %s FOR UPDATE", (batch_id, PROCESSING))
    for j in cur.fetchall():
        jobs.transition(cur, j["id"], QUEUED, message, level=level, batch_id=None, submission_state="none",
                        next_attempt_at=datetime.now(timezone.utc) + timedelta(seconds=wait) if wait else None)


def _fail_jobs(cur, batch_id: int, message: str) -> None:
    cur.execute("SELECT * FROM ai_jobs WHERE batch_id = %s AND state = %s FOR UPDATE", (batch_id, PROCESSING))
    for j in cur.fetchall():
        jobs.transition(cur, j["id"], "Failed", message, level="error", locked_by=None, locked_until=None)
        jobs.refresh_plan_status(cur, j["plan_id"])


def _set_batch(cur, batch_id: int, **fields) -> None:
    allowed = {"state", "submission_state", "openai_batch_id", "openai_file_id", "output_file_id", "error_file_id",
               "openai_status", "input_rel_path", "request_count", "completed_count", "failed_count", "checks",
               "next_poll_at", "submitted_at", "completed_at", "last_error"}
    bad = set(fields) - allowed
    if bad:
        raise ValueError(bad)
    sets = ", ".join(f"{k} = %s" for k in fields)
    cur.execute(f"UPDATE ai_batches SET {sets}, updated_at = NOW() WHERE id = %s", [*fields.values(), batch_id])


def submit_cycle(client: OpenAIClient) -> bool:
    """Create at most one batch from queued jobs. Returns True when one was sent."""
    with db.tx() as cur:
        settings = db.load_settings(cur)
        queue_cfg = settings.get("queue") or {}
        budget = settings.get("budget") or {}
        cur.execute("SELECT COUNT(*) AS n FROM ai_batches WHERE kind = 'sunburst' "
                    "AND state IN ('Preparing','Submitting','Submitted')")
        if cur.fetchone()["n"] >= int(queue_cfg.get("concurrency", 2)):
            return False
        cur.execute("SELECT * FROM ai_jobs WHERE kind = 'sunburst' AND state = %s AND batch_id IS NULL "
                    "AND deleted_at IS NULL AND (next_attempt_at IS NULL OR next_attempt_at <= NOW()) "
                    "ORDER BY id LIMIT 200 FOR UPDATE SKIP LOCKED", (QUEUED,))
        rows = cur.fetchall()
        if not rows:
            return False
        model = rows[0]["model"]
        group = [r for r in rows if r["model"] == model][: int(queue_cfg.get("batch_size", 20))]

        cur.execute("SELECT model, supports_batch, available FROM ai_model_capabilities")
        caps = {r["model"]: r for r in cur.fetchall()}
        ready = []
        for j in group:
            why = _precheck(j, caps, queue_cfg, budget)
            if why:
                jobs.transition(cur, j["id"], "Manual Review Required", f"Not sent: {why}", level="error",
                                review_reason=why[:200])
                jobs.refresh_plan_status(cur, j["plan_id"])
            else:
                ready.append(j)
        if not ready:
            return False

        if budget.get("enforce"):
            est = sum(float(j["estimated_cost_usd"]) for j in ready if j["estimated_cost_usd"] is not None)
            daily, monthly = float(budget.get("daily_usd") or 0), float(budget.get("monthly_usd") or 0)
            msg = None
            if daily > 0 and _spent(cur, "day") + est > daily:
                msg = f"Waiting: this batch would exceed the daily budget of ${daily:.2f}"
            elif monthly > 0 and _spent(cur, "month") + est > monthly:
                msg = f"Waiting: this batch would exceed the monthly budget of ${monthly:.2f}"
            if msg:
                for j in ready:
                    cur.execute("UPDATE ai_jobs SET next_attempt_at = NOW() + interval '15 minutes' WHERE id = %s", (j["id"],))
                    jobs.log(cur, j["id"], msg, level="warn")
                return False

        key = f"sunburst-batch:{uuid.uuid4().hex}"
        cur.execute("INSERT INTO ai_batches (idempotency_key, kind, model, endpoint, request_count, is_test) "
                    "VALUES (%s, 'sunburst', %s, %s, %s, %s) RETURNING id, code",
                    (key, model, ENDPOINT, len(ready), all(j["is_test"] for j in ready)))
        batch = cur.fetchone()
        for j in ready:
            jobs.transition(cur, j["id"], PROCESSING, f"Added to batch {batch['code']}", batch_id=batch["id"],
                            custom_id=j["code"], submission_state="preparing", attempts=int(j["attempts"]) + 1)
            jobs.refresh_plan_status(cur, j["plan_id"])
        lines = [build_line({**j, "custom_id": j["code"]}) for j in ready]

    path = batch_dir() / f"{batch['code']}.jsonl"
    path.write_text("\n".join(json.dumps(l) for l in lines) + "\n", encoding="utf-8")
    with db.tx() as cur:
        _set_batch(cur, batch["id"], state="Submitting", submission_state="submitting", input_rel_path=f"batches/{path.name}")

    try:  # uploading a file is free, so a failure here releases the jobs safely
        file = client.upload_file(str(path))
    except OpenAIError as exc:
        with db.tx() as cur:
            _set_batch(cur, batch["id"], state="Failed", last_error=scrub(str(exc)))
            _release(cur, batch["id"], f"Upload failed, nothing was sent: {exc}", wait=300)
        return False
    with db.tx() as cur:
        _set_batch(cur, batch["id"], openai_file_id=file["id"])

    try:
        created = client.create_once("/batches", {
            "input_file_id": file["id"], "endpoint": ENDPOINT, "completion_window": "24h",
            "metadata": {"submission_key": key},
        })
    except RateLimited as exc:
        with db.tx() as cur:
            _set_batch(cur, batch["id"], state="Failed", last_error=scrub(str(exc)))
            _release(cur, batch["id"], f"Not accepted by OpenAI ({exc}); will try again later", wait=300)
        return False
    except Rejected as exc:
        with db.tx() as cur:
            _set_batch(cur, batch["id"], state="Failed", last_error=scrub(str(exc)))
            _fail_jobs(cur, batch["id"], f"OpenAI rejected the batch: {exc}")
        return False
    except Uncertain as exc:
        with db.tx() as cur:
            _set_batch(cur, batch["id"], submission_state="uncertain", last_error=scrub(str(exc)),
                       next_poll_at=datetime.now(timezone.utc) + timedelta(seconds=60))
            cur.execute("SELECT id FROM ai_jobs WHERE batch_id = %s", (batch["id"],))
            for j in cur.fetchall():
                jobs.log(cur, j["id"], "Unsure whether OpenAI created the batch; checking before doing anything else", level="warn")
        return True

    _mark_submitted(batch["id"], created["id"])
    return True


def _mark_submitted(batch_id: int, openai_batch_id: str) -> None:
    now = datetime.now(timezone.utc)
    with db.tx() as cur:
        _set_batch(cur, batch_id, state="Submitted", submission_state="submitted", openai_batch_id=openai_batch_id,
                   submitted_at=now, next_poll_at=now + timedelta(seconds=30))
        cur.execute("SELECT id FROM ai_jobs WHERE batch_id = %s AND state = %s FOR UPDATE", (batch_id, PROCESSING))
        for j in cur.fetchall():
            jobs.set_fields(cur, j["id"], openai_batch_id=openai_batch_id, submission_state="submitted", submitted_at=now)
            jobs.log(cur, j["id"], f"Submitted to OpenAI as {openai_batch_id}")


# ── recovery ─────────────────────────────────────────────────────────────────

def startup_recovery() -> None:
    """Resolve batches the previous worker process left half-submitted."""
    with db.tx() as cur:
        cur.execute("SELECT * FROM ai_batches WHERE state IN ('Preparing','Submitting') FOR UPDATE")
        for b in cur.fetchall():
            if b["submission_state"] == "uncertain":
                continue
            if b["submission_state"] == "preparing" or not b["openai_file_id"]:
                # The OpenAI batch is only created after the file id is saved, so nothing exists yet.
                _set_batch(cur, b["id"], state="Failed", last_error="Worker restarted before submission")
                _release(cur, b["id"], "Worker restarted before the batch was created at OpenAI; queued again")
            else:
                _set_batch(cur, b["id"], submission_state="uncertain", next_poll_at=datetime.now(timezone.utc))
                cur.execute("SELECT id FROM ai_jobs WHERE batch_id = %s", (b["id"],))
                for j in cur.fetchall():
                    jobs.log(cur, j["id"], "Worker restarted while sending; checking whether OpenAI created the batch", level="warn")


def recover_uncertain(client: OpenAIClient, b: dict) -> None:
    found = None
    try:
        for item in client.get("/batches?limit=100").get("data", []):
            if (item.get("metadata") or {}).get("submission_key") == b["idempotency_key"]:
                found = item
                break
    except OpenAIError as exc:
        log.warning("Could not list batches while recovering %s: %s", b["code"], exc)
    if found:
        log.info("Adopted OpenAI batch %s for %s", found["id"], b["code"])
        _mark_submitted(b["id"], found["id"])
        return
    checks = int(b["checks"]) + 1
    with db.tx() as cur:
        if checks >= UNCERTAIN_MAX_CHECKS:
            _set_batch(cur, b["id"], state="Manual Review", checks=checks)
            cur.execute("SELECT * FROM ai_jobs WHERE batch_id = %s AND state = %s FOR UPDATE", (b["id"], PROCESSING))
            for j in cur.fetchall():
                jobs.transition(
                    cur, j["id"], "Manual Review Required",
                    "OpenAI never confirmed this batch and none could be found. It was not sent again, to avoid paying "
                    f"twice. In the OpenAI dashboard look for batch metadata submission_key={b['idempotency_key']}.",
                    level="error", review_reason="Submission status uncertain", submission_state="uncertain")
                jobs.refresh_plan_status(cur, j["plan_id"])
        else:
            _set_batch(cur, b["id"], checks=checks,
                       next_poll_at=datetime.now(timezone.utc) + timedelta(seconds=60 * 2 ** checks))


# ── reconciliation ───────────────────────────────────────────────────────────

def reconcile_cycle(client: OpenAIClient) -> None:
    with db.tx() as cur:
        settings = db.load_settings(cur)
        cur.execute("SELECT * FROM ai_batches WHERE kind = 'sunburst' AND state = 'Submitted' "
                    "AND (next_poll_at IS NULL OR next_poll_at <= NOW()) ORDER BY id LIMIT 10")
        due = cur.fetchall()
        cur.execute("SELECT * FROM ai_batches WHERE kind = 'sunburst' AND state = 'Submitting' "
                    "AND submission_state = 'uncertain' AND (next_poll_at IS NULL OR next_poll_at <= NOW()) LIMIT 10")
        uncertain = cur.fetchall()
    for b in uncertain:
        recover_uncertain(client, b)
    poll = max(15, int((settings.get("queue") or {}).get("poll_seconds", 60)))
    for b in due:
        try:
            poll_batch(client, b, settings, poll)
        except Exception:
            log.exception("Reconciling %s failed; will retry", b["code"])
            with db.tx() as cur:
                _set_batch(cur, b["id"], next_poll_at=datetime.now(timezone.utc) + timedelta(seconds=poll))


def poll_batch(client: OpenAIClient, b: dict, settings: dict, poll: int) -> None:
    try:
        obj = client.get(f"/batches/{b['openai_batch_id']}")
    except OpenAIError as exc:
        log.warning("Could not read %s: %s", b["code"], exc)
        with db.tx() as cur:
            _set_batch(cur, b["id"], last_error=scrub(str(exc)), next_poll_at=datetime.now(timezone.utc) + timedelta(seconds=poll))
        return
    status = obj.get("status")
    counts = obj.get("request_counts") or {}
    if status in IN_FLIGHT:
        with db.tx() as cur:
            _set_batch(cur, b["id"], openai_status=status, completed_count=counts.get("completed", 0),
                       failed_count=counts.get("failed", 0), next_poll_at=datetime.now(timezone.utc) + timedelta(seconds=poll))
        return
    if status == "failed":
        errors = "; ".join(e.get("message", "") for e in ((obj.get("errors") or {}).get("data") or [])) or "validation failed"
        with db.tx() as cur:
            _set_batch(cur, b["id"], state="Failed", openai_status=status, last_error=scrub(errors),
                       completed_at=datetime.now(timezone.utc))
            _fail_jobs(cur, b["id"], f"OpenAI rejected the batch: {scrub(errors)}")
        return
    if status in ("completed", "expired", "cancelled"):
        finish_batch(client, b, obj, settings)
        return
    log.warning("Batch %s has unrecognised status %s", b["code"], status)
    with db.tx() as cur:
        _set_batch(cur, b["id"], openai_status=status, next_poll_at=datetime.now(timezone.utc) + timedelta(seconds=poll))


def _iter_lines(path: Path):
    with open(path, encoding="utf-8") as fh:
        for raw in fh:
            raw = raw.strip()
            if raw:
                try:
                    yield json.loads(raw)
                except ValueError:
                    log.warning("Skipping an unreadable line in %s", path.name)


def finish_batch(client: OpenAIClient, b: dict, obj: dict, settings: dict) -> None:
    status = obj["status"]
    files = []
    for kind, fid in (("output", obj.get("output_file_id")), ("errors", obj.get("error_file_id"))):
        if fid:
            dest = batch_dir() / f"{b['code']}.{kind}.jsonl"
            client.download(f"/files/{fid}/content", str(dest))  # raises OpenAIError: caller retries next poll
            files.append(dest)
    queue_cfg = settings.get("queue") or {}
    storage = LocalStorage()
    for dest in files:
        for line in _iter_lines(dest):
            try:
                handle_line(storage, b, line, queue_cfg)
            except Exception:
                log.exception("Could not process a result line of %s", b["code"])

    with db.tx() as cur:
        cur.execute("SELECT * FROM ai_jobs WHERE batch_id = %s AND state = %s FOR UPDATE", (b["id"], PROCESSING))
        for j in cur.fetchall():  # requests with no result line at all
            if status in ("expired", "cancelled"):
                _requeue_or_fail(cur, j, "batch_expired", f"Batch {status} before this request ran", queue_cfg)
            else:
                jobs.transition(cur, j["id"], "Manual Review Required",
                                "The batch finished but returned no result for this request", level="error",
                                review_reason="No result returned", locked_by=None, locked_until=None)
            jobs.refresh_plan_status(cur, j["plan_id"])
        cur.execute("SELECT COUNT(*) FILTER (WHERE state = %s) AS ok, COUNT(*) FILTER (WHERE state <> %s) AS bad "
                    "FROM ai_jobs WHERE batch_id = %s", (DONE, DONE, b["id"]))
        c = cur.fetchone()
        _set_batch(cur, b["id"], state="Completed", openai_status=status, completed_at=datetime.now(timezone.utc),
                   output_file_id=obj.get("output_file_id"), error_file_id=obj.get("error_file_id"),
                   completed_count=c["ok"], failed_count=c["bad"])


def _requeue_or_fail(cur, job: dict, code: str | None, message: str, queue_cfg: dict) -> None:
    if int(job["attempts"]) >= int(queue_cfg.get("max_attempts", 5)):
        jobs.transition(cur, job["id"], "Failed", f"{message} (gave up after {job['attempts']} attempts)", level="error",
                        locked_by=None, locked_until=None)
        return
    wait = backoff_seconds(queue_cfg, int(job["attempts"]))
    jobs.transition(cur, job["id"], QUEUED, f"{message}; trying again in {wait}s", level="warn", batch_id=None,
                    submission_state="none", next_attempt_at=datetime.now(timezone.utc) + timedelta(seconds=wait))


def handle_line(storage: LocalStorage, b: dict, line: dict, queue_cfg: dict) -> None:
    code = line.get("custom_id")
    resp = line.get("response") or {}
    body = resp.get("body") or {}
    status = resp.get("status_code")
    err = line.get("error") or body.get("error") or {}

    with db.tx() as cur:
        cur.execute("SELECT j.*, p.code AS plan_code FROM ai_jobs j LEFT JOIN ai_plans p ON p.id = j.plan_id "
                    "WHERE j.batch_id = %s AND j.custom_id = %s AND j.kind = 'sunburst' FOR UPDATE OF j", (b["id"], code))
        job = cur.fetchone()
        if not job or job["state"] != PROCESSING:
            return  # unknown, or already stored: never process a result twice
        data = body.get("data") or []
        b64 = data[0].get("b64_json") if data and isinstance(data[0], dict) else None
        if err or status != 200 or not b64:
            msg = scrub(err.get("message") or f"No image returned (HTTP {status})")
            ecode = err.get("code")
            if classify(ecode, status, err.get("type")):
                _requeue_or_fail(cur, job, ecode, f"Request failed: {msg}", queue_cfg)
            else:
                jobs.transition(cur, job["id"], "Failed", f"Request failed: {msg}" + (f" [{ecode}]" if ecode else ""),
                                level="error", locked_by=None, locked_until=None,
                                openai_request_id=resp.get("request_id"))
            jobs.refresh_plan_status(cur, job["plan_id"])
            return

    # Success: decode and store before touching the database, so a crash leaves only a harmless orphan file.
    try:
        png = base64.b64decode(b64)
        width, height, fmt = imaging.inspect(png)
        thumb = imaging.thumbnail(png)
    except Exception as exc:
        with db.tx() as cur:
            jobs.transition(cur, job["id"], "Manual Review Required", f"The returned image could not be read: {exc}",
                            level="error", review_reason="Unreadable image", openai_request_id=resp.get("request_id"))
            jobs.refresh_plan_status(cur, job["plan_id"])
        return

    with db.tx() as cur:
        cur.execute("SELECT state FROM ai_jobs WHERE id = %s FOR UPDATE", (job["id"],))
        if cur.fetchone()["state"] != PROCESSING:
            return
        cur.execute("SELECT COUNT(*) AS n FROM ai_files WHERE job_id = %s AND role = 'sunburst_collage'", (job["id"],))
        version = cur.fetchone()["n"] + 1
        folder = f"collages/{job['plan_code'] or 'unplanned'}/{job['code']}"
        rel = f"{folder}/sunburst-collage-v{version}.png"
        sha, size = storage.put(rel, png)
        t_rel = f"{folder}/preview-v{version}.webp"
        t_sha, t_size = storage.put(t_rel, thumb)
        cur.execute("INSERT INTO ai_files (role, job_id, version, rel_path, sha256, width, height, bytes, mime, is_test) "
                    "VALUES ('sunburst_collage', %s, %s, %s, %s, %s, %s, %s, 'image/png', %s) RETURNING id",
                    (job["id"], version, rel, sha, width, height, size, job["is_test"]))
        parent = cur.fetchone()["id"]
        cur.execute("INSERT INTO ai_files (role, job_id, version, parent_file_id, rel_path, sha256, bytes, mime, is_test) "
                    "VALUES ('thumbnail', %s, %s, %s, %s, %s, %s, 'image/webp', %s)",
                    (job["id"], version, parent, t_rel, t_sha, t_size, job["is_test"]))

        usage = body.get("usage") or {}
        details = usage.get("input_tokens_details") or {}
        in_total = int(usage.get("input_tokens") or 0)
        image_in = int(details.get("image_tokens") or 0)
        text_in = int(details.get("text_tokens")) if details.get("text_tokens") is not None else max(in_total - image_in, 0)
        started = job["submitted_at"]
        duration = int((datetime.now(timezone.utc) - started).total_seconds() * 1000) if started else None
        cost, priced = jobs.record_image_usage(
            cur, job["id"], "sunburst", job["model"], mode="batch", custom_id=code, text_in=text_in, image_in=image_in,
            image_out=int(usage.get("output_tokens") or 0), duration_ms=duration, is_test=job["is_test"])
        note = f"Collage stored ({width}x{height}), cost ${float(cost):.4f}" + ("" if priced else " (price not set)")
        jobs.transition(cur, job["id"], DONE, note, actual_cost_usd=cost, duration_ms=duration,
                        completed_at=datetime.now(timezone.utc), openai_request_id=resp.get("request_id"),
                        submission_state="done", locked_by=None, locked_until=None)
        cur.execute("UPDATE ai_artworks SET stage = %s, updated_at = NOW() WHERE board_id = %s "
                    "AND stage IN ('Planned','Sunburst Queued','Sunburst Processing')", (DONE, job["board_id"]))
        jobs.refresh_plan_status(cur, job["plan_id"])


def tick() -> None:
    """One pass: reconcile what is in flight, then submit new work."""
    with db.tx() as cur:
        cur.execute("SELECT (SELECT COUNT(*) FROM ai_jobs WHERE kind='sunburst' AND state = %s AND deleted_at IS NULL) AS queued, "
                    "(SELECT COUNT(*) FROM ai_batches WHERE kind='sunburst' AND state IN ('Submitted','Submitting')) AS flying",
                    (QUEUED,))
        work = cur.fetchone()
    if not (work["queued"] or work["flying"]):
        return
    try:
        client = OpenAIClient()
    except OpenAIError as exc:
        log.warning("Sunburst work is waiting: %s", exc)
        return
    reconcile_cycle(client)
    submit_cycle(client)
