"""Batch: list → run chunk by chunk → QA before/after → JSON + CSV.

The Vault and the QA API are replaced with stubs; Print Ready itself runs for
real through the same job queue the page uses.
"""
import csv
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

from app import batch as batch_mod, main  # noqa: E402

client = TestClient(main.app)


def _png(w=160, h=120):
    rgba = np.zeros((h, w, 4), np.uint8)
    rgba[20:h - 20, 30:w - 30] = (10, 120, 200, 255)
    buf = io.BytesIO()
    Image.fromarray(rgba, "RGBA").save(buf, "PNG")
    return buf.getvalue()


ASSETS = [
    {"id": f"a{i}", "file_name": f"AW-TST-000{i}-FNLA.png", "artwork_code": f"AW-TST-000{i}",
     "entity_name": "Test Customer", "lifecycle_code": "FNLA"} for i in range(3)
] + [{"id": "psd", "file_name": "layers.psd", "lifecycle_code": "SRC"},
     {"id": "broken", "file_name": "broken.png", "lifecycle_code": "FNLA"}]

QA_CALLS = []


def fake_qa(url, key, filename, data):
    QA_CALLS.append((filename, key))
    with Image.open(io.BytesIO(data)) as im:
        w, _ = im.size
    score = 100 if w >= 1000 else 60          # the print-ready file is big → better score
    return {"ok": True, "score": score, "band": "ready" if score == 100 else "fixable",
            "checks": [{"id": "dpi", "label": "Resolution (DPI)", "status": "pass" if score == 100 else "warn",
                        "value_str": f"{w}px"}]}


def fake_fetch(asset_id, progress=None):
    if asset_id == "broken":
        return b"not an image"
    return _png()


def _wait(bid, cond, timeout=180):
    end = time.time() + timeout
    while time.time() < end:
        b = client.get(f"/batches/{bid}").json()
        if cond(b):
            return b
        time.sleep(0.3)
    raise AssertionError(f"timeout; last status {b['status']}")


def test_vault_requests_name_the_service(monkeypatch):
    """The studio's .htaccess refuses 'python'/'curl'/'bot' user agents."""
    sent = []

    class Resp:
        def __init__(self, body): self.body, self.headers = body, {"Content-Length": str(len(body))}
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self, n=None):
            out, self.body = (self.body, b"") if n is None else (self.body[:n], self.body[n:])
            return out

    def fake_urlopen(req, timeout=0):
        sent.append((req.full_url, req.get_header("User-agent")))
        if "action=view" in req.full_url:
            page = int(dict(p.split("=") for p in req.full_url.split("?")[1].split("&"))["page"])
            rows = [{"id": str(page * 100 + i)} for i in range(100 if page == 1 else 30)]
            return Resp(json.dumps({"success": True, "data": {"rows": rows, "total": 130}}).encode())
        return Resp(b"\x89PNG....")

    monkeypatch.setattr(batch_mod.urllib.request, "urlopen", fake_urlopen)
    rows = batch_mod.list_assets({"category": "fnl", "status": ""})
    assert len(rows) == 130 and len([u for u, _ in sent if "action=view" in u]) == 2
    assert "nc-vault.php" in sent[0][0] and "category=fnl" in sent[0][0] and "status=" not in sent[0][0]
    batch_mod.fetch_asset("42")
    assert "action=content" in sent[-1][0] and "id=42" in sent[-1][0]
    import re
    blocked = re.compile(r"wget|curl|libwww|python|scrapy|httpclient|java|fetch|axios|crawl|spider|bot|scrape", re.I)
    assert all(ua and not blocked.search(ua) for _, ua in sent)


class _Stream:
    """A Vault response: announces `announced` bytes, delivers `body`, then
    either ends (stale index size) or drops the connection."""
    def __init__(self, body, announced, drop):
        self.body, self.headers, self.drop, self.announced = body, {"Content-Length": str(announced)}, drop, announced
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def read(self, n=None):
        if self.body:
            out, self.body = self.body[:n], self.body[n:]
            return out
        if self.drop:
            import http.client
            raise http.client.IncompleteRead(b"", 1)
        return b""


