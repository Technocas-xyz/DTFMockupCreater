"""Batch Print Ready + QA over Vault assets.

A batch is a fixed list of Vault assets (taken when the batch is created) split
into chunks. Chunks are run one at a time, on request: every image in a chunk
is downloaded from the Vault, QA-checked as it is, made print ready with the
standard settings, and QA-checked again. Results are written to JSON so they
can be reviewed on the portal at any time:

    /data/batches/<id>/batch.json         list + per-image summary
    /data/batches/<id>/items/<n>.json     full report for image n
    /data/batches/<id>/items/<n>-before.png / -after.png   small previews
    /data/batches/<id>/items/<n>-print.png    the full-size print file
    /data/batches/<id>/items/<n>-underbase.png  its white underbase, if made

The print files are kept for download (one by one, or the whole batch as a
ZIP streamed on the fly) until the batch is deleted. They are 20–50 MB each,
so none are kept once the disk's free space would drop below
KEEP_MIN_FREE_GB; the image is still reported, with a warning.

Images go through the same one-at-a-time job queue as the Print Ready page, so
a running batch never doubles the memory use, and interactive jobs still get
their turn between batch images.
"""
import csv
import http.client
import io
import json
import logging
import os
import re
import shutil
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import uuid

from PIL import Image

from . import config
from .options import Options

log = logging.getLogger("print-ready.batch")

BATCH_DIR = config.DATA_DIR.parent / "batches"
APP_URL = os.environ.get("APP_INTERNAL_URL", "http://app").rstrip("/")
# The studio's .htaccess turns away "python", "curl", "bot" and similar user
# agents (anti-scraper rule), so the service names itself.
USER_AGENT = "DesignStudio-PrintReady/1.0 (+internal batch)"
IMAGE_EXT = {"png", "jpg", "jpeg", "webp", "tif", "tiff"}
PREVIEW_SIDE = 900
JOB_WAIT_S = 3 * 3600
KEEP_MIN_FREE_GB = float(os.environ.get("KEEP_MIN_FREE_GB", "5"))
NOT_KEPT_WARNING = "Print file not kept: the server disk is almost full"


def _now():
    return time.time()


