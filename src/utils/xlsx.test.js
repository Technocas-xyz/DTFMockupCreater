import { describe, expect, it } from 'vitest';
import { readCsv, readXlsx, writeXlsx } from './xlsx';
import { crc32 } from './zip';

const enc = new TextEncoder();

async function deflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// A ZIP with deflated entries, the way Excel itself writes .xlsx files.
async function deflatedZip(files) {
  const parts = []; const central = []; let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = enc.encode(text); const data = await deflateRaw(raw); const n = enc.encode(name);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(8, 8, true);
    h.setUint32(14, crc32(raw), true); h.setUint32(18, data.length, true); h.setUint32(22, raw.length, true);
    h.setUint16(26, n.length, true);
    parts.push(new Uint8Array(h.buffer), n, data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(10, 8, true); c.setUint32(16, crc32(raw), true);
    c.setUint32(20, data.length, true); c.setUint32(24, raw.length, true); c.setUint16(28, n.length, true);
    c.setUint32(42, offset, true);
    central.push(new Uint8Array(c.buffer), n);
    offset += 30 + n.length + data.length;
  }
  const size = central.reduce((s, p) => s + p.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, Object.keys(files).length, true); e.setUint16(10, Object.keys(files).length, true);
  e.setUint32(12, size, true); e.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(e.buffer)];
  const out = new Uint8Array(all.reduce((s, p) => s + p.length, 0));
  let at = 0; for (const p of all) { out.set(p, at); at += p.length; }
  return out;
}

describe('xlsx', () => {
  it('reads back what it writes: text, numbers, gaps, special characters', async () => {
    const rows = [['Garment', 'Size', 'Length (in)', 'Width (in)'], ['T-Shirt', 'L', 30, 38.31], ['Kids & "Youth" <tee>', 'YM', 23.5, ''], [], ['', 'XL', 31, 41.07]];
    const back = await readXlsx(writeXlsx(rows, { sheetName: 'Sizes', colWidths: [14, 8] }));
    expect(back).toEqual([rows[0], rows[1], ['Kids & "Youth" <tee>', 'YM', 23.5], [], ['', 'XL', 31, 41.07]]);
  });

  it('reads an Excel-style file: deflated, shared strings, a renamed sheet path', async () => {
    const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const bytes = await deflatedZip({
      'xl/workbook.xml': `<workbook xmlns="${ns}" xmlns:r="r"><sheets><sheet name="Chart" sheetId="3" r:id="rId7"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId2" Target="styles.xml"/><Relationship Id="rId7" Type="ws" Target="/xl/worksheets/mysheet.xml"/></Relationships>',
      'xl/sharedStrings.xml': `<sst xmlns="${ns}"><si><t>Size</t></si><si><r><t>Len</t></r><r><t xml:space="preserve">gth</t></r></si><si><t>Small &amp; up</t></si></sst>`,
      'xl/worksheets/mysheet.xml': `<worksheet xmlns="${ns}"><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>
        <row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3" t="str"><v>x</v></c><c r="C3"><v>28.5</v></c><c r="D3" t="b"><v>1</v></c></row>
      </sheetData></worksheet>`,
    });
    expect(await readXlsx(bytes)).toEqual([['Size', '', 'Length'], [], ['Small & up', 'x', 28.5, true]]);
  });

  it('says what to do with a file that is not .xlsx', async () => {
    await expect(readXlsx(enc.encode('just some text, not a zip'))).rejects.toThrow(/xlsx/);
  });

  it('reads CSV with quotes, commas or semicolons', () => {
    expect(readCsv('\uFEFFGarment,Size,Length\r\n"Tee, cotton",L,"30"\nHoodie,XL,34.18\n')).toEqual([
      ['Garment', 'Size', 'Length'], ['Tee, cotton', 'L', '30'], ['Hoodie', 'XL', '34.18'],
    ]);
    expect(readCsv('Size;Length\nM;29,5')).toEqual([['Size', 'Length'], ['M', '29,5']]);
  });
});