def test_download_retries_and_accepts_complete_short_files(monkeypatch):
    monkeypatch.setattr(batch_mod.time, "sleep", lambda s: None)
    png = _png()
    calls = []

    # 1. Dropped twice, then delivered in full: succeeds on attempt 3.
    def flaky(req, timeout=0):
        calls.append(1)
        if len(calls) < 3:
            return _Stream(png[:100], len(png), drop=True)
        return _Stream(png, len(png), drop=False)
    monkeypatch.setattr(batch_mod.urllib.request, "urlopen", flaky)
    seen = []
    assert batch_mod.fetch_asset("1", progress=lambda *a: seen.append(a)) == png and len(calls) == 3

    # 2. Index says 11 MB, Nextcloud sends a whole (smaller) PNG: accepted at once.
    calls.clear()
    monkeypatch.setattr(batch_mod.urllib.request, "urlopen",
                        lambda req, timeout=0: calls.append(1) or _Stream(png, 11_000_000, drop=True))
    assert batch_mod.fetch_asset("2") == png and len(calls) == 1

    # 3. Always cut off mid-file: three attempts, then a clear error.
    calls.clear()
    monkeypatch.setattr(batch_mod.urllib.request, "urlopen",
                        lambda req, timeout=0: calls.append(1) or _Stream(png[:200], len(png), drop=True))
    try:
        batch_mod.fetch_asset("3")
        raise AssertionError("expected failure")
    except RuntimeError as exc:
        assert "failed 3 times" in str(exc)
    assert len(calls) == 3


def test_upload_batch(monkeypatch):
    monkeypatch.setattr(batch_mod, "qa_call", fake_qa)
    # Uploaded batches must never touch the Vault.
    monkeypatch.setattr(batch_mod, "fetch_asset", lambda *a, **k: (_ for _ in ()).throw(AssertionError("Vault used")))
    qa_headers = {"X-QA-Key": "k", "X-QA-Url": "https://qa.example/api"}

    r = client.post("/batches/upload", json={"name": "Uploads", "chunk_size": 2})
    assert r.status_code == 200
    bid = r.json()["id"]
    assert client.get(f"/batches/{bid}").json()["status"] == "uploading"
    assert client.post(f"/batches/{bid}/run", json={}, headers=qa_headers).status_code == 409

    for name, data in (("AW-ABC01-0007-FNLA.png", _png()), ("second.png", _png(200, 150)), ("notes.psd", b"8BPS....")):
        r = client.post(f"/batches/{bid}/files", files={"file": (name, data, "application/octet-stream")})
        assert r.status_code == 200, r.text
    assert client.post(f"/batches/{bid}/files", files={"file": ("empty.png", b"", "image/png")}).status_code == 400

    b = client.post(f"/batches/{bid}/finish").json()
    assert b["status"] == "ready" and b["total"] == 3
    b = client.get(f"/batches/{bid}").json()
    assert b["items"][0]["artwork_code"] == "AW-ABC01-0007" and b["items"][0]["lifecycle"] == "FNLA"
    assert b["items"][2]["status"] == "skipped"
    assert b["filters"] == {"source": "upload"}
    # No more files once finished.
    assert client.post(f"/batches/{bid}/files", files={"file": ("late.png", _png(), "image/png")}).status_code == 409

    client.post(f"/batches/{bid}/run", json={}, headers=qa_headers)
    b = _wait(bid, lambda b: b["status"] != "running")
    assert [it["status"] for it in b["items"]] == ["done", "done", "skipped"]
    assert b["items"][0]["output_in"][0] == 10.75
    assert b["items"][0]["qa_after"]["score"] == 100
    # Originals of finished images are removed; the report and previews stay.
    assert not list((batch_mod.BATCH_DIR / bid / "sources").glob("*.png"))
    assert client.get(f"/batches/{bid}/items/1/after.png").status_code == 200

    # The full-size print files are kept and can be downloaded, alone or as one ZIP.
    assert b["items"][0]["print_file"]["name"] == "AW-ABC01-0007-FNLA.png"
    assert b["print_files"]["count"] == 2 and b["print_files"]["bytes"] > 0
    r = client.get(f"/batches/{bid}/items/0/print/print")
    assert r.status_code == 200 and r.headers["content-type"] == "image/png"
    assert 'filename="AW-ABC01-0007-FNLA.png"' in r.headers["content-disposition"]
    with Image.open(io.BytesIO(r.content)) as im:
        assert im.mode == "RGBA" and round(im.info["dpi"][0]) == 300
        assert abs(im.size[0] / 300 - 10.75) < 0.01            # full size, not a preview
    assert len(r.content) == b["items"][0]["print_file"]["bytes"]
    assert client.get(f"/batches/{bid}/items/2/print/print").status_code == 404   # the skipped PSD
    assert client.get(f"/batches/{bid}/items/0/print/other").status_code == 404

    z = client.get(f"/batches/{bid}/download.zip")
    assert z.status_code == 200 and z.headers["content-type"] == "application/zip"
    assert int(z.headers["content-length"]) == len(z.content)
    assert 'filename="Uploads-print-files.zip"' in z.headers["content-disposition"]
    import zipfile
    with zipfile.ZipFile(io.BytesIO(z.content)) as zf:
        assert zf.testzip() is None
        assert [n for n in zf.namelist() if not n.endswith("-underbase.png")] == ["AW-ABC01-0007-FNLA.png", "second.png"]
        assert zf.read("AW-ABC01-0007-FNLA.png") == r.content
    client.delete(f"/batches/{bid}")
    assert not (batch_mod.BATCH_DIR / bid).exists()          # deleting the batch frees the space


