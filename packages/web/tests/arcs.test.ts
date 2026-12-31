import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { arcAt, band, isShort, pitchFor, share, tables, widePitchFor } from "../src/lib/shape";
import { areaOf, levelOf, linearRgb, onLight, toneOf } from "../src/lib/tone";

it("keeps every share within one arc", () => {
  expect([43, undefined, 130, -2].map(share)).toEqual([0.43, 0, 1, 0]);
});
it("leaves about half of the radius open for the sentence", () => {
  for (let n = 1; n <= 12; n++) {
    const hole = 1 - (n - 1) * pitchFor(n) - (band * pitchFor(n)) / 2;
    expect(hole).toBeGreaterThan(0.44);
  }
});
it("fills the middle on a phone, and leaves the innermost arc a bend", () => {
  for (let n = 1; n <= 12; n++) {
    const p = widePitchFor(n);
    expect(p).toBeGreaterThan(pitchFor(n));
    // Its inner edge stays clear of the centre.
    expect(1 - (n - 1) * p - (band * p) / 2).toBeGreaterThan(0.1);
  }
});
it("puts the number ahead of the mark only where the arc is too short for it", () => {
  const p = widePitchFor(7);
  expect([0, 0.03, 0.09, 0.5].map((v) => isShort(v, 0, p))).toEqual([true, true, false, false]);
  expect([0.09, 0.3, 0.5].map((v) => isShort(v, 6, p))).toEqual([true, true, false]);
});
it("finds the arc under the pointer", () => {
  const p = pitchFor(7);
  const at = (x: number, y: number) => arcAt(x, y, 400, p, 7);
  expect(at(0, -400)).toBe(0);
  expect(at(-400 * (1 - 3 * p), 0)).toBe(3);
  expect(at(400 * (1 - 6 * p) * Math.SQRT1_2, -400 * (1 - 6 * p) * Math.SQRT1_2)).toBe(6);
  expect(at(0, 0)).toBe(-1);
  expect(at(0, -460)).toBe(-1);
  expect(at(0, 400)).toBe(-1);
  expect(arcAt(0, -400, 400, pitchFor(0), 0)).toBe(-1);
});
it("gives known services their own colour and any other one a stable colour", () => {
  const known = ["claude", "codex", "antigravity", "glm-cn", "commandcode", "kimi", "grok"];
  expect(new Set(known.map((s) => toneOf(s).join())).size).toBe(7);
  expect(toneOf("something-new")).toBe(toneOf("something-new"));
  expect(toneOf("claude", true)).toEqual(toneOf("grok", true));
});
it("stays inside the colours a screen can show, on both grounds", () => {
  for (const service of ["claude", "codex", "antigravity", "glm-cn", "commandcode", "kimi", "grok"])
    for (const c of [
      toneOf(service),
      onLight(toneOf(service)),
      ...areaOf(toneOf(service), true),
      ...areaOf(toneOf(service), false),
    ].flatMap(linearRgb)) {
      expect(c).toBeGreaterThan(-0.04);
      expect(c).toBeLessThan(1.06);
    }
  expect(linearRgb([1, 0, 0])[0]).toBeCloseTo(1, 3);
});

it("gives a level only to what needs attention, by the number that is shown", () => {
  expect([100, 29.5, 29.4, 14.5, 14.4, 0].map(levelOf)).toEqual([
    ...["fine", "fine", "less", "less", "low", "low"],
  ]);
});
it("keeps large type legible from its top to its foot", () => {
  const read = (file: string) =>
    readFileSync(new URL(`../src/app/${file}.css`, import.meta.url), "utf8");
  const light = (hex: string) =>
    [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
      const c = parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16) / 255;
      return sum + weight * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    }, 0);
  const contrast = (a: string, b: string) => {
    const [x, y] = [light(a), light(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const full = (hex: string) => (hex.length === 4 ? hex.replace(/[^#]/g, "$&$&") : hex);
  const pairs = [
    ...(read("globals") + read("usage")).matchAll(/--(high|low): light-dark\((#\w+), (#\w+)\)/g),
  ];
  // Ink, the two levels, and the measures that are not in the picture.
  expect(pairs.length).toBe(8);
  for (const [, end, onPaper, inDark] of pairs) {
    // Small type has the colour of the foot.
    const least = end === "low" ? 4.5 : 3;
    expect(contrast(full(onPaper), "#f4f4f6")).toBeGreaterThan(least);
    expect(contrast(full(inDark), "#2e2d32")).toBeGreaterThan(least);
  }
});
it("puts the balances side by side in as few rows as four columns allow", () => {
  expect(tables([5, 2])).toEqual([3, 1]);
  expect(tables([5, 2, 2])).toEqual([2, 1, 1]);
  expect(tables([2])).toEqual([2]);
  expect(tables([9])).toEqual([3]);
  expect(tables([1, 1, 1, 1, 1])).toEqual([1, 1, 1, 1, 1]);
  expect(tables([])).toEqual([]);
});
