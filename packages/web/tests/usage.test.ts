import { expect, it } from "vitest";
import { bandAt, columns, dates, levels, marks, smooth, stack, stretch } from "../src/lib/flow";
import type { TokenSlot, TokenTotals } from "../src/lib/types";
import { bandsOf, cached, compact, reading, usd } from "../src/lib/usage";

const slot = (tokens: Record<string, number>, at = "2026-12-30T00:00:00.000Z"): TokenSlot => ({
  at,
  tokens,
  equivalent: Object.fromEntries(Object.entries(tokens).map(([k, n]) => [k, n / 2])),
  calls: Object.fromEntries(Object.keys(tokens).map((k) => [k, 1])),
});

it("distinguishes API estimates from token counts", () => {
  expect(usd(0.003)).toBe("<$0.01");
  expect(usd(1223.3)).toBe("$1,223.30");
  expect(["", ...[0, 999, 1000, 1_320_000_000, 33_712_000_000].map(compact)]).toEqual([
    "",
    "0",
    "999",
    "1.00K",
    "1.32B",
    "33.7B",
  ]);
  expect([999_949, 999_999, 326_400_000].map(compact)).toEqual(["1.00M", "1.00M", "326M"]);
  const s = slot({ claude: 4_000_000, codex: 2_000_000 });
  expect(reading(s, "totalTokens")).toBe(6_000_000);
  expect(reading(s, "estimatedCostUsd")).toBe(3);
  expect(reading(s, "calls", "codex")).toBe(1);
  expect(reading(s, "calls", "grok")).toBe(0);
});
it("piles services up in one fixed order and folds what cannot be drawn", () => {
  const bands = bandsOf([slot({ grok: 1, codex: 2 }), slot({ claude: 3 })], "totalTokens");
  expect(bands).toEqual([
    { id: "claude", values: [0, 3] },
    { id: "codex", values: [2, 0] },
    { id: "grok", values: [1, 0] },
  ]);
  const many = Object.fromEntries(Array.from({ length: 15 }, (_, i) => ["s" + i, i + 1]));
  const folded = bandsOf([slot(many)], "totalTokens");
  expect(folded).toHaveLength(12);
  expect(folded.at(-1)).toEqual({ id: "other", values: [1 + 2 + 3 + 4] });
});
it("draws through every reading without inventing dips or peaks", () => {
  const values = [0, 5, 5, 0, 0, 90, 3];
  const curve = smooth(values, 601);
  values.forEach((v, i) => expect(curve[i * 100]).toBeCloseTo(v, 4));
  expect(Math.min(...curve)).toBe(0);
  expect(Math.max(...curve)).toBeCloseTo(90, 4);
  expect(Math.max(...curve.slice(300, 401))).toBe(0);
  expect([...smooth([7], 3)]).toEqual([7, 7, 7]);
  expect([...smooth([], 2)]).toEqual([0, 0]);
});
it("finds the band under a point and places marks inside their own band", () => {
  const bands = [
    { id: "top", values: [1, 1, 1] },
    { id: "bottom", values: [3, 3, 3] },
  ];
  const { heights, peak } = stack(bands);
  expect(peak).toBe(4);
  expect(bandAt(bands, heights, 0.5, 0.2)).toBe("bottom");
  expect(bandAt(bands, heights, 0.5, 0.9)).toBe("top");
  expect(bandAt(bands, heights, 0.5, 1.1)).toBe(null);
  expect(bandAt(bands, heights, 0.5, -0.1)).toBe(null);
  const placed = marks(bands, heights, 1000, 400);
  expect(placed.map((p) => [p.id, Math.round(p.y)])).toEqual([
    ["bottom", 150],
    ["top", 350],
  ]);
  // A needle is tall enough, but not wide enough.
  const needle = [{ id: "a", values: [0, 0, 0, 0, 0, 9, 0, 0, 0, 0, 0] }];
  expect(marks(needle, stack(needle).heights, 200, 400)).toEqual([]);
  const none = stack([{ id: "a", values: [0, 0] }]);
  expect(none.peak).toBe(0);
  expect(levels(0, none.heights)).toEqual([]);
});
it("labels round levels where nothing covers them", () => {
  const rising = stack([{ id: "a", values: [0, 0, 26] }]);
  expect(levels(rising.peak, rising.heights)).toEqual([
    { n: 10, side: "left" },
    { n: 20, side: "left" },
  ]);
  const flat = new Map([["a", new Float32Array(columns).fill(1)]]);
  expect(levels(26, flat).map((l) => l.side)).toEqual([null, null]);
});
it("names the stretch of time behind a reading", () => {
  const list = (from: string, step: number, n: number) => ({
    stepMin: step,
    list: Array.from({ length: n }, (_, i) => ({
      at: new Date(new Date(from).getTime() + i * step * 60_000).toISOString(),
    })),
  });
  const week = list("2026-12-24T00:00", 360, 30);
  const now = new Date("2026-12-31T08:00").getTime();
  expect(stretch(week, 3, now)).toBe("12月24日 周四 18:00–24:00");
  expect(stretch(week, 29, now)).toBe("12月31日 周四 06:00–现在");
  expect(stretch(list("2026-12-31T00:00", 30, 17), 2, now)).toBe("01:00–01:30");
  expect(stretch(list("2026-12-01T00:00", 1440, 31), 24, now)).toBe("12月25日 周五");
  expect(stretch(list("2026-12-01T00:00", 10080, 5), 0, now)).toBe("12月1日–12月7日");
  expect(stretch(list("2026-12-01T00:00", 10080, 5), 4, now)).toBe("12月29日–今天");
  const labels = dates(week);
  expect(labels.map((l) => l.text)).toEqual([
    "24日 周四",
    "25日 周五",
    "26日 周六",
    "27日 周日",
    "28日 周一",
    "29日 周二",
    "30日 周三",
  ]);
  expect(labels.every((l) => l.x > 0 && l.x < 1)).toBe(true);
  expect(dates(list("2026-12-31T00:00", 30, 17)).map((l) => l.text)).toContain("04:00");
  expect(dates(list("2026-01-05T00:00", 20160, 26)).length).toBeLessThanOrEqual(8);
  expect(dates(list("2026-12-31T00:00", 30, 1))).toEqual([]);
});
it("puts no level between two calls", () => {
  for (const [peak, expected] of [
    [1, [1]],
    [2, [1, 2]],
    [7, [2, 4, 6]],
    [26, [10, 20]],
  ] as const) {
    const { heights } = stack([{ id: "a", values: [0, peak, 0] }]);
    expect(levels(peak, heights, true).map((l) => l.n)).toEqual(expected);
  }
});
it("names slots by the clock they were cut by, before summer time too", () => {
  // New York on 20 March: slots begin at midnight of the present offset.
  const list = Array.from({ length: 31 }, (_, i) => ({
    at: new Date(Date.UTC(2027, 1, 18, 4) + i * 86_400_000).toISOString(),
  }));
  const now = Date.UTC(2027, 2, 20, 15);
  expect(stretch({ stepMin: 1440, list }, 20, now, -240)).toBe("3月10日 周三");
  const labels = dates({ stepMin: 1440, list }, -240);
  const tenth = labels.find((l) => l.text === "3月12日")!;
  expect(tenth.x * 30).toBeCloseTo(22, 5);
  // The night of the change, which has no 02:00 there.
  const night = Array.from({ length: 20 }, (_, i) => ({
    at: new Date(Date.UTC(2027, 2, 14, 4) + i * 1_800_000).toISOString(),
  }));
  const later = Date.UTC(2027, 2, 14, 15);
  expect(stretch({ stepMin: 30, list: night }, 3, later, -240)).toBe("01:30–02:00");
  expect(stretch({ stepMin: 30, list: night }, 4, later, -240)).toBe("02:00–02:30");
  expect(dates({ stepMin: 30, list: night }, -240).map((l) => l.text)).toContain("02:00");
});
it("knows which share of the input was read from a cache", () => {
  const t = { inputTokens: 1, cacheReadTokens: 8, cacheWriteTokens: 1 } as TokenTotals;
  expect(cached(t)).toBe(0.8);
  expect(cached({ ...t, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(undefined);
});