def test_dtg_batch_runs_every_image_as_dtg(monkeypatch):
    monkeypatch.setattr(batch_mod, "qa_call", fake_qa)
    qa_headers = {"X-QA-Key": "k", "X-QA-Url": "https://qa.example/api"}
    assert client.post("/batches/upload", json={"name": "x", "output_type": "screen"}).status_code == 422
    assert client.post("/batches/upload", json={"name": "x", "output_type": "dtg", "max_file_mb": 0}).status_code == 422

    bid = client.post("/batches/upload", json={"name": "DTG run", "chunk_size": 5, "output_type": "dtg", "max_file_mb": 7}).json()["id"]
    client.post(f"/batches/{bid}/files", files={"file": ("one.png", _png(), "image/png")})
    client.post(f"/batches/{bid}/finish")
    b = client.get(f"/batches/{bid}").json()
    assert b["options"]["output_type"] == "dtg" and b["options"]["max_file_mb"] == 7
    assert [x for x in client.get("/batches").json()["batches"] if x["id"] == bid][0]["output_type"] == "dtg"

    seen = []
    orig = main.store.create
    monkeypatch.setattr(main.store, "create", lambda src, name, opts: seen.append(opts) or orig(src, name, opts))
    client.post(f"/batches/{bid}/run", json={}, headers=qa_headers)
    b = _wait(bid, lambda b: b["status"] != "running")
    it = b["items"][0]
    assert it["status"] == "done", it.get("error")
    assert seen and seen[0].output_type == "dtg" and seen[0].max_file_mb == 7
    assert seen[0].target_width_in is None and seen[0].upscale == "auto"        # otherwise the standard settings
    assert it["output_type"] == "dtg" and it["size_method"] == "none" and it["file_bytes"] > 0
    rows = list(csv.reader(io.StringIO(client.get(f"/batches/{bid}/export.csv").text)))
    row = dict(zip(rows[0], rows[1]))
    assert row["Print type"] == "DTG" and row["File size step"] == "kept" and float(row["File MB"]) > 0

    # A batch made before print types existed runs as DTF.
    assert batch_mod.batch_options({"options": {"ppi": 300}}).output_type == "dtf"
    assert batch_mod.batch_options({}).output_type == "dtf"
    client.delete(f"/batches/{bid}")


def test_print_files_not_kept_when_disk_is_nearly_full(monkeypatch):
    monkeypatch.setattr(batch_mod, "qa_call", fake_qa)
    monkeypatch.setattr(batch_mod, "KEEP_MIN_FREE_GB", 1e9)     # no disk is this big
    qa_headers = {"X-QA-Key": "k", "X-QA-Url": "https://qa.example/api"}
    bid = client.post("/batches/upload", json={"name": "Full disk", "chunk_size": 5}).json()["id"]
    client.post(f"/batches/{bid}/files", files={"file": ("one.png", _png(), "image/png")})
    client.post(f"/batches/{bid}/finish")
    client.post(f"/batches/{bid}/run", json={}, headers=qa_headers)
    b = _wait(bid, lambda b: b["status"] != "running")
    it = b["items"][0]
    assert it["status"] == "done" and "print_file" not in it
    assert batch_mod.NOT_KEPT_WARNING in it["warnings"]
    assert b["print_files"] == {"count": 0, "bytes": 0}
    assert client.get(f"/batches/{bid}/download.zip").status_code == 404
    # The job's files are still cleaned up.
    from app import config
    assert not list(config.DATA_DIR.glob("*/source.bin"))
    client.delete(f"/batches/{bid}")


