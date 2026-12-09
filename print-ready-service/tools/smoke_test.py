"""Print Ready end-to-end smoke test.

Runs INSIDE the print-ready container (stdlib + numpy + Pillow only) and talks
to the service over HTTP exactly as the PHP proxy does:

    docker compose exec -T print-ready python - [--image /tmp/x.png] [--verbose] < print-ready-service/tools/smoke_test.py

Each case uploads an image, follows the job through all 8 steps, downloads
the outputs and checks them. Exit code 0 = every case passed.
"""
import io
import json
import os
import sys
import time
import traceback
import urllib.error
import urllib.request
import uuid

import numpy as np
from PIL import Image

BASE = os.environ.get("PRINT_READY_SELF_URL", "http://127.0.0.1:8000")
TOKEN = os.environ.get("PRINT_READY_TOKEN", "")
ARGS = sys.argv[1:]
VERBOSE = "--verbose" in ARGS
IMAGE = ARGS[ARGS.index("--image") + 1] if "--image" in ARGS else None
TIMEOUT = 1800

results = []


# ── output helpers ──────────────────────────────────────────────────────────
def say(msg=""):
    print(msg, flush=True)


def ok(name, detail=""):
    results.append((name, True, detail))
    say(f"  [PASS] {name}" + (f" — {detail}" if detail else ""))


def bad(name, detail=""):
    results.append((name, False, detail))
    say(f"  [FAIL] {name}" + (f" — {detail}" if detail else ""))


def check(name, cond, detail=""):
    (ok if cond else bad)(name, detail)
    return cond


