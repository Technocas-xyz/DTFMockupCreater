"""Environment configuration. Secrets come from the container environment only."""
import os
import re
import socket


def _int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


DATABASE_URL = os.environ.get("DATABASE_URL", "")
DB_SCHEMA = os.environ.get("DB_SCHEMA", "dtf")
OPENAI_API_KEY = os.environ.get("OPENAI_API_KEY", "").strip()
OPENAI_BASE_URL = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
DATA_DIR = os.environ.get("COLLAGE_DATA_DIR", "/data")
TICK_SECONDS = _int("COLLAGE_TICK_SECONDS", 5)
LOCK_SECONDS = _int("COLLAGE_LOCK_SECONDS", 300)
WORKER_ID = os.environ.get("COLLAGE_WORKER_ID") or f"{socket.gethostname()}-{os.getpid()}"

if not re.fullmatch(r"[a-z_][a-z0-9_]*", DB_SCHEMA):
    raise RuntimeError("DB_SCHEMA is invalid")
