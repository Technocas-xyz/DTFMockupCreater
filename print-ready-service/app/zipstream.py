"""A ZIP of files on disk, written as it is sent.

PNGs do not compress further, so entries are stored. Each file's CRC is
worked out just before it is sent, which lets every local header carry the
real sizes and CRC (no data descriptors, which some unzip tools mishandle on
stored entries). ZIP64 fields are added only where a size or offset needs
them, so batches over 4 GB still open. The total length is known up front,
so the browser can show real download progress.
"""
import struct
import time
import zlib

CHUNK = 1 << 20
MARK = 0xFFFFFFFF       # "the real value is in the ZIP64 extra field"
LIMIT = 0xFFFFFFFF      # sizes/offsets from here up need ZIP64 (tests lower it)


def _dos_time(ts):
    t = time.localtime(ts)
    year = max(1980, t.tm_year)
    return (t.tm_hour << 11) | (t.tm_min << 5) | (t.tm_sec // 2), ((year - 1980) << 9) | (t.tm_mon << 5) | t.tm_mday


def _plan(entries):
    out, offset = [], 0
    for name, path in entries:
        st = path.stat()
        raw = name.encode("utf-8")
        size = st.st_size
        out.append({"name": raw, "path": path, "size": size, "offset": offset, "mtime": st.st_mtime})
        offset += 30 + len(raw) + (20 if size >= LIMIT else 0) + size
    return out, offset


def _central_needs64(e):
    return e["size"] >= LIMIT or e["offset"] >= LIMIT


def _needs_zip64(plan, cd_start, cd_size):
    return len(plan) >= 0xFFFF or cd_start >= LIMIT or cd_size >= LIMIT


def total_size(entries):
    plan, cd_start = _plan(entries)
    cd_size = sum(46 + len(e["name"]) + (28 if _central_needs64(e) else 0) for e in plan)
    return cd_start + cd_size + 22 + (76 if _needs_zip64(plan, cd_start, cd_size) else 0)


def stream(entries):
    """Yield the ZIP's bytes for [(name in the ZIP, Path)]."""
    plan, cd_start = _plan(entries)
    for e in plan:
        crc = 0
        with open(e["path"], "rb") as fh:
            while chunk := fh.read(CHUNK):
                crc = zlib.crc32(chunk, crc)
        e["crc"] = crc
        e["time"], e["date"] = _dos_time(e["mtime"])
        big = e["size"] >= LIMIT
        extra = struct.pack("<HHQQ", 1, 16, e["size"], e["size"]) if big else b""
        sz = MARK if big else e["size"]
        yield struct.pack("<I5H3I2H", 0x04034B50, 45 if big else 20, 0x0800, 0, e["time"], e["date"],
                          crc, sz, sz, len(e["name"]), len(extra)) + e["name"] + extra
        sent = 0
        with open(e["path"], "rb") as fh:
            while sent < e["size"] and (chunk := fh.read(min(CHUNK, e["size"] - sent))):
                sent += len(chunk)
                yield chunk
        if sent != e["size"]:
            raise IOError(f"{e['path'].name} changed while it was being sent")

    cd = bytearray()
    for e in plan:
        need = _central_needs64(e)
        extra = struct.pack("<HHQQQ", 1, 24, e["size"], e["size"], e["offset"]) if need else b""
        sz = MARK if need else e["size"]
        off = MARK if need else e["offset"]
        ver = 45 if need else 20
        cd += struct.pack("<I6H3I5H2I", 0x02014B50, ver, ver, 0x0800, 0, e["time"], e["date"], e["crc"],
                          sz, sz, len(e["name"]), len(extra), 0, 0, 0, 0, off) + e["name"] + extra
    yield bytes(cd)

    n, cd_size = len(plan), len(cd)
    if _needs_zip64(plan, cd_start, cd_size):
        yield struct.pack("<IQHHIIQQQQ", 0x06064B50, 44, 45, 45, 0, 0, n, n, cd_size, cd_start)
        yield struct.pack("<IIQI", 0x07064B50, 0, cd_start + cd_size, 1)
        yield struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 0xFFFF, 0xFFFF, MARK, MARK, 0)
    else:
        yield struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, n, n, cd_size, cd_start, 0)
