"""DTG: the same print-ready file, brought under a file-size limit with as
little loss as needed (lossless first, then 8-bit palette like Photoshop's
"Smaller File (8-bit)"). DTF stays exactly as it was."""
import os
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
os.environ.setdefault("MODEL_DIR", str(Path(__file__).parent / "_no_models"))

from app import export, pipeline  # noqa: E402
from app.imaging import srgb_profile_bytes  # noqa: E402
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


def make_artwork(size=400):
    """A red disc with a black outline and a white square, on transparency."""
    rgba = np.zeros((size, size, 4), np.uint8)
    yy, xx = np.mgrid[0:size, 0:size]
    c = size / 2
    r = (xx - c) ** 2 + (yy - c) ** 2
    rgba[r <= (size * 0.34) ** 2] = (230, 40, 60, 255)
    rgba[(r <= (size * 0.4) ** 2) & (r > (size * 0.34) ** 2)] = (0, 0, 0, 255)
    rgba[(abs(xx - c) < size * 0.1) & (abs(yy - c) < size * 0.1)] = (255, 255, 255, 255)
    return rgba


def _photo_like(w=900, h=700, seed=3):
    """Smooth colour with fine grain and soft edges: compresses badly losslessly."""
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    rgb = np.dstack([128 + 100 * np.sin(xx / 57), 128 + 100 * np.cos(yy / 43), 128 + 80 * np.sin((xx + yy) / 91)])
    rgb = np.clip(rgb + rng.normal(0, 6, rgb.shape), 0, 255).astype(np.uint8)
    r = np.hypot(xx - w / 2, yy - h / 2)
    alpha = np.clip((min(w, h) * 0.45 - r) * 8, 0, 255).astype(np.uint8)   # soft round edge
    return np.dstack([rgb, alpha])


def _sizes(rgba, tmp_path):
    img = Image.fromarray(rgba, "RGBA")
    out = {}
    for level in (4, 9):
        p = tmp_path / f"l{level}.png"
        img.save(p, "PNG", dpi=(300, 300), icc_profile=srgb_profile_bytes(), compress_level=level)
        out[level] = p.stat().st_size
    return out


def _fit(rgba, tmp_path, limit_mb):
    img = Image.fromarray(rgba, "RGBA")
    path = tmp_path / "out.png"
    img.save(path, "PNG", dpi=(300, 300), icc_profile=srgb_profile_bytes(), compress_level=4)
    first = export._validate(path, rgba, 300, "png")
    v, rep = export.fit_dtg(img, rgba, path, 300, srgb_profile_bytes(), limit_mb, first)
    return path, v, rep


def test_under_the_limit_is_left_alone(tmp_path):
    rgba = _photo_like()
    path, v, rep = _fit(rgba, tmp_path, 500)
    assert rep["method"] == "none" and rep["under_limit"] and not rep["steps"]
    assert v["valid"] and v["mode"] == "RGBA"
    assert np.array_equal(np.asarray(Image.open(path)), rgba)


def test_lossless_step_keeps_every_pixel(tmp_path):
    rgba = _photo_like()
    s = _sizes(rgba, tmp_path)
    assert s[9] < s[4]
    limit_mb = (s[9] + 64) / 1048576                       # level 9 fits, level 4 does not
    path, v, rep = _fit(rgba, tmp_path, limit_mb)
    assert rep["method"] == "lossless" and rep["under_limit"]
    assert v["valid"] and path.stat().st_size <= limit_mb * 1048576
    assert np.array_equal(np.asarray(Image.open(path)), rgba)


def test_8bit_step_is_a_palette_png_with_transparency_same_size_and_ppi(tmp_path):
    rgba = _photo_like()
    s = _sizes(rgba, tmp_path)
    limit_mb = (s[9] * 0.6) / 1048576                      # forces the palette step
    path, v, rep = _fit(rgba, tmp_path, limit_mb)
    assert rep["method"] == "8-bit" and [x["step"].split(",")[0] for x in rep["steps"]] == ["Maximum lossless compression", "8-bit palette"]
    assert rep["under_limit"] and path.stat().st_size < s[9] * 0.6
    with Image.open(path) as im:
        assert im.mode == "P" and "transparency" in im.info
        assert im.size == (rgba.shape[1], rgba.shape[0])
        assert abs(im.info["dpi"][0] - 300) < 0.6 and im.info.get("icc_profile")
        back = np.asarray(im.convert("RGBA"))
    assert v["valid"] and all(v["checks"].values())
    # Transparent stays transparent, solid stays exactly solid, soft edges stay soft.
    assert (back[rgba[..., 3] == 0, 3] == 0).all()
    assert (back[rgba[..., 3] == 255, 3] == 255).all()
    soft = (rgba[..., 3] > 0) & (rgba[..., 3] < 255)
    assert soft.any() and ((back[soft, 3] > 0) & (back[soft, 3] < 255)).all()
    assert np.abs(back[soft, 3].astype(int) - rgba[soft, 3]).mean() < 6
    # The kind of loss Photoshop's 8-bit export makes on a grainy photo.
    assert v["difference"]["psnr_db"] > 22
    assert v["difference"]["colour_mean"] < 14


def test_8bit_of_fully_opaque_and_hard_edged_art(tmp_path):
    # No transparency at all.
    rgba = _photo_like()
    rgba[..., 3] = 255
    pal, trns, _ = export._quantize(rgba)
    p = tmp_path / "opaque.png"
    pal.save(p, "PNG", transparency=trns)
    back = np.asarray(Image.open(p).convert("RGBA"))
    assert (back[..., 3] == 255).all()
    # A grainy photo is the hardest case for 256 colours (as in Photoshop's 8-bit).
    mse = ((back[..., :3].astype(float) - rgba[..., :3]) ** 2).mean()
    assert 10 * np.log10(255 ** 2 / mse) > 22
    # Hard edges only (logo-like art): exact colours where there are few of them.
    art = make_artwork(300)
    pal, trns, _ = export._quantize(art)
    p = tmp_path / "logo.png"
    pal.save(p, "PNG", transparency=trns)
    assert np.array_equal(np.asarray(Image.open(p).convert("RGBA")), art)


def test_pipeline_dtg_reports_and_warns_only_when_still_too_big(tmp_path):
    src = tmp_path / "art.png"
    Image.fromarray(make_artwork(400), "RGBA").save(src)

    rec = Recorder()
    dtf = pipeline.run(tmp_path, src, Options(upscale="off"), "art.png", rec)["output"]
    dtf_pixels = np.asarray(Image.open(tmp_path / rec.files["png"]))
    assert dtf["output_type"] == "dtf" and dtf["file_size"] is None
    assert "size_reduction" not in dtf["validation"]["png"]

    d2 = tmp_path / "dtg"; d2.mkdir()
    rec2 = Recorder()
    res = pipeline.run(d2, src, Options(upscale="off", output_type="dtg", max_file_mb=10), "art.png", rec2)
    out = res["output"]
    assert out["output_type"] == "dtg" and out["valid"]
    assert out["file_size"]["method"] == "none" and out["file_size"]["under_limit"]
    # A small DTG file is the very same file as DTF.
    assert np.array_equal(np.asarray(Image.open(d2 / rec2.files["png"])), dtf_pixels)
    assert not any("DTG file" in w for w in res["warnings"])


def test_options_bounds():
    assert Options().output_type == "dtf" and Options().max_file_mb == 10
    for bad in ({"output_type": "screen"}, {"max_file_mb": 0}, {"max_file_mb": 900}):
        try:
            Options(**bad)
            raise AssertionError(f"accepted {bad}")
        except ValueError:
            pass
