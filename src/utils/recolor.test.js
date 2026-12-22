import { describe, expect, it } from 'vitest';
import {
  colorDistance, estimateBaseColor, hexToRgb, nearestColor, normalizeHex, recolorRGBA, rgbToHex,
} from './recolor';

// A garment-like strip: flat cloth in `base`, plus a fold (darker) and a highlight (lighter).
function cloth(base, factors = [1, 1, 0.6, 1.25, 1], alpha = 255) {
  const out = new Uint8ClampedArray(factors.length * 4);
  factors.forEach((f, p) => {
    out.set([base[0] * f, base[1] * f, base[2] * f, alpha], p * 4);
  });
  return out;
}
const px = (a, p) => [a[p * 4], a[p * 4 + 1], a[p * 4 + 2], a[p * 4 + 3]];

describe('hex and colour helpers', () => {
  it('normalises hex in the forms people type', () => {
    expect(['#ABC', 'abc', '#AABBCC', ' 1a2b3c ', '#12345', 'zzz', '', null].map(normalizeHex))
      .toEqual(['#aabbcc', '#aabbcc', '#aabbcc', '#1a2b3c', null, null, null, null]);
    expect(hexToRgb('#fffefa')).toEqual([255, 254, 250]);
    expect(rgbToHex([255, 254.4, -3])).toBe('#fffe00');
  });

  it('judges colour distance and finds the nearest brand colour', () => {
    expect(colorDistance([255, 255, 255], [255, 255, 255])).toBe(0);
    expect(colorDistance([255, 255, 255], [250, 250, 250])).toBeLessThan(3);
    expect(colorDistance([0, 0, 0], [255, 255, 255])).toBeGreaterThan(90);
    const list = [{ name: 'Navy', hex: '#1a2330' }, { name: 'Royal', hex: '#175ac7' }, { name: 'White', hex: '#fffefa' }, { name: 'Bad', hex: 'nope' }];
    expect(nearestColor([30, 40, 55], list).color.name).toBe('Navy');
    expect(nearestColor([250, 250, 250], list).color.name).toBe('White');
    expect(nearestColor([1, 2, 3], [])).toBeNull();
  });
});

describe('the garment colour', () => {
  it('is the median of the solid pixels, ignoring folds, a print, and transparent margins', () => {
    const base = [200, 200, 205];
    const flat = cloth(base, Array(80).fill(1));
    const folds = cloth(base, Array(12).fill(0.7));
    const print = cloth([220, 30, 30], Array(8).fill(1));
    const clear = new Uint8ClampedArray(40 * 4);                       // transparent: ignored
    const all = new Uint8ClampedArray([...flat, ...folds, ...print, ...clear]);
    expect(estimateBaseColor(all)).toEqual(base);
    expect(estimateBaseColor(clear)).toBeNull();
  });
});

describe('recolouring', () => {
  it('turns flat cloth into exactly the brand colour', () => {
    const base = [196, 192, 190];                                       // Sport Grey, as photographed
    const src = cloth(base);
    const out = recolorRGBA(src, new Uint8ClampedArray(src.length), base, [0x17, 0x5a, 0xc7]);
    expect(px(out, 0)).toEqual([0x17, 0x5a, 0xc7, 255]);
    expect(px(out, 1)).toEqual([0x17, 0x5a, 0xc7, 255]);
    expect(px(out, 4)).toEqual([0x17, 0x5a, 0xc7, 255]);
  });

  it('keeps the shading: folds darker, highlights lighter, in order', () => {
    const base = [196, 192, 190];
    const out = recolorRGBA(cloth(base), new Uint8ClampedArray(20), base, [0x17, 0x5a, 0xc7]);
    const lum = (p) => 0.2126 * out[p * 4] + 0.7152 * out[p * 4 + 1] + 0.0722 * out[p * 4 + 2];
    expect(lum(2)).toBeLessThan(lum(0));                                // fold
    expect(lum(3)).toBeGreaterThan(lum(0));                             // highlight
    // The fold is as much darker as it was on the original (about 0.6 of flat cloth).
    expect(lum(2) / lum(0)).toBeGreaterThan(0.5);
    expect(lum(2) / lum(0)).toBeLessThan(0.7);
    // Hue is kept: the fold is still blue.
    expect(out[2 * 4 + 2]).toBeGreaterThan(out[2 * 4]);
  });

  it('never touches alpha, and leaves transparent pixels exactly as they were', () => {
    const base = [120, 120, 120];
    const src = new Uint8ClampedArray([120, 120, 120, 255, 77, 88, 99, 0, 120, 120, 120, 128]);
    const out = recolorRGBA(src, new Uint8ClampedArray(12), base, [255, 0, 0]);
    expect([out[3], out[7], out[11]]).toEqual([255, 0, 128]);
    expect(px(out, 1)).toEqual([77, 88, 99, 0]);
    expect(px(out, 0).slice(0, 3)).toEqual([255, 0, 0]);
  });

  it('works in place, with the same result', () => {
    const base = [230, 230, 230];
    const a = cloth(base);
    const b = a.slice();
    const separate = recolorRGBA(a, new Uint8ClampedArray(a.length), base, [27, 58, 35]);
    const inPlace = recolorRGBA(b, b, base, [27, 58, 35]);
    expect(Array.from(inPlace)).toEqual(Array.from(separate));
  });

  it('white target stays white (no overflow); a black target stays black with only a hint of sheen', () => {
    const base = [120, 120, 120];                                       // mid grey: highlights have room to be bright
    const src = cloth(base, [1, 1.6, 0.5, 2, 1]);
    const white = recolorRGBA(src, new Uint8ClampedArray(src.length), base, [255, 255, 255]);
    expect(px(white, 0).slice(0, 3)).toEqual([255, 255, 255]);
    expect(px(white, 3).slice(0, 3)).toEqual([255, 255, 255]);          // a highlight cannot go above white
    expect(px(white, 2)[0]).toBeLessThan(200);                           // a deep shadow is still visible
    const black = recolorRGBA(src, new Uint8ClampedArray(src.length), base, [0, 0, 0]);
    expect(px(black, 0).slice(0, 3)).toEqual([0, 0, 0]);
    expect(Math.max(...px(black, 3).slice(0, 3))).toBeGreaterThan(0);   // some sheen
    expect(Math.max(...px(black, 3).slice(0, 3))).toBeLessThan(40);     // but not grey
  });

  it('lightens a dark garment photo without blowing out or going flat', () => {
    const base = [26, 35, 48];                                          // Navy
    const src = cloth(base, [1, 1, 0.55, 1.5, 1]);
    const out = recolorRGBA(src, new Uint8ClampedArray(src.length), base, [233, 218, 205]);
    expect(px(out, 0).slice(0, 3)).toEqual([233, 218, 205]);
    expect(px(out, 2)[0]).toBeLessThan(px(out, 0)[0] - 20);             // folds survive
    expect(px(out, 3)[0]).toBeGreaterThanOrEqual(px(out, 0)[0]);
    expect(px(out, 3)[0]).toBeLessThanOrEqual(255);
  });

  it('an unchanged colour gives back the same pixels (within rounding)', () => {
    const base = [60, 120, 200];
    const src = cloth(base, [1, 0.8, 1.1]);
    const out = recolorRGBA(src, new Uint8ClampedArray(src.length), base, base);
    for (let p = 0; p < 3; p += 1) for (let c = 0; c < 3; c += 1) expect(Math.abs(out[p * 4 + c] - src[p * 4 + c])).toBeLessThanOrEqual(8);
    expect(px(out, 0)).toEqual(px(src, 0));
  });
});
