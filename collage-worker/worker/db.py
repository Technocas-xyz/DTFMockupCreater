"""Short-lived PostgreSQL transactions in the shared schema."""
from contextlib import contextmanager

import psycopg
from psycopg.rows import dict_row

from . import config


@contextmanager
def tx():
    """One transaction: commits on success, rolls back on any exception."""
    if not config.DATABASE_URL:
        raise RuntimeError("DATABASE_URL is not configured")
    with psycopg.connect(
        config.DATABASE_URL,
        row_factory=dict_row,
        options=f"-c search_path={config.DB_SCHEMA},public",
        connect_timeout=10,
    ) as conn:
        with conn.cursor() as cur:
            yield cur


def load_settings(cur) -> dict:
    cur.execute("SELECT key, value FROM ai_settings")
    return {r["key"]: r["value"] for r in cur.fetchall()}
