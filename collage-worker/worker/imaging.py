"""Image inspection and thumbnails (Pillow)."""
from __future__ import annotations

import io

from PIL import Image


def inspect(data: bytes) -> tuple[int, int, str]:
    """(width, height, format). Raises ValueError when the bytes are not a readable image."""
    try:
        with Image.open(io.BytesIO(data)) as im:
            im.verify()
        with Image.open(io.BytesIO(data)) as im:
            im.load()
            return im.width, im.height, (im.format or "").upper()
    except Exception as exc:
        raise ValueError(f"Not a readable image: {exc}") from exc


def thumbnail(data: bytes, max_edge: int = 512) -> bytes:
    """WebP preview no larger than max_edge on its long side. The source is not modified."""
    with Image.open(io.BytesIO(data)) as im:
        im = im.convert("RGBA" if im.mode in ("RGBA", "LA", "P") else "RGB")
        im.thumbnail((max_edge, max_edge), Image.LANCZOS)
        out = io.BytesIO()
        im.save(out, "WEBP", quality=82, method=4)
        return out.getvalue()