# ── HTTP ────────────────────────────────────────────────────────────────────
def request(method, path, body=None, headers=None, timeout=60):
    h = {"X-Print-Ready-Token": TOKEN} if TOKEN else {}
    h.update(headers or {})
    req = urllib.request.Request(BASE + path, data=body, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.headers, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read()


def get_json(path):
    status, _, body = request("GET", path)
    try:
        return status, json.loads(body)
    except ValueError:
        return status, {"raw": body[:500].decode("utf-8", "replace")}


def post_job(filename, data, options):
    boundary = uuid.uuid4().hex
    parts = [
        f'--{boundary}\r\nContent-Disposition: form-data; name="options"\r\n\r\n{json.dumps(options)}\r\n'.encode(),
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\n'
        f"Content-Type: application/octet-stream\r\n\r\n".encode(),
        data, f"\r\n--{boundary}--\r\n".encode(),
    ]
    status, _, body = request("POST", "/jobs", b"".join(parts),
                              {"Content-Type": f"multipart/form-data; boundary={boundary}"}, timeout=300)
    try:
        return status, json.loads(body)
    except ValueError:
        return status, {"raw": body[:500].decode("utf-8", "replace")}


# ── test images ─────────────────────────────────────────────────────────────
def png_bytes(rgba):
    buf = io.BytesIO()
    Image.fromarray(rgba, "RGBA").save(buf, "PNG")
    return buf.getvalue()


def artwork(size):
    """Transparent PNG with the cases that break naive tools: black outline
    touching transparency, white inside the design, a thin separate line."""
    h = w = size
    rgba = np.zeros((h, w, 4), np.uint8)
    yy, xx = np.mgrid[0:h, 0:w]
    c = size / 2
    r = (xx - c) ** 2 + (yy - c) ** 2
    rgba[r <= (size * 0.34) ** 2] = (230, 40, 60, 255)
    rgba[(r <= (size * 0.4) ** 2) & (r > (size * 0.34) ** 2)] = (0, 0, 0, 255)
    rgba[(abs(xx - c) < size * 0.1) & (abs(yy - c) < size * 0.1)] = (255, 255, 255, 255)
    rgba[(abs(yy - size * 0.86) < max(1, size // 200)) & (abs(xx - c) < size * 0.3)] = (0, 0, 0, 255)
    return rgba


def noisy_jpeg(size):
    yy, xx = np.mgrid[0:size, 0:size]
    rgb = np.dstack([xx * 200 / size + 30, yy * 160 / size + 60, (xx + yy) * 100 / size + 20])
    rgb += np.random.default_rng(0).normal(0, 8, rgb.shape)
    buf = io.BytesIO()
    Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8), "RGB").save(buf, "JPEG", quality=20)
    return buf.getvalue()


# ── job runner ──────────────────────────────────────────────────────────────
STEP_ORDER = ["inspect", "upscale", "restore", "edges", "color", "sizing", "dtf", "export"]


def summarise(step_id, rep):
    if not isinstance(rep, dict):
        return ""
    try:
        if step_id == "inspect":
            return (f"{rep['dimensions']['width']}x{rep['dimensions']['height']}, alpha used={rep['transparency']['alpha_used']}, "
                    f"sharp={rep['sharpness']['rating']}, noise σ={rep['noise']['sigma']}, jpeg={rep['compression']['artifacts']}, "
                    f"edges={rep['edges']['quality']}")
        if step_id == "sizing":
            return (f"{rep['width_in']}\"x{rep['height_in']}\" @ {rep['output_ppi']} PPI → {rep['target_px']} "
                    f"(×{rep['scale']}, method={rep['method']})")
        if step_id == "upscale":
            return f"engine={rep.get('engine')}, guard={rep.get('guarded_pct')}%, model={rep.get('model_seconds')}s"
        if step_id == "restore":
            b, a = rep.get("before_resize", {}), rep.get("after_resize", {})
            return f"cleanup={b.get('engine') if b.get('applied') else 'no'}, sharpen={a.get('amount') if a.get('applied') else 'no'}"
        if step_id == "edges":
            return (f"halo fixed={rep['halo_light_fixed'] + rep['halo_dark_fixed']}, smoothed={rep['smoothed']}, "
                    f"specks={rep['specks_removed']}")
        if step_id == "color":
            return ", ".join(rep.get("applied", []))
        if step_id == "dtf":
            return f"status={rep['status']}, " + "; ".join(f"{c['id']}={c['status']}" for c in rep["checks"])
        if step_id == "export":
            return ", ".join(f"{k}: {v['width_px']}x{v['height_px']} {v['mode']} {v['ppi'][0]}ppi valid={v['valid']}"
                             for k, v in rep.get("validation", {}).items())
    except Exception as exc:  # report shape changed: show it instead of crashing
        return f"(could not summarise: {exc})"
    return ""


def run_job(label, filename, data, options, expect="done"):
    say(f"\n── {label}")
    say(f"   options: {json.dumps(options)}")
    t0 = time.time()
    status, created = post_job(filename, data, options)
    if not check(f"{label}: job accepted", status == 200, f"HTTP {status} {created if status != 200 else ''}"):
        return None
    job_id = created["id"]
    say(f"   job id: {job_id}")
    last = None
    job = {}
    while time.time() - t0 < TIMEOUT:
        _, job = get_json(f"/jobs/{job_id}")
        state = (job.get("status"), job.get("current_step"), round(job.get("progress", 0) * 100))
        if state != last:
            say(f"   … {state[0]:8s} step={state[1]} {state[2]}%")
            last = state
        if job.get("status") in ("done", "failed"):
            break
        time.sleep(1)
    else:
        bad(f"{label}: finished in time", f"still {job.get('status')} after {TIMEOUT}s")
        return None

    for sid in STEP_ORDER:
        s = job.get("steps", {}).get(sid, {})
        say(f"   {sid:8s} {s.get('status', '?'):8s} {str(s.get('seconds', '')):>6}s  {summarise(sid, s.get('report'))}")
        if VERBOSE and s.get("report") is not None:
            say("      " + json.dumps(s["report"], indent=2, default=str).replace("\n", "\n      "))
    say(f"   total {round(time.time() - t0, 1)}s")

    if expect == "failed":
        check(f"{label}: fails cleanly", job.get("status") == "failed" and bool(job.get("error")), job.get("error", ""))
        return job
    if not check(f"{label}: completed", job.get("status") == "done", job.get("error") or ""):
        return job
    if job.get("result", {}).get("warnings"):
        say("   warnings: " + " | ".join(job["result"]["warnings"]))
    return job


def fetch_image(job, key):
    name = job["files"].get(key)
    if not name:
        return None, None
    status, headers, body = request("GET", f"/jobs/{job['id']}/files/{name}", timeout=600)
    if status != 200:
        return None, f"HTTP {status}"
    img = Image.open(io.BytesIO(body))
    img.load()
    return img, len(body)


def verify_outputs(label, job, expect_px=None, expect_ppi=300, tiff=False):
    out = job["result"]["output"]
    check(f"{label}: server validation", out["valid"], json.dumps({k: v["checks"] for k, v in out["validation"].items()}))
    img, size = fetch_image(job, "png")
    if not check(f"{label}: PNG downloads", img is not None, str(size)):
        return None
    dpi = img.info.get("dpi", (0, 0))
    check(f"{label}: PNG is RGBA", img.mode == "RGBA", img.mode)
    check(f"{label}: PNG PPI", abs(dpi[0] - expect_ppi) < 0.6, f"{dpi[0]:.2f}")
    check(f"{label}: PNG has ICC profile", bool(img.info.get("icc_profile")))
    if expect_px:
        check(f"{label}: PNG pixel size", img.size == tuple(expect_px), f"{img.size} expected {tuple(expect_px)}")
    say(f"   PNG {img.size[0]}x{img.size[1]}, {size / 1e6:.1f} MB")
    ub, _ = fetch_image(job, "underbase")
    if ub is not None:
        a = np.asarray(img)[..., 3]
        u = np.asarray(ub)
        check(f"{label}: underbase same size", u.shape == a.shape)
        check(f"{label}: underbase inside artwork", not ((u > 0) & (a == 0)).any())
    if tiff:
        t, tsize = fetch_image(job, "tiff")
        if check(f"{label}: TIFF downloads", t is not None, str(tsize)):
            check(f"{label}: TIFF keeps alpha", t.mode == "RGBA" and np.array_equal(np.asarray(t)[..., 3], np.asarray(img)[..., 3]))
    for key in ("preview_before", "preview_after"):
        p, _ = fetch_image(job, key)
        check(f"{label}: {key} available", p is not None)
    return img


# ── cases ───────────────────────────────────────────────────────────────────
def main():
    say(f"Print Ready smoke test → {BASE}  (token {'set' if TOKEN else 'NOT set'})")

    say("\n── Service")
    status, _, _ = request("GET", "/health")
    check("health endpoint", status == 200, f"HTTP {status}")
    status, caps = get_json("/capabilities")
    if not check("capabilities (token accepted)", status == 200, f"HTTP {status} {caps if status != 200 else ''}"):
        return
    ai = caps["ai_upscale"]
    check("Real-ESRGAN loaded", ai["available"], ai.get("error") or ai.get("model"))
    say(f"   SwinIR: {caps['swinir']}")
    say(f"   printer profiles: {[p['file'] for p in caps['printer_profiles']] or 'none'}")
    say(f"   limits: {caps['limits']}")
    if TOKEN:
        s, _, _ = request("GET", "/capabilities", headers={"X-Print-Ready-Token": "wrong"})
        check("wrong token rejected", s == 403, f"HTTP {s}")

    if IMAGE:
        with open(IMAGE, "rb") as fh:
            data = fh.read()
        job = run_job(f"YOUR IMAGE {os.path.basename(IMAGE)}", os.path.basename(IMAGE), data, {})
        if job and job.get("status") == "done":
            verify_outputs("your image", job)
        return

    # 1 — default sizing: no size → the ARTWORK is 10.75" wide (empty margins
    # trimmed), proportional height, 300 PPI
    src = artwork(800)
    vis = src[..., 3] >= 8
    rows, cols = np.flatnonzero(vis.any(1)), np.flatnonzero(vis.any(0))
    bw, bh = cols[-1] - cols[0] + 1, rows[-1] - rows[0] + 1
    job = run_job("Default size (artwork 10.75\" wide)", "default.png", png_bytes(src), {"upscale": "off"})
    if job and job.get("status") == "done":
        img = verify_outputs("default size", job, expect_px=(3225, round(3225 * bh / bw)))
        if img is not None:
            a = np.asarray(img)[..., 3] >= 8
            r, c = np.flatnonzero(a.any(1)), np.flatnonzero(a.any(0))
            check("default size: artwork spans the full 10.75\"", c[0] == 0 and c[-1] == img.size[0] - 1,
                  f"artwork columns {c[0]}..{c[-1]} of {img.size[0]}")
            say(f"   artwork printed size: {(c[-1] - c[0] + 1) / 300:.3f}\" × {(r[-1] - r[0] + 1) / 300:.3f}\"")

    # 2 — artwork preservation with no resampling
    src = artwork(600)
    job = run_job("Preservation (no resample)", "keep.png", png_bytes(src),
                  {"target_width_in": 2.0, "ppi": 300, "edge_smooth": "off", "sharpen": "off", "restore": "off",
                   "trim": False})
    if job and job.get("status") == "done":
        img = verify_outputs("preservation", job, expect_px=(600, 600))
        if img is not None:
            out = np.asarray(img)
            solid = src[..., 3] == 255
            check("preservation: alpha identical", np.array_equal(out[..., 3], src[..., 3]))
            check("preservation: opaque colours identical", np.array_equal(out[solid][:, :3], src[solid][:, :3]))

    # 3 — AI upscale ×4 with TIFF
    src = artwork(256)
    job = run_job("AI upscale ×4 + TIFF", "small.png", png_bytes(src),
                  {"target_width_in": 1024 / 300, "upscale": "auto", "export_tiff": True, "trim": False})
    if job and job.get("status") == "done":
        img = verify_outputs("ai upscale", job, expect_px=(1024, 1024), tiff=True)
        engine = job["steps"]["upscale"]["report"].get("engine", "")
        check("ai upscale: Real-ESRGAN used", engine.startswith("Real-ESRGAN"), engine)
        if img is not None:
            small = np.asarray(img.resize((256, 256), Image.Resampling.BOX))
            ring = (src[..., 3] == 255) & (src[..., :3].sum(axis=2) == 0)
            core = ring & np.roll(ring, 2, 0) & np.roll(ring, -2, 0) & np.roll(ring, 2, 1) & np.roll(ring, -2, 1)
            check("ai upscale: black outline stays black", (small[core][:, :3].max(axis=1) < 60).mean() > 0.95)

    # 4 — explicit box keeps aspect ratio
    job = run_job("Explicit 6\"x6\" box, portrait art", "portrait.png", png_bytes(artwork(400)[:, 50:350]),
                  {"target_width_in": 6, "target_height_in": 6, "upscale": "off", "trim": False})
    if job and job.get("status") == "done":
        verify_outputs("aspect box", job, expect_px=(1350, 1800))

    # 5 — noisy JPEG (no transparency): restoration runs, DTF flags it
    job = run_job("Noisy JPEG, no transparency", "noisy.jpg", noisy_jpeg(500),
                  {"target_width_in": 2, "upscale": "off"})
    if job and job.get("status") == "done":
        verify_outputs("jpeg", job, expect_px=(600, 600))
        rest = job["steps"]["restore"]["report"]["before_resize"]
        check("jpeg: noise clean-up applied", rest.get("applied"), rest.get("reason", ""))
        check("jpeg: DTF flags missing transparency", job["result"]["dtf_status"] == "fail")

    # 6 — guards
    say("\n── Input validation")
    s, body = post_job("a.png", png_bytes(artwork(64)), {"ppi": 5})
    check("rejects invalid PPI", s == 422, f"HTTP {s}")
    s, body = post_job("a.png", png_bytes(artwork(64)), {"printer_profile": "../../etc/passwd.icc"})
    check("rejects path in printer profile", s == 422, f"HTTP {s}")
    run_job("Not an image", "fake.png", b"this is not an image", {}, expect="failed")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        say("\nUNEXPECTED ERROR\n" + traceback.format_exc())
        results.append(("smoke test crashed", False, ""))
    passed = sum(1 for _, p, _ in results if p)
    failed = [n for n, p, _ in results if not p]
    say(f"\n══ {passed} passed, {len(failed)} failed")
    for n in failed:
        say(f"   ✕ {n}")
    sys.exit(1 if failed else 0)