def test_batch_end_to_end(monkeypatch):
    monkeypatch.setattr(batch_mod, "list_assets", lambda filters: ASSETS)
    monkeypatch.setattr(batch_mod, "fetch_asset", fake_fetch)
    monkeypatch.setattr(batch_mod, "qa_call", fake_qa)
    qa_headers = {"X-QA-Key": "k", "X-QA-Url": "https://qa.example/api"}

    seen = {}
    monkeypatch.setattr(batch_mod, "list_assets", lambda filters: seen.update(filters) or ASSETS)
    r = client.post("/batches", json={"name": "Test batch", "category": "fnl", "status": "Approved",
                                      "lifecycle": "ignored", "chunk_size": 2})
    assert r.status_code == 200
    bid = r.json()["id"]
    b = _wait(bid, lambda b: b["status"] == "ready")
    assert seen == {"category": "fnl", "status": "Approved"}   # only the Vault's own filters pass
    assert b["total"] == 5
    assert b["counts"]["skipped"] == 1                       # the PSD
    assert [c["from"] for c in b["chunks"]] == [1, 3, 5]

    # QA key is required to run.
    assert client.post(f"/batches/{bid}/run", json={}).status_code == 422

    # Batch 1 only: items 1–2.
    r = client.post(f"/batches/{bid}/run", json={}, headers=qa_headers)
    assert r.status_code == 200 and r.json() == {"chunk": 0, "items": 2}
    b = _wait(bid, lambda b: b["status"] != "running")
    assert [it["status"] for it in b["items"]] == ["done", "done", "pending", "skipped", "pending"]
    it = b["items"][0]
    assert it["output_in"][0] == 10.75                       # standard width
    assert it["qa_before"]["score"] == 60 and it["qa_after"]["score"] == 100
    assert it["qa_after"]["checks"]["dpi"]["status"] == "pass"

    # Next run picks the next chunk: item 3 (the PSD is skipped).
    client.post(f"/batches/{bid}/run", json={}, headers=qa_headers)
    b = _wait(bid, lambda b: b["status"] != "running")
    assert b["items"][2]["status"] == "done"

    # Last chunk: the broken file fails, the batch still finishes.
    client.post(f"/batches/{bid}/run", json={}, headers=qa_headers)
    b = _wait(bid, lambda b: b["status"] != "running")
    assert b["items"][4]["status"] == "failed" and b["items"][4]["error"]
    assert b["status"] == "done"
    assert client.post(f"/batches/{bid}/run", json={}, headers=qa_headers).status_code == 409

    # Full report and previews are kept per image.
    detail = client.get(f"/batches/{bid}/items/0").json()
    assert detail["qa_before"]["score"] == 60 and detail["qa_after"]["score"] == 100
    assert detail["print_ready"]["sizing"]["report"]["width_in"] == 10.75
    for kind in ("before", "after"):
        p = client.get(f"/batches/{bid}/items/0/{kind}.png")
        assert p.status_code == 200 and p.headers["content-type"] == "image/png"

    # CSV: one row per image, before/after column per QA check.
    text = client.get(f"/batches/{bid}/export.csv").text
    rows = list(csv.reader(io.StringIO(text)))
    assert len(rows) == 6
    assert "Resolution (DPI) (before)" in rows[0] and "Resolution (DPI) (after)" in rows[0]
    first = dict(zip(rows[0], rows[1]))
    assert first["QA before score"] == "60" and first["QA after score"] == "100" and first["Score change"] == "40"
    assert first["Resolution (DPI) (after)"].startswith("PASS")

    # Print-ready jobs are cleaned up; the batch keeps its JSON, previews and print files.
    from app import config
    assert not list(config.DATA_DIR.glob("*/source.bin"))
    assert json.loads((batch_mod.BATCH_DIR / bid / "batch.json").read_text())["status"] == "done"

    assert client.delete(f"/batches/{bid}").status_code == 200
    assert client.get(f"/batches/{bid}").status_code == 404
