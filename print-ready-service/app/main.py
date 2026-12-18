"""HTTP API of the print-ready service.

Internal only: the PHP app authenticates the user and proxies to this service
over the Docker network. It is never published on a host port.
"""
import hmac
import json
import uuid
import logging
import re
import threading
from contextlib import asynccontextmanager

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import ValidationError

from . import color, config, restoration, upscale, zipstream
from .batch import BatchStore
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
batches = BatchStore(store)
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


# ── Batches (Vault → Print Ready + QA, chunk by chunk) ──────────────────────
# The Vault page's own filters (api/nc-vault.php where_for).
FILTER_KEYS = ("category", "status", "search", "format", "entity_key", "folder", "root", "order_type")


def _batch_or_404(batch_id):
    if not JOB_ID.match(batch_id):
        raise HTTPException(404, "Batch not found")
    b = batches.get(batch_id)
    if not b:
        raise HTTPException(404, "Batch not found")
    return b


def _batch_print_options(body):
    """A batch's print type: DTF (default) or DTG with its file-size limit."""
    picked = {k: body[k] for k in ("output_type", "max_file_mb") if body.get(k) not in (None, "")}
    try:
        return Options(**picked)
    except ValidationError as exc:
        raise HTTPException(422, f"Invalid print type: {exc.errors()[0].get('msg')}")


@app.get("/batches")
def list_batches():
    return {"batches": batches.list(), "running": batches.running}


@app.post("/batches")
async def create_batch(request: Request):
    body = await request.json()
    try:
        chunk = int(body.get("chunk_size") or 25)
    except (TypeError, ValueError):
        raise HTTPException(422, "chunk_size must be a number")
    if not 1 <= chunk <= 200:
        raise HTTPException(422, "chunk_size must be between 1 and 200")
    filters = {k: str(body[k])[:200] for k in FILTER_KEYS if body.get(k)}
    b = batches.create(body.get("name"), filters, chunk, _batch_print_options(body))
    return {"id": b["id"], "status": b["status"]}


@app.post("/batches/upload")
async def create_upload_batch(request: Request):
    body = await request.json()
    try:
        chunk = int(body.get("chunk_size") or 25)
    except (TypeError, ValueError):
        raise HTTPException(422, "chunk_size must be a number")
    if not 1 <= chunk <= 200:
        raise HTTPException(422, "chunk_size must be between 1 and 200")
    b = batches.create_upload(body.get("name"), chunk, _batch_print_options(body))
    return {"id": b["id"], "status": b["status"]}


@app.post("/batches/{batch_id}/files")
async def add_batch_file(batch_id: str, file: UploadFile = File(...)):
    _batch_or_404(batch_id)
    filename = (file.filename or "artwork").split("/")[-1].split("\\")[-1][:200]
    tmp = batches._dir(batch_id) / "sources" / f".upload-{uuid.uuid4().hex}"
    limit = config.MAX_UPLOAD_MB * 1024 * 1024
    size = 0
    with open(tmp, "wb") as fh:
        while chunk := await file.read(1 << 20):
            size += len(chunk)
            if size > limit:
                fh.close()
                tmp.unlink(missing_ok=True)
                raise HTTPException(413, f"{filename} is larger than {config.MAX_UPLOAD_MB} MB")
            fh.write(chunk)
    if size == 0:
        tmp.unlink(missing_ok=True)
        raise HTTPException(400, f"{filename} is empty")
    try:
        item = batches.add_file(batch_id, filename, tmp)
    except ValueError as exc:
        tmp.unlink(missing_ok=True)
        raise HTTPException(409, str(exc))
    return {"idx": item["idx"], "status": item["status"]}


@app.post("/batches/{batch_id}/finish")
def finish_upload_batch(batch_id: str):
    _batch_or_404(batch_id)
    b = batches.finish_upload(batch_id)
    return {"id": b["id"], "status": b["status"], "total": b["total"]}


@app.get("/batches/{batch_id}")
def get_batch(batch_id: str):
    return _batch_or_404(batch_id)


@app.post("/batches/{batch_id}/run")
async def run_batch(batch_id: str, request: Request):
    _batch_or_404(batch_id)
    body = await request.json()
    key = request.headers.get("x-qa-key", "")
    url = request.headers.get("x-qa-url", "")
    if not key or not url.startswith("https://"):
        raise HTTPException(422, "The QA API URL and key must be supplied")
    chunk = body.get("chunk")
    try:
        chunk = None if chunk is None else int(chunk)
        return batches.run(batch_id, chunk, bool(body.get("retry_failed")), url, key)
    except (TypeError, ValueError) as exc:
        raise HTTPException(409, str(exc))


@app.post("/batches/{batch_id}/pause")
def pause_batch(batch_id: str):
    _batch_or_404(batch_id)
    return {"pausing": batches.pause(batch_id)}


@app.delete("/batches/{batch_id}")
def delete_batch(batch_id: str):
    _batch_or_404(batch_id)
    if not batches.delete(batch_id):
        raise HTTPException(409, "Pause the batch before deleting it")
    return {"deleted": True}


@app.get("/batches/{batch_id}/items/{idx}")
def get_batch_item(batch_id: str, idx: int):
    _batch_or_404(batch_id)
    item = batches.item(batch_id, idx)
    if not item:
        raise HTTPException(404, "Item not found")
    return item


@app.get("/batches/{batch_id}/items/{idx}/{kind}.png")
def get_batch_preview(batch_id: str, idx: int, kind: str):
    _batch_or_404(batch_id)
    if kind not in ("before", "after"):
        raise HTTPException(404, "Preview not found")
    path = batches.preview_path(batch_id, idx, kind)
    if not path:
        raise HTTPException(404, "Preview not found")
    return FileResponse(path, media_type="image/png")


@app.get("/batches/{batch_id}/items/{idx}/print/{kind}")
def get_batch_print(batch_id: str, idx: int, kind: str):
    _batch_or_404(batch_id)
    if kind not in ("print", "underbase"):
        raise HTTPException(404, "File not found")
    found = batches.print_path(batch_id, idx, kind)
    if not found:
        raise HTTPException(404, "This image's print file was not kept. Run it again to make one.")
    path, name = found
    return FileResponse(path, media_type="image/png", filename=name)


@app.get("/batches/{batch_id}/download.zip")
def download_batch(batch_id: str):
    b = _batch_or_404(batch_id)
    from fastapi.responses import StreamingResponse
    entries = batches.zip_entries(batch_id)
    if not entries:
        raise HTTPException(404, "No print files are kept for this batch yet.")
    safe = re.sub(r"[^A-Za-z0-9._-]+", "-", b["name"]).strip("-") or "batch"
    return StreamingResponse(zipstream.stream(entries), media_type="application/zip", headers={
        "Content-Disposition": f'attachment; filename="{safe}-print-files.zip"',
        "Content-Length": str(zipstream.total_size(entries)),
    })


@app.get("/batches/{batch_id}/export.csv")
def export_batch(batch_id: str):
    b = _batch_or_404(batch_id)
    from fastapi.responses import Response
    safe = re.sub(r"[^A-Za-z0-9._-]+", "-", b["name"]).strip("-") or "batch"
    return Response(batches.export_csv(batch_id), media_type="text/csv",
                    headers={"Content-Disposition": f'attachment; filename="{safe}-qa-report.csv"'})
