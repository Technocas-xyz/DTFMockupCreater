"""HTTP API of the print-ready service.

Internal only: the PHP app authenticates the user and proxies to this service
over the Docker network. It is never published on a host port.
"""
import hmac
import json
import logging
import re
import threading
from contextlib import asynccontextmanager

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import ValidationError

from . import color, config, restoration, upscale
from .jobs import JobStore
from .options import Options

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("print-ready")

@asynccontextmanager
async def _lifespan(_app):
    # Loading the model takes a moment; do it before the first job needs it.
    threading.Thread(target=upscale.status, daemon=True).start()
    yield


app = FastAPI(title="Print Ready", docs_url=None, redoc_url=None, openapi_url=None, lifespan=_lifespan)
store = JobStore()
JOB_ID = re.compile(r"^[0-9a-f]{32}$")
MEDIA = {".png": "image/png", ".tif": "image/tiff", ".json": "application/json"}


@app.middleware("http")
async def _require_token(request: Request, call_next):
    if config.TOKEN and request.url.path != "/health":
        sent = request.headers.get("x-print-ready-token", "")
        if not hmac.compare_digest(sent, config.TOKEN):
            return JSONResponse({"error": "Forbidden"}, status_code=403)
    return await call_next(request)


def _job_or_404(job_id):
    if not JOB_ID.match(job_id):
        raise HTTPException(404, "Job not found")
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    return job


@app.get("/health")
def health():
    return {"ok": True}


@app.get("/capabilities")
def capabilities():
    return {
        "ai_upscale": upscale.status(),
        "swinir": restoration.swinir_status(),
        "printer_profiles": color.list_profiles(),
        "limits": {
            "max_upload_mb": config.MAX_UPLOAD_MB,
            "max_input_mp": config.MAX_INPUT_MP,
            "max_output_mp": config.MAX_OUTPUT_MP,
            "ai_max_input_mp": config.AI_MAX_INPUT_MP,
            "swinir_max_input_mp": config.SWINIR_MAX_INPUT_MP,
        },
        "defaults": Options().model_dump(),
        "default_width_in": config.DEFAULT_WIDTH_IN,
    }


@app.post("/jobs")
async def create_job(file: UploadFile = File(...), options: str = Form("{}")):
    try:
        opts = Options(**json.loads(options or "{}"))
    except (ValidationError, json.JSONDecodeError, TypeError) as exc:
        raise HTTPException(422, f"Invalid options: {exc}")

    filename = (file.filename or "artwork").split("/")[-1].split("\\")[-1][:200]
    job_dir = store.new_dir()
    dest = job_dir / "source.bin"
    limit = config.MAX_UPLOAD_MB * 1024 * 1024
    size = 0
    with open(dest, "wb") as fh:
        while chunk := await file.read(1 << 20):
            size += len(chunk)
            if size > limit:
                fh.close()
                store.delete(job_dir.name)
                raise HTTPException(413, f"File is larger than {config.MAX_UPLOAD_MB} MB")
            fh.write(chunk)
    if size == 0:
        store.delete(job_dir.name)
        raise HTTPException(400, "The uploaded file is empty")

    try:
        job = store.create(dest, filename, opts)
    except OverflowError as exc:
        store.delete(job_dir.name)
        raise HTTPException(429, str(exc))
    log.info("job %s queued: %s (%.1f MB)", job["id"], filename, size / 1e6)
    return {"id": job["id"], "status": job["status"]}


@app.get("/jobs/{job_id}")
def get_job(job_id: str):
    return _job_or_404(job_id)


@app.get("/jobs/{job_id}/files/{name}")
def get_file(job_id: str, name: str):
    _job_or_404(job_id)
    path = store.file_path(job_id, name)
    if not path:
        raise HTTPException(404, "File not found")
    return FileResponse(path, media_type=MEDIA.get(path.suffix.lower(), "application/octet-stream"),
                        filename=name)


@app.delete("/jobs/{job_id}")
def delete_job(job_id: str):
    _job_or_404(job_id)
    if not store.delete(job_id):
        raise HTTPException(409, "The job is still running")
    return {"deleted": True}
