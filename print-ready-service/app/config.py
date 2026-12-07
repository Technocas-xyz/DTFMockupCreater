"""Service configuration, read once from the environment.

Every limit here exists because this service runs on a CPU-only host: the
numbers bound how much memory and time a single job can take.
"""
import os
from pathlib import Path


def _float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


def _int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


DATA_DIR = Path(os.environ.get("DATA_DIR", "/data")) / "jobs"
MODEL_DIR = Path(os.environ.get("MODEL_DIR", "/app/models"))
PROFILE_DIR = Path(os.environ.get("PROFILE_DIR", "/app/profiles"))

# Shared secret expected in X-Print-Ready-Token. The service is only reachable
# on the internal Docker network; the token is a second lock, not the only one.
TOKEN = os.environ.get("PRINT_READY_TOKEN", "").strip()

MAX_UPLOAD_MB = _int("MAX_UPLOAD_MB", 300)
MAX_INPUT_MP = _float("MAX_INPUT_MP", 120)      # source pixels (megapixels)
MAX_OUTPUT_MP = _float("MAX_OUTPUT_MP", 150)    # final print pixels
# Real-ESRGAN cost grows with the *input* size. Above this the AI step is
# skipped in favour of Lanczos, because it would take far too long on CPU.
AI_MAX_INPUT_MP = _float("AI_MAX_INPUT_MP", 4)
SWINIR_MAX_INPUT_MP = _float("SWINIR_MAX_INPUT_MP", 1)
TILE_SIZE = _int("TILE_SIZE", 256)
TILE_PAD = _int("TILE_PAD", 16)
TORCH_THREADS = _int("TORCH_THREADS", 0)        # 0 = all cores
JOB_TTL_HOURS = _float("JOB_TTL_HOURS", 24)
MAX_QUEUED_JOBS = _int("MAX_QUEUED_JOBS", 10)

DEFAULT_WIDTH_IN = 10.75
DEFAULT_PPI = 300.0
PREVIEW_MAX_SIDE = 1600

REALESRGAN_MODEL = MODEL_DIR / "realesr-general-x4v3.pth"
REALESRGAN_WDN_MODEL = MODEL_DIR / "realesr-general-wdn-x4v3.pth"
SWINIR_CAR_MODEL = MODEL_DIR / "swinir-color-jpeg-car.pth"
