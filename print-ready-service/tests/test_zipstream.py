"""The streamed ZIP must open with standard tools, byte for byte, and its
announced length must be exact (the browser uses it for progress)."""
import io
import os
import zipfile

from app import zipstream


def _files(tmp_path):
    out = []
    for i, size in enumerate((0, 1, 70_000, 3 * zipstream.CHUNK + 17)):
        p = tmp_path / f"{i}.bin"
        p.write_bytes(os.urandom(size))
        out.append((f"Fïle {i}.png", p))
    return out


def _check(entries):
    data = b"".join(zipstream.stream(entries))
    assert len(data) == zipstream.total_size(entries)
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        assert z.testzip() is None
        assert z.namelist() == [n for n, _ in entries]
        for name, path in entries:
            assert z.read(name) == path.read_bytes()
            assert z.getinfo(name).compress_type == zipfile.ZIP_STORED
    return data


def test_small_zip(tmp_path):
    data = _check(_files(tmp_path))
    assert b"PK\x06\x06" not in data[-200:]          # no ZIP64 records when none are needed


def test_zip64_fields(tmp_path, monkeypatch):
    # Pretend 4 GB is 50 KB: sizes, offsets and the directory all take the ZIP64 path.
    monkeypatch.setattr(zipstream, "LIMIT", 50_000)
    data = _check(_files(tmp_path))
    assert b"PK\x06\x06" in data[-200:] and b"PK\x06\x07" in data[-200:]


def test_empty_list():
    data = b"".join(zipstream.stream([]))
    assert len(data) == zipstream.total_size([]) == 22
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        assert z.namelist() == []
