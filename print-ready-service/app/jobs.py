"""Background job store.

A print-ready run takes from seconds to minutes on CPU, far longer than an
HTTP request should be held open, so each upload becomes a job processed by a
single worker thread (the work itself is already multi-threaded; two jobs at
once would only make both slower and double peak memory). State is written to
job.json so finished files stay downloadable across a service restart.
"""
import json
import logging
import shutil
import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor

from . import config, pipeline

log = logging.getLogger("print-ready")
UUID_RE = r"^[0-9a-f]{32}$"


class Reporter:
    def __init__(self, store, job):
        self.store, self.job = store, job
        self._last_save = 0.0

    def step(self, step_id, status, data=None):
        with self.store.lock:
            s = self.job["steps"][step_id]
            now = time.time()
            if status == "running":
                s["started"] = s.get("started") or now
            else:
                s["finished"] = now
                if s.get("started"):
                    s["seconds"] = round(now - s["started"], 2)
                s["progress"] = 1.0
            s["status"] = status
            if data is not None:
                s["report"] = data
            self.job["current_step"] = step_id if status == "running" else self.job.get("current_step")
            self._update_overall()
        self.store.save(self.job)

    def progress(self, step_id, fraction):
        with self.store.lock:
            self.job["steps"][step_id]["progress"] = round(float(fraction), 3)
            self._update_overall()
        if time.time() - self._last_save > 2:
            self._last_save = time.time()
            self.store.save(self.job)

    def file(self, key, name):
        with self.store.lock:
            self.job["files"][key] = name

    def _update_overall(self):
        steps = self.job["steps"].values()
        self.job["progress"] = round(sum(s.get("progress", 0) for s in steps) / len(self.job["steps"]), 3)


class JobStore:
    def __init__(self):
        config.DATA_DIR.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.jobs = {}
        self.queue = []
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="print-ready")
        self._recover()
        threading.Thread(target=self._cleanup_loop, daemon=True).start()

    # ── persistence ──
    def _path(self, job_id):
        return config.DATA_DIR / job_id

    def save(self, job):
        with self.lock:
            data = json.dumps(job)
        path = self._path(job["id"]) / "job.json"
        tmp = path.with_suffix(".tmp")
        tmp.write_text(data, encoding="utf-8")
        tmp.replace(path)

    def _recover(self):
        for d in config.DATA_DIR.iterdir():
            f = d / "job.json"
            if not f.is_file():
                continue
            try:
                job = json.loads(f.read_text(encoding="utf-8"))
            except Exception:
                continue
            if job.get("status") in ("queued", "running"):
                job["status"] = "failed"
                job["error"] = "The print-ready service restarted while this job was in progress. Please run it again."
                self.save(job)

    # ── API ──
    def create(self, upload_path, filename, opts):
        with self.lock:
            if len(self.queue) >= config.MAX_QUEUED_JOBS:
                raise OverflowError("Too many print-ready jobs are waiting; try again in a few minutes.")
        job_id = upload_path.parent.name
        job = {
            "id": job_id,
            "status": "queued",
            "filename": filename,
            "options": opts.model_dump(),
            "created": time.time(),
            "progress": 0.0,
            "current_step": None,
            "steps": {sid: {"id": sid, "label": label, "status": "pending", "progress": 0.0}
                      for sid, label in pipeline.STEPS},
            "files": {},
            "result": None,
            "error": None,
        }
        with self.lock:
            self.jobs[job_id] = job
            self.queue.append(job_id)
        self.save(job)
        self.executor.submit(self._run, job, upload_path, opts)
        return job

    @staticmethod
    def new_dir():
        job_id = uuid.uuid4().hex
        d = config.DATA_DIR / job_id
        d.mkdir(parents=True)
        return d

    def get(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if job is not None:
                out = json.loads(json.dumps(job))
                out["queue_position"] = self.queue.index(job_id) if job_id in self.queue else None
                return out
        f = self._path(job_id) / "job.json"
        if f.is_file():
            return json.loads(f.read_text(encoding="utf-8"))
        return None

    def delete(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if job and job["status"] in ("queued", "running"):
                return False
            self.jobs.pop(job_id, None)
        shutil.rmtree(self._path(job_id), ignore_errors=True)
        return True

    def file_path(self, job_id, name):
        job = self.get(job_id)
        if not job or name not in job.get("files", {}).values():
            return None
        p = self._path(job_id) / name
        return p if p.is_file() else None

    # ── worker ──
    def _run(self, job, upload_path, opts):
        with self.lock:
            if job["id"] in self.queue:
                self.queue.remove(job["id"])
            job["status"] = "running"
            job["started"] = time.time()
        self.save(job)
        try:
            result = pipeline.run(upload_path.parent, upload_path, opts, job["filename"], Reporter(self, job))
            with self.lock:
                job["status"] = "done"
                job["result"] = result
        except (ValueError, OverflowError) as exc:
            with self.lock:
                job["status"] = "failed"
                job["error"] = str(exc)
        except MemoryError:
            with self.lock:
                job["status"] = "failed"
                job["error"] = "The server ran out of memory processing this image. Try a smaller print size."
        except Exception as exc:
            log.error("job %s failed: %s\n%s", job["id"], exc, traceback.format_exc())
            with self.lock:
                job["status"] = "failed"
                job["error"] = f"Processing failed: {exc}"
        finally:
            with self.lock:
                job["finished"] = time.time()
                for s in job["steps"].values():
                    if s["status"] == "running":
                        s["status"] = "failed"
            self.save(job)
            try:
                upload_path.unlink(missing_ok=True)  # the original is not kept
            except OSError:
                pass

    def _cleanup_loop(self):
        while True:
            try:
                cutoff = time.time() - config.JOB_TTL_HOURS * 3600
                for d in config.DATA_DIR.iterdir():
                    if d.is_dir() and d.stat().st_mtime < cutoff:
                        with self.lock:
                            job = self.jobs.get(d.name)
                            if job and job["status"] in ("queued", "running"):
                                continue
                            self.jobs.pop(d.name, None)
                        shutil.rmtree(d, ignore_errors=True)
            except Exception as exc:  # pragma: no cover
                log.warning("cleanup failed: %s", exc)
            time.sleep(1800)
