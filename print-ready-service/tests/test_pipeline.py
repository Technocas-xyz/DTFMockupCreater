"""End-to-end checks on synthetic artwork.

The artwork is built to contain what breaks naive tools: a black outline
touching transparency, a white area inside the design, a 2-pixel line, and
transparent pixels that store black (as most exporters do).

Run:  MODEL_DIR=/path/to/models DATA_DIR=/tmp/pr pytest -q
Without MODEL_DIR the AI test is skipped and Lanczos paths are still tested.
"""
import os
import tempfile
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
os.environ.setdefault("MODEL_DIR", str(Path(__file__).parent / "_no_models"))

from app import pipeline, upscale  # noqa: E402
from app.options import Options  # noqa: E402


class Recorder:
    def __init__(self):
        self.steps, self.files = {}, {}

    def step(self, sid, status, data=None):
        self.steps[sid] = (status, data)

    def progress(self, sid, f):
        pass

    def file(self, key, name):
        self.files[key] = name


def make_artwork(size=400, ppi_hint=None):
    h = w = size
    rgba = np.zeros((h, w, 4), np.uint8)           # transparent = black RGB
    yy, xx = np.mgrid[0:h, 0:w]
    c = size / 2
    r = (xx - c) ** 2 + (yy - c) ** 2
    outer, inner = (size * 0.4) ** 2, (size * 0.34) ** 2
    ring = (r <= outer) & (r > inner)
    disc = r <= inner
    rgba[disc] = (230, 40, 60, 255)                # red fill
    rgba[ring] = (0, 0, 0, 255)                    # black outline on the edge
    box = (abs(xx - c) < size * 0.1) & (abs(yy - c) < size * 0.1)
    rgba[box] = (255, 255, 255, 255)               # white inside the design
    line = (abs(yy - size * 0.85) < 1) & (abs(xx - c) < size * 0.3)
    rgba[line] = (0, 0, 0, 255)                    # 2px line, separate element
    return rgba


def run(rgba, tmp_path, name="art.png", **opts):
    src = tmp_path / name
    Image.fromarray(rgba, "RGBA").save(src)
    rec = Recorder()
    result = pipeline.run(tmp_path, src, Options(**opts), name, rec)
    out = np.asarray(Image.open(tmp_path / rec.files["png"]))
    return result, rec, out


def _content_bbox(rgba):
    a = rgba[..., 3] >= 8
    rows, cols = np.flatnonzero(a.any(1)), np.flatnonzero(a.any(0))
    return cols[0], rows[0], cols[-1] + 1, rows[-1] + 1


def test_default_size_and_validation(tmp_path):
    src = make_artwork(400)
    x0, y0, x1, y1 = _content_bbox(src)
    result, rec, out = run(src, tmp_path, upscale="off")
    o = result["output"]
    # The ARTWORK is 10.75" wide (empty margins trimmed), height proportional.
    assert o["width_px"] == round(10.75 * 300)
    assert o["height_px"] == round(10.75 * 300 * (y1 - y0) / (x1 - x0))
    assert o["width_in"] == 10.75
    assert out.shape == (o["height_px"], o["width_px"], 4)
    bx0, by0, bx1, by1 = _content_bbox(out)
    assert bx0 == 0 and by0 == 0 and bx1 == o["width_px"] and by1 == o["height_px"]
    assert rec.steps["sizing"][1]["trim"]["to_px"] == [x1 - x0, y1 - y0]
    assert o["valid"]
    with Image.open(tmp_path / rec.files["png"]) as im:
        assert abs(im.info["dpi"][0] - 300) < 0.6
        assert im.info.get("icc_profile")
    assert set(rec.steps) == {s for s, _ in pipeline.STEPS}


