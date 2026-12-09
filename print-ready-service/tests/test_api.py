"""HTTP API: upload → poll → download, and the guards around it."""
import io
import json
import os
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
os.environ.setdefault("MODEL_DIR", str(Path(__file__).parent / "_no_models"))

from fastapi.testclient import TestClient  # noqa: E402

from app import config, main  # noqa: E402

client = TestClient(main.app)


def _png():
    rgba = np.zeros((120, 160, 4), np.uint8)
    rgba[20:100, 30:130] = (10, 120, 200, 255)
    buf = io.BytesIO()
    Image.fromarray(rgba, "RGBA").save(buf, "PNG")
    return buf.getvalue()


def _wait(job_id, timeout=120):
    end = time.time() + timeout
    while time.time() < end:
        job = client.get(f"/jobs/{job_id}").json()
        if job["status"] in ("done", "failed"):
            return job
        time.sleep(0.3)
    raise AssertionError("job did not finish")


def test_capabilities():
    r = client.get("/capabilities")
    assert r.status_code == 200
    data = r.json()
    assert "ai_upscale" in data and "printer_profiles" in data
    assert data["default_width_in"] == 10.75


def test_job_roundtrip():
    opts = {"upscale": "off", "target_width_in": 1.0, "export_tiff": True}
    r = client.post("/jobs", files={"file": ("logo.png", _png(), "image/png")}, data={"options": json.dumps(opts)})
    assert r.status_code == 200, r.text
    job = _wait(r.json()["id"])
    assert job["status"] == "done", job.get("error")
    assert all(s["status"] != "pending" for s in job["steps"].values())
    png = client.get(f"/jobs/{job['id']}/files/{job['files']['png']}")
    assert png.status_code == 200 and png.headers["content-type"] == "image/png"
    with Image.open(io.BytesIO(png.content)) as im:
        # 100×80 artwork (margins trimmed) at 1" wide = 300×240.
        assert im.size == (300, 240) and im.mode == "RGBA"
    assert job["result"]["output"]["valid"]
    assert job["files"]["png"] == "logo-print-ready.png"


def test_rejects_bad_options_and_unknown_files():
    r = client.post("/jobs", files={"file": ("a.png", _png(), "image/png")},
                    data={"options": json.dumps({"ppi": 5})})
    assert r.status_code == 422
    r = client.post("/jobs", files={"file": ("a.png", _png(), "image/png")},
                    data={"options": json.dumps({"printer_profile": "../../etc/passwd.icc"})})
    assert r.status_code == 422
    assert client.get("/jobs/not-a-job").status_code == 404
    r = client.post("/jobs", files={"file": ("a.png", _png(), "image/png")}, data={"options": '{"upscale":"off"}'})
    job = _wait(r.json()["id"])
    # Only files the job itself produced can be fetched — no path tricks.
    assert client.get(f"/jobs/{job['id']}/files/source.bin").status_code == 404
    assert client.get(f"/jobs/{job['id']}/files/job.json").status_code == 404


def test_not_an_image_fails_cleanly():
    r = client.post("/jobs", files={"file": ("x.png", b"not really a png", "image/png")}, data={"options": "{}"})
    job = _wait(r.json()["id"])
    assert job["status"] == "failed" and job["error"]


def test_token_required_when_configured(monkeypatch):
    monkeypatch.setattr(config, "TOKEN", "s3cret")
    assert client.get("/capabilities").status_code == 403
    assert client.get("/capabilities", headers={"X-Print-Ready-Token": "s3cret"}).status_code == 200
    assert client.get("/health").status_code == 200
