"""Sunburst collage generation: /v1/images/generations through the Batch API.

Submission, recovery and result handling live in batching.py; this module says
how a Sunburst request is built and where its collage is stored.
"""
from __future__ import annotations

from . import batching
from .batching import valid_size  # noqa: F401  (kept for callers and tests)
from .openai_client import OpenAIClient

ENDPOINT = "/v1/images/generations"
QUEUED, PROCESSING, DONE = "Sunburst Queued", "Sunburst Processing", "Sunburst Completed"


def build_body(job: dict, storage=None) -> dict:
    return {
        "model": job["model"], "prompt": (job["request_payload"] or {})["prompt"],
        "size": job["size"], "quality": job["quality"], "n": 1,
        "output_format": "png", "background": "opaque",
    }


def store_result(cur, storage, job, png, width, height, thumb) -> str:
    batching.store_collage(cur, storage, job, png, width, height, thumb, role="sunburst_collage", stem="sunburst-collage")
    cur.execute("UPDATE ai_artworks SET stage = %s, updated_at = NOW() WHERE board_id = %s "
                "AND stage IN ('Planned','Sunburst Queued','Sunburst Processing')", (DONE, job["board_id"]))
    return f"Collage stored ({width}x{height})"


STAGE = batching.Stage(name="sunburst", kinds=("sunburst",), endpoint=ENDPOINT, queued=QUEUED, processing=PROCESSING,
                       done=DONE, build_body=build_body, store_result=store_result)


def startup_recovery() -> None:
    batching.startup_recovery(STAGE)


def finish_batch(client, b, obj, settings) -> None:
    batching.finish_batch(STAGE, client, b, obj, settings)


def tick() -> None:
    # OpenAIClient is looked up here at call time so tests can replace it.
    batching.tick(STAGE, lambda: OpenAIClient())
