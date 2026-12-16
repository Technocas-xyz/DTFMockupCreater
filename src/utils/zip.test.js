import { crc32 as nodeCrc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { crc32, zipBytes } from './zip';

const text = (s) => new TextEncoder().encode(s);

describe('crc32', () => {
  it('matches the standard check value', () => {
    expect(crc32(text('123456789'))).toBe(0xCBF43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
  });

  it('matches Node on binary data', () => {
    const bytes = new Uint8Array(100000).map((_, i) => (i * 31 + 7) & 255);
    if (typeof nodeCrc32 === 'function') expect(crc32(bytes)).toBe(nodeCrc32(bytes));
  });
});

// Read the archive back the way an unzip tool does: end record, central directory, local entries.
function readZip(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  expect(v.getUint32(eocd, true)).toBe(0x06054b50);
  const count = v.getUint16(eocd + 10, true);
  let at = v.getUint32(eocd + 16, true);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    expect(v.getUint32(at, true)).toBe(0x02014b50);
    const crc = v.getUint32(at + 16, true);
    const size = v.getUint32(at + 24, true);
    const nameLen = v.getUint16(at + 28, true);
    const local = v.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLen));
    expect(v.getUint32(local, true)).toBe(0x04034b50);
    const lNameLen = v.getUint16(local + 26, true);
    const start = local + 30 + lNameLen;
    out.push({ name, crc, size, data: bytes.subarray(start, start + size) });
    at += 46 + nameLen;
  }
  return out;
}

describe('zip', () => {
  it('stores every file so it reads back unchanged', () => {
    const a = new Uint8Array(70000).map((_, i) => (i * 13) & 255);
    const b = text('hello');
    const entries = readZip(zipBytes([{ name: 'Hoodie-L.png', data: a }, { name: 'Größe-é.png', data: b }]));
    expect(entries.map((e) => e.name)).toEqual(['Hoodie-L.png', 'Größe-é.png']);
    expect(entries[0].size).toBe(70000);
    expect(Array.from(entries[0].data)).toEqual(Array.from(a));
    expect(new TextDecoder().decode(entries[1].data)).toBe('hello');
    for (const e of entries) expect(crc32(e.data)).toBe(e.crc);
  });

  it('writes a valid empty archive', () => {
    const bytes = zipBytes([]);
    expect(bytes.length).toBe(22);
    expect(new DataView(bytes.buffer).getUint32(0, true)).toBe(0x06054b50);
  });
});
