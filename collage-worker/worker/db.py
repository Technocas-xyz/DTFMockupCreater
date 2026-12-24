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


# Columns and tables the worker relies on that were added after the first release.
# api/collage/schema.php adds them too, but only when the studio page is opened with
# the new app image; the worker must not fail because that has not happened yet.
# Every statement is idempotent. The base tables are still created by schema.php.
_UPGRADES = [
    "CREATE SEQUENCE IF NOT EXISTS ai_batch_seq START 1",
    """CREATE TABLE IF NOT EXISTS ai_batches (
        id BIGSERIAL PRIMARY KEY,
        code VARCHAR(20) NOT NULL UNIQUE DEFAULT ('BAT-' || lpad(nextval('ai_batch_seq')::text, 6, '0')),
        idempotency_key VARCHAR(120) NOT NULL UNIQUE,
        kind VARCHAR(20) NOT NULL DEFAULT 'sunburst',
        model VARCHAR(120) NOT NULL,
        endpoint VARCHAR(60) NOT NULL,
        state VARCHAR(20) NOT NULL DEFAULT 'Preparing'
            CHECK (state IN ('Preparing','Submitting','Submitted','Completed','Failed','Manual Review')),
        submission_state VARCHAR(20) NOT NULL DEFAULT 'preparing'
            CHECK (submission_state IN ('preparing','submitting','uncertain','submitted')),
        openai_batch_id VARCHAR(80) NULL, openai_file_id VARCHAR(80) NULL, output_file_id VARCHAR(80) NULL,
        error_file_id VARCHAR(80) NULL, openai_status VARCHAR(30) NULL, input_rel_path TEXT NULL,
        request_count INTEGER NOT NULL DEFAULT 0, completed_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0, checks INTEGER NOT NULL DEFAULT 0,
        next_poll_at TIMESTAMPTZ NULL, submitted_at TIMESTAMPTZ NULL, completed_at TIMESTAMPTZ NULL,
        last_error TEXT NULL, is_test BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())""",
    "ALTER TABLE ai_jobs ADD COLUMN IF NOT EXISTS batch_id BIGINT NULL REFERENCES ai_batches(id) ON DELETE SET NULL",
    "ALTER TABLE ai_plans ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}'::jsonb",
    "ALTER TABLE ai_plans ADD COLUMN IF NOT EXISTS rejected_reason TEXT NULL",
    "ALTER TABLE ai_artworks ADD COLUMN IF NOT EXISTS brief JSONB NOT NULL DEFAULT '{}'::jsonb",
    "ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS tool_calls INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS text_cached_tokens BIGINT NOT NULL DEFAULT 0",
    "ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS text_out_tokens BIGINT NOT NULL DEFAULT 0",
    "ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS priced BOOLEAN NOT NULL DEFAULT TRUE",
    "ALTER TABLE ai_files ADD COLUMN IF NOT EXISTS meta JSONB NULL",
]


def ensure_schema() -> bool:
    """Apply _UPGRADES. Returns False when the base tables do not exist yet (studio never opened)."""
    with tx() as cur:
        cur.execute("SELECT to_regclass('ai_jobs') IS NOT NULL AS ok")
        if not cur.fetchone()["ok"]:
            return False
    for stmt in _UPGRADES:
        try:
            with tx() as cur:
                cur.execute(stmt)
        except psycopg.errors.DuplicateColumn:
            pass  # added at the same moment by the app; that is fine
        except psycopg.errors.DuplicateTable:
            pass
    return True


def load_settings(cur) -> dict:
    cur.execute("SELECT key, value FROM ai_settings")
    return {r["key"]: r["value"] for r in cur.fetchall()}