def test_black_outline_and_white_interior_survive(tmp_path):
    src = make_artwork(400)
    result, rec, out = run(src, tmp_path, upscale="off", target_width_in=2.0, ppi=200, trim=False)
    # 2" at 200 PPI = 400 px: kept as-is (no resampling)
    assert rec.steps["sizing"][1]["method"] == "keep"
    a = out[..., 3]
    ring = (src[..., 3] == 255) & (src[..., :3].sum(axis=2) == 0)
    # Jagged-edge smoothing anti-aliases the outermost pixel of the silhouette,
    # so judge the outline one pixel in from its edge.
    ring_core = ring & np.roll(ring, 1, 0) & np.roll(ring, -1, 0) & np.roll(ring, 1, 1) & np.roll(ring, -1, 1)
    # The black outline is still black and still opaque.
    assert (a[ring_core] == 255).mean() > 0.99
    assert (out[ring_core][:, :3].max(axis=1) < 40).mean() > 0.99
    # Smoothing never moves the edge: every originally solid pixel stays ≥ 50 %.
    assert (a[src[..., 3] == 255] >= 128).mean() > 0.999
    white = (src[..., :3].min(axis=2) == 255) & (src[..., 3] == 255)
    assert (out[white][:, :3].min(axis=1) > 240).mean() > 0.97
    # Silhouette preserved: transparency outside the artwork unchanged.
    outside = src[..., 3] == 0
    assert (a[outside] == 0).mean() > 0.99


def test_no_smoothing_keeps_pixels_exact(tmp_path):
    src = make_artwork(400)
    result, rec, out = run(src, tmp_path, upscale="off", target_width_in=2.0, ppi=200,
                           edge_smooth="off", sharpen="off", restore="off", trim=False)
    assert np.array_equal(out[..., 3], src[..., 3])
    solid = src[..., 3] == 255
    assert np.array_equal(out[solid][:, :3], src[solid][:, :3])


def test_explicit_box_keeps_aspect(tmp_path):
    rgba = make_artwork(400)[:, :300]                    # 300×400, portrait
    result, rec, out = run(rgba, tmp_path, upscale="off", target_width_in=6, target_height_in=6, trim=False)
    o = result["output"]
    assert o["height_px"] == 1800                        # fitted to height
    assert o["width_px"] == round(6 * 300 * 300 / 400)


def test_trim_makes_artwork_the_requested_size(tmp_path):
    # Artwork occupying only the middle of a large transparent canvas.
    src = np.zeros((1000, 1200, 4), np.uint8)
    src[300:700, 200:1000] = (20, 120, 220, 255)          # 800×400 design
    result, rec, out = run(src, tmp_path, upscale="off", target_width_in=8)
    assert out.shape[:2] == (1200, 2400)                  # 8" × 4" at 300 PPI
    assert _content_bbox(out) == (0, 0, 2400, 1200)
    # Height given instead: same rule.
    result, rec, out = run(src, tmp_path, name="h.png", upscale="off", target_height_in=2)
    assert out.shape[:2] == (600, 1200)
    # Turned off: the canvas, margins included, is what gets the size.
    result, rec, out = run(src, tmp_path, name="n.png", upscale="off", target_width_in=8, trim=False)
    assert out.shape[1] == 2400
    # Artwork is 2/3 of the canvas width; ±2px for the resampled soft edge.
    assert abs((_content_bbox(out)[2] - _content_bbox(out)[0]) - 1600) <= 4


def test_large_source_is_reduced_before_cleanup(tmp_path):
    # Light artwork on transparent pixels that store BLACK: a naive reduction
    # would average that black into the edge and leave a dark fringe.
    src = np.zeros((1200, 1200, 4), np.uint8)
    yy, xx = np.mgrid[0:1200, 0:1200]
    disc = (xx - 600) ** 2 + (yy - 600) ** 2 < 500 ** 2
    src[disc] = (215, 190, 40, 255)
    noise = np.random.default_rng(1).integers(0, 30, (1200, 1200, 3), dtype=np.uint8)
    src[..., :3] = np.where(disc[..., None], src[..., :3] + noise, 0)        # max 244: no uint8 wrap
    result, rec, out = run(src, tmp_path, target_width_in=1.0, ppi=300, trim=False)   # 1200 → 300
    assert out.shape[:2] == (300, 300)
    up = rec.steps["upscale"][1]
    assert up["engine"].startswith("Area averaging")
    a = out[..., 3]
    edge = (a > 40) & (a < 250)
    assert edge.any()
    # Edge pixels keep the artwork's colour, not black.
    assert out[edge][:, :3].mean(axis=0).min() > 30
    assert out[edge][:, 0].mean() > 200


