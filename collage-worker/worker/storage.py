"""Gallery storage provider.

Files live under one root on the shared collage-data volume, addressed by a
relative path that is also what ai_files.rel_path stores. A file is never
overwritten: writing the same bytes again is a no-op, different bytes is an error.
A Nextcloud provider can implement the same two methods later without touching callers.
"""
from __future__ import annotations

import hashlib
import os
from pathlib import Path

from . import config


class LocalStorage:
    def __init__(self, root: str | None = None):
        self.root = Path(root or Path(config.DATA_DIR) / "gallery").resolve()

    def path(self, rel: str) -> Path:
        p = (self.root / rel).resolve()
        if self.root not in p.parents:
            raise ValueError(f"Path escapes the gallery: {rel}")
        return p

    def put(self, rel: str, data: bytes) -> tuple[str, int]:
        """Store bytes, return (sha256, size). Never replaces different content."""
        sha = hashlib.sha256(data).hexdigest()
        dest = self.path(rel)
        if dest.exists():
            if hashlib.sha256(dest.read_bytes()).hexdigest() == sha:
                return sha, len(data)
            raise FileExistsError(f"{rel} already exists with different content")
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(dest.name + ".part")
        with open(tmp, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, dest)
        return sha, len(data)

    def read(self, rel: str) -> bytes:
        return self.path(rel).read_bytes()
