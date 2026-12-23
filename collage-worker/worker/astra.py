"""Astra: web-researched niche plans.

One Responses API request per job, run in background mode so a long research run
survives a worker restart: the response id is saved the moment it exists, and
recovery only polls. If a crash happens between sending the request and saving
that id, the job goes to Manual Review rather than being sent (and paid) again.
"""
from __future__ import annotations

import json
import logging
import time
from datetime import date, datetime, timedelta, timezone

from psycopg.types.json import Jsonb

from . import config, db, jobs
from .openai_client import OpenAIClient, OpenAIError, RateLimited, Rejected, Uncertain, scrub
from .planning import ASTRA_SCHEMA, allowed_densities, build_astra_input, validate_plans

log = logging.getLogger("astra")

RUNNING_STATES = ("queued", "in_progress")


def _fail(job_id: int, message: str, *, state: str = "Failed", **fields) -> None:
    log.error("Astra job %s -> %s: %s", job_id, state, scrub(message))
    with db.tx() as cur:
        jobs.transition(cur, job_id, state, scrub(message), level="error",
                        locked_by=None, locked_until=None, **fields)


def _backoff(cfg: dict, attempts: int, retry_after: float | None) -> int:
    base = int(cfg.get("backoff_base_seconds", 60))
    cap = int(cfg.get("backoff_max_seconds", 3600))
    return int(max(min(base * (2 ** attempts), cap), retry_after or 0))


def extract(response: dict) -> tuple[str, set[str], int]:
    """(output text, canonical source urls the search tool returned, web search call count)."""
    from .planning import canon_url

    texts, urls, calls = [], set(), 0
    for item in response.get("output") or []:
        kind = item.get("type")
        if kind == "web_search_call":
            calls += 1
            for s in (item.get("action") or {}).get("sources") or []:
                if canon_url(s.get("url")):
                    urls.add(canon_url(s["url"]))
        elif kind == "message":
            for part in item.get("content") or []:
                if part.get("type") == "output_text":
                    texts.append(part.get("text", ""))
                    for a in part.get("annotations") or []:
                        if a.get("type") == "url_citation" and canon_url(a.get("url")):
                            urls.add(canon_url(a["url"]))
    return "".join(texts), urls, calls


def _usage(response: dict) -> tuple[int, int, int]:
    u = response.get("usage") or {}
    cached = int((u.get("input_tokens_details") or {}).get("cached_tokens") or 0)
    return int(u.get("input_tokens") or 0), cached, int(u.get("output_tokens") or 0)


