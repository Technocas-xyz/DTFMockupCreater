"""Worker loop. Later pipeline stages (Sunburst, cropping, Flare) register here."""
from __future__ import annotations

import logging
import os
import signal
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import astra, config, crop_stage, db, flare, jobs, sunburst
from .jobs import LockLost
from .openai_client import scrub

log = logging.getLogger("worker")
stop = threading.Event()
HEARTBEAT = Path(config.DATA_DIR) / "worker.heartbeat"


def _run_astra(job: dict) -> None:
    try:
        astra.process(job)
    except LockLost as exc:
        log.warning("%s", exc)
    except Exception as exc:  # a bug must not leave the job locked and silent
        log.exception("Astra job %s crashed", job["id"])
        try:
            with db.tx() as cur:
                jobs.transition(cur, job["id"], "Manual Review Required",
                                scrub(f"Worker error: {type(exc).__name__}: {exc}"), level="error",
                                locked_by=None, locked_until=None, review_reason="Worker error")
        except Exception:
            log.exception("Could not record the failure for job %s", job["id"])


def _run_sunburst() -> None:
    try:
        sunburst.tick()
    except Exception:  # keep the loop alive; the next tick retries from the database state
        log.exception("Sunburst tick failed")


def _run_flare() -> None:
    try:
        flare.tick()
    except Exception:
        log.exception("Flare tick failed")


def _run_crop() -> None:
    try:
        crop_stage.tick()
    except Exception:
        log.exception("Crop tick failed")


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    Path(config.DATA_DIR).mkdir(parents=True, exist_ok=True)
    log.info("Collage worker %s started", config.WORKER_ID)

    pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="astra")  # Astra runs one at a time
    sunburst_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="sunburst")
    crop_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="crop")  # CPU work, kept to one thread
    # Wait for the base tables, then make sure later columns exist before doing any work.
    while not stop.is_set():
        try:
            if db.ensure_schema():
                break
            log.warning("AI tables not found yet; open the AI Artwork Studio once so they are created")
        except Exception:
            log.exception("Schema check failed; retrying")
        stop.wait(30)
    flare_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="flare")
    astra_future = sunburst_future = crop_future = flare_future = None
    for stage in (sunburst, flare):
        try:
            stage.startup_recovery()
        except Exception:
            log.exception("%s startup recovery failed; the tables may not exist yet. Open the studio once.", stage.__name__)
    while not stop.is_set():
        try:
            HEARTBEAT.write_text(str(int(time.time())))
            if sunburst_future is None or sunburst_future.done():
                sunburst_future = sunburst_pool.submit(_run_sunburst)
            if flare_future is None or flare_future.done():
                flare_future = flare_pool.submit(_run_flare)
            if crop_future is None or crop_future.done():
                crop_future = crop_pool.submit(_run_crop)
            if astra_future is None or astra_future.done():
                with db.tx() as cur:
                    job = jobs.claim(cur, "astra", "Astra Queued", "Astra Processing",
                                     config.WORKER_ID, config.LOCK_SECONDS)
                if job:
                    log.info("Claimed %s (was %s)", job["code"], job["prev_state"])
                    astra_future = pool.submit(_run_astra, job)
        except Exception:
            log.exception("Tick failed")
        stop.wait(config.TICK_SECONDS)

    log.info("Shutting down; waiting for the running job to reach a safe point")
    pool.shutdown(wait=True, cancel_futures=True)
    sunburst_pool.shutdown(wait=True, cancel_futures=True)
    crop_pool.shutdown(wait=True, cancel_futures=True)
    flare_pool.shutdown(wait=True, cancel_futures=True)


def healthcheck() -> int:
    """Exit 0 when the loop has ticked recently."""
    try:
        return 0 if time.time() - int(HEARTBEAT.read_text()) < 60 else 1
    except (OSError, ValueError):
        return 1


if __name__ == "__main__":
    main()