def test_underbase_is_choked(tmp_path):
    result, rec, out = run(make_artwork(400), tmp_path, upscale="off", target_width_in=4)
    ub = np.asarray(Image.open(tmp_path / rec.files["underbase"]))
    assert ub.shape == out.shape[:2]
    assert (ub > 0).sum() < (out[..., 3] > 0).sum()      # smaller than the colour layer
    assert not ((ub > 0) & (out[..., 3] == 0)).any()     # never outside it


def test_tiff_export(tmp_path):
    result, rec, out = run(make_artwork(200), tmp_path, upscale="off", target_width_in=1, export_tiff=True)
    with Image.open(tmp_path / rec.files["tiff"]) as im:
        assert im.mode == "RGBA"
        assert np.array_equal(np.asarray(im)[..., 3], out[..., 3])
    assert result["output"]["validation"]["tiff"]["valid"]


def test_blockiness_detects_jpeg_not_grid_aligned_art(tmp_path):
    from app.imaging import load_image
    from app.inspection import inspect

    # Clean PNG whose shape edges sit on the 8px grid: must not read as JPEG.
    clean = inspect(*load_image(_save(make_artwork(400), tmp_path / "clean.png")))
    assert clean["compression"]["artifacts"] in ("none",)

    # A smooth gradient saved as a low-quality JPEG: blocking must be found.
    yy, xx = np.mgrid[0:400, 0:400]
    rgb = np.dstack([xx * 0.5 + 30, yy * 0.4 + 60, (xx + yy) * 0.25 + 20]).astype(np.uint8)
    path = tmp_path / "blocky.jpg"
    Image.fromarray(rgb, "RGB").save(path, "JPEG", quality=8)
    blocky = inspect(*load_image(path))
    assert blocky["compression"]["blockiness"] > 1.12


def test_lanczos_enlargement_leaves_no_ghost_ring(tmp_path):
    src = make_artwork(200)
    result, rec, out = run(src, tmp_path, upscale="off", target_width_in=2.0, ppi=300, trim=False)  # ×3
    content = (src[..., 3] > 0).astype(np.uint8)
    grown = np.zeros_like(content)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            grown |= np.roll(np.roll(content, dy, 0), dx, 1)
    far = np.asarray(Image.fromarray(grown * 255).resize(out.shape[1::-1], Image.Resampling.NEAREST)) == 0
    assert (out[..., 3][far] == 0).all()


def _save(rgba, path):
    Image.fromarray(rgba, "RGBA").save(path)
    return path


@pytest.mark.skipif(not upscale.status()["available"], reason="Real-ESRGAN weights not available")
def test_ai_upscale_preserves_artwork(tmp_path):
    src = make_artwork(256)
    result, rec, out = run(src, tmp_path, target_width_in=1024 / 300, ppi=300, trim=False)   # exactly ×4
    up = rec.steps["upscale"][1]
    assert up["engine"].startswith("Real-ESRGAN")
    small = np.asarray(Image.fromarray(out).resize((256, 256), Image.Resampling.BOX))
    ring = (src[..., 3] == 255) & (src[..., :3].sum(axis=2) == 0)
    inner_ring = ring & (np.roll(ring, 2, 0) & np.roll(ring, -2, 0) & np.roll(ring, 2, 1) & np.roll(ring, -2, 1))
    assert (small[inner_ring][:, :3].max(axis=1) < 60).mean() > 0.95
    # Away from the edge (resampling legitimately softens the boundary pixel),
    # transparent stays transparent: the network never invents opacity.
    content = (src[..., 3] > 0).astype(np.uint8)
    near = np.zeros_like(content)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            near |= np.roll(np.roll(content, dy, 0), dx, 1)
    far_outside = near == 0
    # ≤ 2/255 allows for the test's own box-downsampling blending neighbours.
    assert (small[..., 3][far_outside] <= 2).mean() > 0.999