def process(job: dict, client: OpenAIClient | None = None) -> None:
    job_id = job["id"]
    payload = job.get("request_payload") or {}
    started = time.monotonic()

    with db.tx() as cur:
        settings = db.load_settings(cur)
        cur.execute("SELECT DISTINCT niche FROM ai_plans WHERE deleted_at IS NULL "
                    "AND created_at > NOW() - make_interval(days => %s) LIMIT 80",
                    (int((settings.get("astra") or {}).get("dedupe_days", 90)),))
        avoid = [r["niche"] for r in cur.fetchall()]

    cfg = settings.get("astra") or {}
    queue_cfg = settings.get("queue") or {}
    model = ((settings.get("models") or {}).get("astra") or "").strip()
    if not model:
        return _fail(job_id, "The Astra model id is not set in Settings")
    try:
        client = client or OpenAIClient()
    except OpenAIError as exc:
        return _fail(job_id, str(exc))

    response_id = job.get("openai_request_id")

    # ── submit (at most once) ────────────────────────────────────────────────
    if not response_id:
        if job.get("submission_state") != "none":
            return _fail(
                job_id,
                "The worker stopped while sending this request and it is unknown whether OpenAI accepted it. "
                "It was not sent again, to avoid paying twice. Check the OpenAI dashboard for a response with "
                f"metadata job_key={job['idempotency_key']}, then re-run if none exists.",
                state="Manual Review Required", submission_state="uncertain",
                review_reason="Submission status uncertain")

        allowed = allowed_densities(settings)
        plan_count = max(1, min(int(payload.get("plan_count") or 3), int(cfg.get("max_plans_per_run", 10))))
        body = {
            "model": model,
            "input": build_astra_input(
                today=date.today().isoformat(), focus=str(payload.get("focus") or "")[:500],
                plan_count=plan_count, allowed=allowed, avoid_niches=avoid,
                categories=[str(c)[:60] for c in (payload.get("categories") or [])][:10]),
            "tools": [{"type": "web_search"}],
            "include": ["web_search_call.action.sources"],
            "reasoning": {"effort": cfg.get("reasoning_effort", "high")},
            "text": {"format": {"type": "json_schema", "name": "astra_plans", "strict": True, "schema": ASTRA_SCHEMA}},
            "background": True,
            "store": True,
            "max_output_tokens": int(cfg.get("max_output_tokens", 40000)),
            "metadata": {"job_key": job["idempotency_key"][:64]},
        }
        with db.tx() as cur:
            jobs.set_fields(cur, job_id, submission_state="submitting", model=model)
        try:
            created = client.create_once("/responses", body)
        except RateLimited as exc:
            attempts = int(job.get("attempts") or 0) + 1
            if attempts >= int(queue_cfg.get("max_attempts", 5)):
                return _fail(job_id, f"Gave up after {attempts} rate-limited attempts: {exc}",
                             submission_state="none", attempts=attempts)
            wait = _backoff(queue_cfg, attempts - 1, exc.retry_after)
            with db.tx() as cur:
                jobs.transition(cur, job_id, "Astra Queued", f"Not accepted ({exc}); retrying in {wait}s",
                                level="warn", submission_state="none", attempts=attempts,
                                next_attempt_at=datetime.now(timezone.utc) + timedelta(seconds=wait),
                                locked_by=None, locked_until=None)
            return
        except Rejected as exc:
            return _fail(job_id, f"OpenAI rejected the request: {exc}", submission_state="none")
        except Uncertain as exc:
            return _fail(job_id, f"Submission status is uncertain, not retried: {exc}",
                         state="Manual Review Required", submission_state="uncertain",
                         review_reason="Submission status uncertain")

        response_id = created["id"]
        with db.tx() as cur:
            jobs.set_fields(cur, job_id, openai_request_id=response_id, submission_state="submitted",
                            submitted_at=datetime.now(timezone.utc))
            jobs.log(cur, job_id, f"Submitted to OpenAI as {response_id}")
        response = created
    else:
        response = {}

    # ── wait for the result ──────────────────────────────────────────────────
    poll = max(5, int(cfg.get("poll_seconds", 15)))
    deadline = (job.get("submitted_at") or datetime.now(timezone.utc)) + timedelta(
        minutes=int(cfg.get("timeout_minutes", 30)))
    while True:
        try:
            response = client.get(f"/responses/{response_id}")
        except OpenAIError as exc:
            return _fail(job_id, f"Could not read the response: {exc}",
                         state="Manual Review Required", review_reason="Response unreadable")
        if response.get("status") not in RUNNING_STATES:
            break
        with db.tx() as cur:
            jobs.heartbeat(cur, job_id, config.WORKER_ID, config.LOCK_SECONDS)
        if datetime.now(timezone.utc) > deadline:
            try:
                client.post_simple(f"/responses/{response_id}/cancel")
                response = client.get(f"/responses/{response_id}")
            except OpenAIError:
                pass
            break
        time.sleep(poll)

    duration_ms = int((time.monotonic() - started) * 1000)
    text, source_urls, tool_calls = extract(response)
    tokens_in, cached, tokens_out = _usage(response)
    status = response.get("status")

    def record(cur) -> float:
        if not (tokens_in or tokens_out):
            return 0.0
        return float(jobs.record_text_usage(
            cur, job_id, "astra", model, input_tokens=tokens_in, cached=cached, output_tokens=tokens_out,
            tool_calls=tool_calls, duration_ms=duration_ms, is_test=bool(job.get("is_test"))))

    if status != "completed":
        err_obj = response.get("error") or {}
        err = err_obj.get("message") or (response.get("incomplete_details") or {}).get("reason") \
            or f"status {status}"
        if err_obj.get("code"):
            err = f"{err} (code: {err_obj['code']})"
        log.warning("Astra job %s ended with status %s: %s", job_id, status, scrub(err))
        with db.tx() as cur:
            cost = record(cur)
            jobs.transition(cur, job_id, "Failed", scrub(f"Astra did not finish: {err}"), level="error",
                            actual_cost_usd=cost, duration_ms=duration_ms, locked_by=None, locked_until=None)
        return

    try:
        data = json.loads(text)
        raw_plans = data["plans"]
    except (ValueError, KeyError, TypeError):
        with db.tx() as cur:
            cost = record(cur)
            jobs.transition(cur, job_id, "Manual Review Required", "Astra returned output that is not valid plan JSON",
                            level="error", actual_cost_usd=cost, duration_ms=duration_ms, locked_by=None,
                            locked_until=None, review_reason="Unparseable output",
                            detail={"output_preview": scrub(text[:1500])})
        return

    with db.tx() as cur:
        days = int(cfg.get("dedupe_days", 90))
        cur.execute("SELECT concept_fingerprint FROM ai_plans WHERE deleted_at IS NULL AND concept_fingerprint IS NOT NULL "
                    "AND created_at > NOW() - make_interval(days => %s)", (days,))
        fps = {r["concept_fingerprint"] for r in cur.fetchall()}
        cur.execute("SELECT brief->>'key' AS k FROM ai_artworks WHERE brief ? 'key' AND deleted_at IS NULL "
                    "AND created_at > NOW() - make_interval(days => %s)", (days,))
        keys = {r["k"] for r in cur.fetchall()}

        accepted, rejected = validate_plans(
            raw_plans, settings=settings, source_urls=source_urls, existing_plan_fps=fps,
            existing_design_keys=keys, max_plans=int(payload.get("plan_count") or 3))

        week_of = payload.get("week_of") or None
        created_codes = [insert_plan(cur, job, p, settings, week_of, tool_calls) for p in accepted]
        cost = record(cur)
        summary = {"accepted": created_codes, "rejected": rejected, "sources_seen": len(source_urls),
                   "web_search_calls": tool_calls}
        jobs.transition(
            cur, job_id, "Astra Completed",
            f"{len(created_codes)} plan(s) created, {len(rejected)} rejected by validation",
            level="info" if created_codes else "warn", detail=summary,
            actual_cost_usd=cost, duration_ms=duration_ms, completed_at=datetime.now(timezone.utc),
            locked_by=None, locked_until=None, submission_state="done")