# ── HTTP helpers (stdlib: no extra dependency) ──────────────────────────────
def _get(url, timeout=120):
    req = urllib.request.Request(url, headers={"Accept": "*/*", "User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def _post_file(url, filename, data, headers, timeout=300):
    boundary = uuid.uuid4().hex
    safe = filename.replace('"', "_")
    body = b"".join([
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{safe}"\r\n'
        f"Content-Type: application/octet-stream\r\n\r\n".encode(),
        data, f"\r\n--{boundary}--\r\n".encode(),
    ])
    h = {"Content-Type": f"multipart/form-data; boundary={boundary}", "Accept": "application/json",
         "User-Agent": USER_AGENT}
    h.update(headers)
    req = urllib.request.Request(url, data=body, method="POST", headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


# ── Vault (api/nc-vault.php: the same list and categories as the Vault page) ─
def _vault(action, params, timeout=60):
    q = {k: v for k, v in (params or {}).items() if v not in (None, "")}
    q["action"] = action
    return _get(f"{APP_URL}/api/nc-vault.php?{urllib.parse.urlencode(q)}", timeout)


def list_assets(filters):
    """Every asset matching the filters, all pages, newest first (the Vault's order)."""
    rows, page = [], 1
    while True:
        payload = json.loads(_vault("view", {**(filters or {}), "page": page, "limit": 100, "sort": "added_desc"}))
        if not payload.get("success", True):
            raise RuntimeError(payload.get("message") or "The Vault refused the request")
        data = payload.get("data", payload)
        batch = data.get("rows") or []
        total = int(data.get("total") or 0)
        rows.extend(batch)
        if not batch or page * 100 >= total or page > 500:
            break
        page += 1
    return rows


def _complete_image(data):
    """True when the bytes hold a whole image (its end marker is present)."""
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return b"IEND" in data[-16:]
    if data[:2] == b"\xff\xd8":
        return data.rstrip(b"\x00")[-2:] == b"\xff\xd9"
    return False


DOWNLOAD_ATTEMPTS = 3
STALL_S = 120          # no data at all for this long → give up this attempt


def fetch_asset(asset_id, progress=None):
    """Download one Vault file, with retries.

    The Vault streams from Nextcloud and announces the size its index holds.
    A stream that stalls or drops is retried; a download that came up short
    but holds a complete image (the index size was out of date) is accepted.
    """
    limit = config.MAX_UPLOAD_MB * 1024 * 1024
    q = urllib.parse.urlencode({"action": "content", "id": asset_id})
    url = f"{APP_URL}/api/nc-vault.php?{q}"
    last_error = None
    for attempt in range(1, DOWNLOAD_ATTEMPTS + 1):
        buf = bytearray()
        expected = None
        t0 = time.time()
        try:
            req = urllib.request.Request(url, headers={"Accept": "*/*", "User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=STALL_S) as r:
                expected = int(r.headers.get("Content-Length") or 0) or None
                while True:
                    try:
                        chunk = r.read(1 << 20)
                    except http.client.IncompleteRead as e:
                        buf += e.partial
                        raise
                    if not chunk:
                        break
                    buf += chunk
                    if len(buf) > limit:
                        raise ValueError(f"File is larger than {config.MAX_UPLOAD_MB} MB")
                    if progress:
                        progress(len(buf), expected, attempt, time.time() - t0)
            if expected and len(buf) < expected and not _complete_image(bytes(buf)):
                raise http.client.IncompleteRead(bytes(buf), expected - len(buf))
            return bytes(buf)
        except ValueError:
            raise
        except urllib.error.HTTPError as e:
            if e.code in (400, 403, 404):
                raise RuntimeError(f"The Vault refused the file (HTTP {e.code}): {e.read()[:200]!r}")
            last_error = e
        except (http.client.IncompleteRead, OSError, http.client.HTTPException) as e:
            # Short body that is nonetheless a whole image: the index size is stale.
            if buf and _complete_image(bytes(buf)):
                log.info("asset %s: accepted %d bytes (index said %s)", asset_id, len(buf), expected)
                return bytes(buf)
            last_error = e
        mb = len(buf) / 1e6
        log.warning("asset %s download attempt %d failed after %.0fs at %.1f MB: %s",
                    asset_id, attempt, time.time() - t0, mb, last_error)
        if attempt < DOWNLOAD_ATTEMPTS:
            time.sleep(5 * attempt)
    raise RuntimeError(f"Download from the Vault failed {DOWNLOAD_ATTEMPTS} times "
                       f"(last: {type(last_error).__name__}: {last_error})")


def qa_call(url, key, filename, data):
    status, body = _post_file(url, filename, data, {"X-API-Key": key})
    try:
        payload = json.loads(body)
    except ValueError:
        payload = None
    if status != 200 or not isinstance(payload, dict) or "score" not in payload:
        detail = payload.get("detail") if isinstance(payload, dict) else body[:200].decode("utf-8", "replace")
        raise RuntimeError(f"QA API HTTP {status}: {detail}")
    return payload


def qa_summary(qa):
    """The per-check status/value kept in the list (full report is in the item file)."""
    if not qa or "error" in qa:
        return qa
    return {
        "score": qa.get("score"),
        "band": qa.get("band"),
        "checks": {c["id"]: {"label": c.get("label"), "status": c.get("status"), "value": c.get("value_str")}
                   for c in qa.get("checks", [])},
    }


def _ext(name):
    return (name or "").rsplit(".", 1)[-1].lower() if "." in (name or "") else ""


def batch_options(b):
    """The Print Ready options a batch runs with: the standard settings, plus
    its print type. Batches made before print types existed are DTF."""
    saved = b.get("options") or {}
    return Options(**{k: saved[k] for k in ("output_type", "max_file_mb") if k in saved})


def print_name(item):
    """Download name of an image's print file: its original name, as a PNG."""
    stem = (item.get("file_name") or "").rsplit("/", 1)[-1]
    stem = stem.rsplit(".", 1)[0] if "." in stem else stem
    stem = re.sub(r"[^\w.\- ()]+", "_", stem).strip(" ._") or item.get("artwork_code") or f"image-{item['idx'] + 1}"
    return f"{stem}.png"


def _preview(src, dst):
    with Image.open(src) as im:
        im.thumbnail((PREVIEW_SIDE, PREVIEW_SIDE), Image.Resampling.LANCZOS)
        im.save(dst, "PNG", optimize=True)


# ── Store ───────────────────────────────────────────────────────────────────
class BatchStore:
    def __init__(self, job_store):
        self.jobs = job_store
        self.lock = threading.RLock()
        self.batches = {}
        self.running = None              # id of the batch being processed
        self.stop = set()                # batches asked to pause
        BATCH_DIR.mkdir(parents=True, exist_ok=True)
        self._recover()

    def _dir(self, bid):
        return BATCH_DIR / bid

    def _save(self, batch):
        with self.lock:
            data = json.dumps(batch)
        path = self._dir(batch["id"]) / "batch.json"
        tmp = path.with_suffix(".tmp")
        tmp.write_text(data, encoding="utf-8")
        tmp.replace(path)

    def _recover(self):
        for d in BATCH_DIR.iterdir():
            f = d / "batch.json"
            if not f.is_file():
                continue
            try:
                b = json.loads(f.read_text(encoding="utf-8"))
            except Exception:
                continue
            changed = False
            if b.get("status") in ("running", "listing", "uploading"):
                b["status"] = "paused" if b.get("items") else "failed"
                b["note"] = "The service restarted; press Run to continue."
                changed = True
            for it in b.get("items", []):
                if it.get("status") == "running":
                    it["status"] = "pending"
                    it.pop("stage", None)
                    changed = True
            self.batches[b["id"]] = b
            if changed:
                self._save(b)

    # ── API ──
    def list(self):
        with self.lock:
            out = []
            for b in sorted(self.batches.values(), key=lambda x: x["created"], reverse=True):
                out.append({k: b.get(k) for k in ("id", "name", "created", "status", "total", "chunk_size", "filters", "note", "error")}
                           | {"output_type": (b.get("options") or {}).get("output_type", "dtf")}
                           | {"counts": self._counts(b)})
            return out

    def get(self, bid):
        with self.lock:
            b = self.batches.get(bid)
            if not b:
                return None
            out = json.loads(json.dumps(b))
        out["counts"] = self._counts(out)
        out["chunks"] = self._chunks(out)
        kept = [it["print_file"] for it in out["items"] if it.get("print_file")]
        out["print_files"] = {"count": len(kept),
                              "bytes": sum(k["bytes"] + k.get("underbase_bytes", 0) for k in kept)}
        return out

    def item(self, bid, idx):
        p = self._dir(bid) / "items" / f"{idx}.json"
        if p.is_file():
            return json.loads(p.read_text(encoding="utf-8"))
        b = self.get(bid)
        if b and 0 <= idx < len(b["items"]):
            return {"item": b["items"][idx]}
        return None

    def preview_path(self, bid, idx, kind):
        p = self._dir(bid) / "items" / f"{idx}-{kind}.png"
        return p if p.is_file() else None

    def create(self, name, filters, chunk_size, options=None):
        bid = uuid.uuid4().hex
        self._dir(bid).mkdir(parents=True)
        (self._dir(bid) / "items").mkdir()
        batch = {
            "id": bid, "name": (name or "").strip()[:120] or time.strftime("Batch %Y-%m-%d %H:%M"),
            "created": _now(), "status": "listing", "filters": filters or {},
            "chunk_size": int(chunk_size), "total": 0, "items": [], "note": None, "error": None,
            "options": (options or Options()).model_dump(),
        }
        with self.lock:
            self.batches[bid] = batch
        self._save(batch)
        threading.Thread(target=self._list, args=(batch,), daemon=True).start()
        return batch

    def _list(self, batch):
        try:
            rows = list_assets(batch["filters"])
            items = []
            for i, r in enumerate(rows):
                items.append({
                    "idx": i, "asset_id": r.get("id"), "file_name": r.get("file_name"),
                    "artwork_code": r.get("artwork_code"),
                    "customer": r.get("entity_name") or r.get("customer_name"),
                    "lifecycle": r.get("lifecycle_code"),
                    "vault_status": r.get("status"),
                    "status": "pending" if _ext(r.get("file_name")) in IMAGE_EXT else "skipped",
                    "error": None if _ext(r.get("file_name")) in IMAGE_EXT else "Not a raster image (PNG, JPEG, WebP or TIFF only)",
                })
            with self.lock:
                batch["items"] = items
                batch["total"] = len(items)
                batch["status"] = "ready" if items else "failed"
                if not items:
                    batch["error"] = "No assets matched the filter."
        except Exception as exc:
            log.error("batch %s listing failed: %s", batch["id"], exc)
            with self.lock:
                batch["status"] = "failed"
                batch["error"] = f"Could not read the Vault: {exc}"
        self._save(batch)

    # ── batches from uploaded files (no Vault download) ──
    def create_upload(self, name, chunk_size, options=None):
        bid = uuid.uuid4().hex
        for sub in ("items", "sources"):
            (self._dir(bid) / sub).mkdir(parents=True, exist_ok=True)
        batch = {
            "id": bid, "name": (name or "").strip()[:120] or time.strftime("Upload %Y-%m-%d %H:%M"),
            "created": _now(), "status": "uploading", "filters": {"source": "upload"},
            "chunk_size": int(chunk_size), "total": 0, "items": [], "note": None, "error": None,
            "options": (options or Options()).model_dump(),
        }
        with self.lock:
            self.batches[bid] = batch
        self._save(batch)
        return batch

    def add_file(self, bid, filename, tmp_path):
        with self.lock:
            b = self.batches.get(bid)
            if not b:
                raise KeyError(bid)
            if b["status"] != "uploading":
                raise ValueError("This batch is no longer accepting files.")
            idx = len(b["items"])
            ext = _ext(filename)
            ok = ext in IMAGE_EXT
            dest = self._dir(bid) / "sources" / f"{idx}.{ext or 'bin'}"
            shutil.move(str(tmp_path), dest)
            m = re.search(r"(AW-[A-Z0-9]+-\d{3,5})(?:-([A-Z]{2,5}))?", filename or "", re.I)
            item = {
                "idx": idx, "asset_id": None, "file_name": filename,
                "artwork_code": m.group(1).upper() if m else None, "customer": None,
                "lifecycle": (m.group(2) or "").upper() if m and m.group(2) else None,
                "source_file": dest.name, "source_bytes": dest.stat().st_size,
                "status": "pending" if ok else "skipped",
                "error": None if ok else "Not a raster image (PNG, JPEG, WebP or TIFF only)",
            }
            if not ok:
                dest.unlink(missing_ok=True)
                item.pop("source_file")
            b["items"].append(item)
            b["total"] = len(b["items"])
        self._save(b)
        return item

    def finish_upload(self, bid):
        with self.lock:
            b = self.batches.get(bid)
            if not b:
                raise KeyError(bid)
            if b["status"] == "uploading":
                b["status"] = "ready" if b["items"] else "failed"
                if not b["items"]:
                    b["error"] = "No files were uploaded."
        self._save(b)
        return b

    def delete(self, bid):
        with self.lock:
            if self.running == bid:
                return False
            self.batches.pop(bid, None)
        shutil.rmtree(self._dir(bid), ignore_errors=True)
        return True

    def pause(self, bid):
        with self.lock:
            if self.running != bid:
                return False
            self.stop.add(bid)
            return True

    def run(self, bid, chunk, retry_failed, qa_url, qa_key):
        with self.lock:
            b = self.batches.get(bid)
            if not b:
                raise KeyError(bid)
            if b["status"] == "listing":
                raise ValueError("The asset list is still being read; try again in a moment.")
            if b["status"] == "uploading":
                raise ValueError("Files are still being uploaded to this batch.")
            if self.running:
                raise ValueError("Another batch is running. Pause it or wait for it to finish.")
            todo_states = {"pending", "failed"} if retry_failed else {"pending"}
            size = b["chunk_size"]
            if chunk is None:
                candidates = [it for it in b["items"] if it["status"] in todo_states]
                if not candidates:
                    raise ValueError("Nothing left to run in this batch.")
                chunk = candidates[0]["idx"] // size
            idxs = [it["idx"] for it in b["items"][chunk * size:(chunk + 1) * size] if it["status"] in todo_states]
            if not idxs:
                raise ValueError(f"Batch {chunk + 1} has nothing to run.")
            self.running = bid
            self.stop.discard(bid)
            b["status"] = "running"
            b["current_chunk"] = chunk
            b["note"] = None
        self._save(b)
        threading.Thread(target=self._run, args=(b, idxs, qa_url, qa_key), daemon=True,
                         name=f"batch-{bid[:6]}").start()
        return {"chunk": chunk, "items": len(idxs)}

    # ── worker ──
    def _run(self, b, idxs, qa_url, qa_key):
        try:
            for idx in idxs:
                if b["id"] in self.stop:
                    break
                self._process(b, b["items"][idx], qa_url, qa_key)
                self._save(b)
        except Exception as exc:  # pragma: no cover
            log.error("batch %s crashed: %s\n%s", b["id"], exc, traceback.format_exc())
            b["note"] = f"Stopped by an error: {exc}"
        finally:
            with self.lock:
                paused = b["id"] in self.stop
                self.stop.discard(b["id"])
                self.running = None
                left = any(it["status"] == "pending" for it in b["items"])
                b["status"] = "paused" if paused else ("ready" if left else "done")
                b.pop("current_chunk", None)
            self._save(b)

    def _process(self, b, item, qa_url, qa_key):
        idx = item["idx"]
        item_dir = self._dir(b["id"]) / "items"
        with self.lock:
            item.update(status="running", started=_now(), error=None, stage="Downloading from the Vault")
        self._save(b)
        report = {"item": item}
        job_id = None
        t0 = time.time()

        def stage(text):
            item["stage"] = text
            self._save(b)

        shown = {"t": 0.0}

        def dl_progress(got, expected, attempt, secs):
            if time.time() - shown["t"] < 3:
                return
            shown["t"] = time.time()
            of = f" / {expected / 1e6:.1f}" if expected else ""
            again = f" (attempt {attempt})" if attempt > 1 else ""
            speed = f", {got / 1e6 / max(secs, 0.1):.1f} MB/s" if secs > 2 else ""
            item["job_progress"] = (got / expected) if expected else 0
            stage(f"Downloading {got / 1e6:.1f}{of} MB{speed}{again}")

        source_file = self._dir(b["id"]) / "sources" / item["source_file"] if item.get("source_file") else None
        try:
            if source_file:
                if not source_file.is_file():
                    raise RuntimeError("The uploaded file is no longer on the server; upload it again.")
                data = source_file.read_bytes()
            else:
                data = fetch_asset(item["asset_id"], progress=dl_progress)
            item["source_bytes"] = len(data)
            item.pop("job_progress", None)

            # QA as it is now
            stage("QA of the original")
            try:
                report["qa_before"] = qa_call(qa_url, qa_key, item["file_name"] or "artwork.png", data)
            except Exception as exc:
                report["qa_before"] = {"error": str(exc)}
            item["qa_before"] = qa_summary(report["qa_before"])

            # Print Ready with the standard settings (10.75" wide, 300 PPI)
            job_dir = self.jobs.new_dir()
            src = job_dir / "source.bin"
            src.write_bytes(data)
            del data
            job = self.jobs.create(src, item["file_name"] or "artwork.png", batch_options(b))
            job_id = job["id"]
            deadline = time.time() + JOB_WAIT_S
            shown, last_save = None, 0.0
            while True:
                job = self.jobs.get(job_id)
                if job["status"] in ("done", "failed"):
                    break
                if time.time() > deadline:
                    raise RuntimeError("Print Ready did not finish in time")
                # Live progress for the page: which Print Ready step, how far.
                if job["status"] == "queued":
                    text = "Print Ready: waiting for the page's own job to finish"
                else:
                    cur = job.get("current_step")
                    s = job["steps"].get(cur or "", {})
                    pct = s.get("progress") or 0
                    text = f"Print Ready: {s.get('label', 'starting')}" + (f" {round(pct * 100)}%" if 0 < pct < 1 else "")
                item["job_progress"] = job.get("progress", 0)
                if text != shown or time.time() - last_save > 5:
                    shown, last_save = text, time.time()
                    stage(text)
                time.sleep(1)

            report["print_ready"] = {sid: {"status": s.get("status"), "seconds": s.get("seconds"),
                                           "report": s.get("report")} for sid, s in job["steps"].items()}
            for kind in ("before", "after"):
                f = job["files"].get(f"preview_{kind}")
                if f and (job_dir / f).is_file():
                    _preview(job_dir / f, item_dir / f"{idx}-{kind}.png")
            if job["status"] != "done":
                raise RuntimeError(job.get("error") or "Print Ready failed")

            out = job["result"]["output"]
            up = job["steps"]["upscale"].get("report") or {}
            sz = job["steps"]["sizing"].get("report") or {}
            item.update(
                source_px=sz.get("source_px"), output_px=[out["width_px"], out["height_px"]],
                output_in=[out["width_in"], out["height_in"]], ppi=out["ppi"],
                trimmed=bool(sz.get("trim")), upscale=up.get("engine"),
                dtf_status=job["result"]["dtf_status"], warnings=job["result"].get("warnings", []),
                output_type=out.get("output_type", "dtf"),
                file_bytes=(out.get("validation") or {}).get("png", {}).get("bytes"),
                size_method=(out.get("file_size") or {}).get("method"),
            )

            # QA of the print-ready file
            stage("QA of the print-ready file")
            png = job_dir / job["files"]["png"]
            try:
                report["qa_after"] = qa_call(qa_url, qa_key, job["files"]["png"], png.read_bytes())
            except Exception as exc:
                report["qa_after"] = {"error": str(exc)}
            item["qa_after"] = qa_summary(report["qa_after"])
            self._keep_print(item, item_dir, job_dir, job)
            item["status"] = "done"
            # The report and previews are kept; the uploaded original is not
            # needed any more (failed ones stay, so Retry failed works).
            if source_file:
                source_file.unlink(missing_ok=True)
        except Exception as exc:
            log.warning("batch %s item %s failed: %s", b["id"], idx, exc)
            item["status"] = "failed"
            item["error"] = str(exc)
        finally:
            item.pop("stage", None)
            item.pop("job_progress", None)
            item["finished"] = _now()
            item["seconds"] = round(time.time() - t0, 1)
            report["item"] = item
            (item_dir / f"{idx}.json").write_text(json.dumps(report, default=str), encoding="utf-8")
            if job_id:
                self.jobs.delete(job_id)

    # ── print files ──
    @staticmethod
    def _keep_print(item, item_dir, job_dir, job):
        """Move the job's print file (and underbase) into the batch before the job is deleted."""
        idx = item["idx"]
        item.pop("print_file", None)
        src = job_dir / job["files"]["png"]
        ub_name = job["files"].get("underbase")
        ub = job_dir / ub_name if ub_name else None
        need = src.stat().st_size + (ub.stat().st_size if ub and ub.is_file() else 0)
        if shutil.disk_usage(item_dir).free - need < KEEP_MIN_FREE_GB * 1e9:
            item["warnings"] = [*(item.get("warnings") or []), NOT_KEPT_WARNING]
            return
        dst = item_dir / f"{idx}-print.png"
        shutil.move(str(src), dst)
        info = {"name": print_name(item), "bytes": dst.stat().st_size}
        if ub and ub.is_file():
            ub_dst = item_dir / f"{idx}-underbase.png"
            shutil.move(str(ub), ub_dst)
            info["underbase_bytes"] = ub_dst.stat().st_size
        item["print_file"] = info

    def print_path(self, bid, idx, kind="print"):
        """(path, download name) of a kept print file, or None."""
        b = self.get(bid)
        if not b or not 0 <= idx < len(b["items"]):
            return None
        return self._kept(bid, b["items"][idx], kind)

    def _kept(self, bid, item, kind):
        info = item.get("print_file")
        p = self._dir(bid) / "items" / f"{item['idx']}-{kind}.png"
        if not info or not p.is_file():
            return None
        name = info["name"]
        return p, (name if kind == "print" else name[:-4] + "-underbase.png")

    def zip_entries(self, bid):
        """[(name in the ZIP, path)] of every kept print file, names made unique."""
        b = self.get(bid)
        if not b:
            return None
        out, used = [], set()
        for item in b["items"]:
            for kind in ("print", "underbase"):
                found = self._kept(bid, item, kind)
                if not found:
                    continue
                path, name = found
                stem, n = name[:-4], 2
                while name.lower() in used:
                    name = f"{stem} ({n}).png"
                    n += 1
                used.add(name.lower())
                out.append((name, path))
        return out

    # ── summaries ──
    @staticmethod
    def _counts(b):
        c = {"pending": 0, "running": 0, "done": 0, "failed": 0, "skipped": 0}
        for it in b.get("items", []):
            c[it["status"]] = c.get(it["status"], 0) + 1
        return c

    @staticmethod
    def _chunks(b):
        size = b["chunk_size"]
        items = b.get("items", [])
        out = []
        for n in range(0, len(items), size):
            part = items[n:n + size]
            states = [it["status"] for it in part]
            if "running" in states:
                st = "running"
            elif all(s in ("done", "skipped") for s in states):
                st = "done"
            elif "pending" not in states:
                st = "failed" if "failed" in states else "done"
            elif any(s != "pending" for s in states):
                st = "partial"
            else:
                st = "pending"
            out.append({"n": n // size, "from": n + 1, "to": n + len(part), "status": st,
                        "done": states.count("done"), "failed": states.count("failed")})
        return out

    def export_csv(self, bid):
        b = self.get(bid)
        if not b:
            return None
        check_ids, labels = [], {}
        for it in b["items"]:
            for side in ("qa_before", "qa_after"):
                for cid, c in ((it.get(side) or {}).get("checks") or {}).items():
                    if cid not in labels:
                        check_ids.append(cid)
                        labels[cid] = c.get("label") or cid
        buf = io.StringIO()
        w = csv.writer(buf)
        head = ["#", "Artwork ID", "File", "Customer", "Type", "Status", "Error", "Source px", "Output px",
                "Output inches", "PPI", "Print type", "File MB", "File size step", "Upscale", "DTF checks", "Seconds",
                "QA before score", "QA before band", "QA after score", "QA after band", "Score change"]
        for cid in check_ids:
            head += [f"{labels[cid]} (before)", f"{labels[cid]} (after)"]
        w.writerow(head)

        def cell(qa, cid):
            c = ((qa or {}).get("checks") or {}).get(cid)
            return f"{c['status'].upper()}: {c['value']}" if c else ""

        for it in b["items"]:
            qb, qa = it.get("qa_before") or {}, it.get("qa_after") or {}
            sb, sa = qb.get("score"), qa.get("score")
            row = [it["idx"] + 1, it.get("artwork_code") or "", it.get("file_name") or "", it.get("customer") or "",
                   it.get("lifecycle") or "", it["status"], it.get("error") or qb.get("error") or qa.get("error") or "",
                   "x".join(map(str, it.get("source_px") or [])), "x".join(map(str, it.get("output_px") or [])),
                   " x ".join(f"{v:.2f}" for v in it.get("output_in") or []), it.get("ppi") or "",
                   (it.get("output_type") or "").upper(),
                   f"{it['file_bytes'] / 1048576:.2f}" if it.get("file_bytes") else "",
                   {"none": "kept", "lossless": "lossless", "8-bit": "8-bit palette"}.get(it.get("size_method") or "", ""),
                   it.get("upscale") or "", it.get("dtf_status") or "", it.get("seconds") or "",
                   sb if sb is not None else "", qb.get("band") or "", sa if sa is not None else "", qa.get("band") or "",
                   (sa - sb) if (sa is not None and sb is not None) else ""]
            for cid in check_ids:
                row += [cell(qb, cid), cell(qa, cid)]
            w.writerow(row)
        return buf.getvalue()