def insert_plan(cur, job: dict, p: dict, settings: dict, week_of, tool_calls: int) -> str:
    cur.execute(
        """INSERT INTO ai_plans (category, niche, sub_niche, nano_niche, trend_type, collage_type, evidence,
               audience, art_style, artwork_count, density, prompt, model, quality, concept_fingerprint,
               status, week_of, astra_job_id, created_by, meta, is_test)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'Awaiting Approval',%s,%s,%s,%s,%s)
           RETURNING id, code""",
        (p["category"], p["niche"], p["sub_niche"], p["nano_niche"], p["trend_type"], p["collage_type"],
         Jsonb(p["evidence"]), p["audience"], p["art_style"], p["artwork_count"], p["density"], p["style_brief"],
         (settings.get("models") or {}).get("sunburst"), (settings.get("sunburst") or {}).get("quality"),
         p["fingerprint"], week_of, job["id"], job.get("created_by"),
         Jsonb({"density_reason": p["density_reason"], "occasions": p["occasions"],
                "evidence_checked": p["evidence_checked"], "web_search_calls": tool_calls}),
         bool(job.get("is_test"))),
    )
    plan = cur.fetchone()
    for b in p["boards"]:
        cur.execute(
            "INSERT INTO ai_plan_boards (plan_id, board_no, density, grid_cols, grid_rows, size, prompt) "
            "VALUES (%s,%s,%s,%s,%s,%s,%s) RETURNING id",
            (plan["id"], b["board_no"], b["density"], b["cols"], b["rows"], b["size"], b["prompt"]))
        board_id = cur.fetchone()["id"]
        for i, d in enumerate(b["designs"], start=1):
            cur.execute(
                "INSERT INTO ai_artworks (plan_id, board_id, cell_index, name, stage, brief, is_test) "
                "VALUES (%s,%s,%s,%s,'Planned',%s,%s)",
                (plan["id"], board_id, i, d["title"], Jsonb(d), bool(job.get("is_test"))))
    jobs.log(cur, job["id"], f"Plan {plan['code']} created: {p['niche']} / {p['sub_niche']}")
    return plan["code"]
