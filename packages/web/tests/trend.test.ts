import { expect, it } from "vitest";
import { present, returns } from "../src/lib/quota";
import type { LatestSnapshot, QuotaApiProvider } from "../src/lib/types";
import { curve, cycles, foretell, outlook, outlookOf, recent, type Point } from "../src/lib/trend";

const hour = 3_600_000;
const day = 24 * hour;
const now = new Date("2026-12-31T10:00").getTime();
const at = (ms: number) => new Date(ms).toISOString();
const week = (remainingPct: number, resetAt: number | null, more: Partial<LatestSnapshot> = {}) =>
  ({
    windowName: "weekly (7d)",
    windowKind: "week",
    used: 100 - remainingPct,
    total: 100,
    unit: "percent",
    remainingPct,
    resetAt: resetAt && at(resetAt),
    timestamp: at(now - hour),
    ...more,
  }) as LatestSnapshot;

const limit = (resetAt: string | null, windowKind: LatestSnapshot["windowKind"]) => ({
  windowName: windowKind === "session" ? "session (5h)" : "",
  windowKind,
  resetAt,
});

it("starts again at every reset, not at a rounding step", () => {
  const points: Point[] = [
    [0, 30],
    [1, 10],
    [2, 100],
    [3, 90],
    [4, 91],
  ];
  expect(cycles(points).map((c) => c.length)).toEqual([2, 3]);
  expect(cycles([])).toEqual([]);
});
it("goes by the pace since the last reset", () => {
  // 100% two days ago, 60% now: three more days at that pace, a reset in five.
  const points: Point[] = [
    [now - 6 * day, 20],
    [now - 2 * day, 100],
    [now - day, 80],
    [now - hour, 60],
  ];
  const o = outlook(points, now, limit(at(now + 5 * day), "week"))!;
  expect(o.short).toBe(true);
  expect((o.empty - now) / day).toBeCloseTo(3, 5);
  expect(foretell(o, week(60, now + 5 * day), now)).toBe("照这速度还能用约 3 天");
  const soon = outlook(points, now, limit(at(now + day), "week"))!;
  expect(soon.short).toBe(false);
  expect(soon.left).toBeCloseTo(40, 5);
  expect(foretell(soon, week(60, now + day), now)).toBe("照这速度，重置时还剩约 40%");
});
it("says how long until then, and when that is where there is room for it", () => {
  const points: Point[] = [
    [now - day, 100],
    [now - hour, 50],
  ];
  const o = outlook(points, now, limit(at(now + 5 * day), "week"));
  expect(foretell(o, week(50, null), now)).toBe("照这速度还能用约 1 天");
  expect(foretell(o, week(50, null), now, true)).toBe("照这速度还能用约 1 天，到明天 10:00");
  expect(foretell(o, week(0, null), now)).toBe(null);
});
it("warns by how much it falls short, and never reads as late as the reset", () => {
  const say = (empty: number, reset: number, at = now) =>
    foretell({ empty: at + empty, short: empty < reset, left: 0 }, week(20, at + reset), at)!;
  const enough = "照这速度刚够用到重置";
  expect(say(37 * hour, 42 * hour)).toBe(enough);
  expect(say(1.8 * hour, 1.9 * hour)).toBe(enough);
  expect(say(2.9 * day, 3.1 * day)).toBe(enough);
  // Most of a day without anything is no trifle, whatever the calendar says.
  expect(say(37 * hour, 62 * hour)).toBe("照这速度还能用不到 2 天");
  expect(say(30 * hour, 42 * hour)).toBe("照这速度还能用约 1 天");
  const length = (words: string) => {
    const [, d = 0, h = 0, m = 0] = /(?:(\d+) 天)?(?: ?(\d+) 小时)?(?: ?(\d+) 分)?/.exec(words)!;
    return +d * 24 + +h + +m / 60;
  };
  for (const start of [0.2, 9, 14, 23.6])
    for (let empty = 0.2; empty < 90; empty += 0.7)
      for (let more = 0.05; more < 40; more += 0.9) {
        const at = new Date(2027, 0, 1).getTime() + start * hour;
        const said = say(empty * hour, (empty + more) * hour, at);
        const until = returns(new Date(at + (empty + more) * hour).toISOString(), at)!;
        if (said === enough) expect(more).toBeLessThan(empty > 48 ? 24 : empty > 24 ? 12 : 1);
        else {
          const mine = length(said.replace(/^照这速度还能用(约|不到) /, ""));
          expect(mine, `${said}, ${until}`).toBeLessThanOrEqual(length(until));
          if (!said.includes("不到")) expect(mine, `${said}, ${until}`).toBeLessThan(length(until));
        }
      }
});
it("is only as exact as a pace allows", () => {
  const minute = 60_000;
  const o = (wait: number) => ({ empty: now + wait, short: true, left: 0 });
  const say = (wait: number) =>
    foretell(o(wait), week(50, null), now, true)!.replace("照这速度还能用", "");
  expect(say(19 * hour - minute)).toBe("约 19 小时，到明天 04:50");
  expect(say(2.6 * day)).toBe("约 3 天，到 1月3日");
  expect(say(2 * hour + 17 * minute)).toBe("约 2 小时，到 12:10");
  expect(say(1.4 * day)).toBe("约 1 天");
  expect(say(1.9 * day)).toBe("不到 2 天");
  expect(say(25 * minute)).toBe("约 25 分钟，到 10:25");
});
it("keeps quiet without enough to go by, a reset ahead or any use", () => {
  const fresh: Point[] = [
    [now - 7 * day, 5],
    [now - 2 * hour, 100],
    [now - hour, 90],
  ];
  expect(outlook(fresh, now, limit(at(now + day), "week"))).toBe(null);
  expect(outlook(fresh, now, limit(at(now + 3 * hour), "session"))?.left).toBeCloseTo(75, 5);
  expect(outlook([[now - 3 * day, 50]], now, limit(null, "week"))).toBe(null);
  expect(outlook([[now - 3 * day, 50]], now, limit(at(now - hour), "week"))).toBe(null);
  expect(outlook([[now - 3 * day, 50]], now, limit(at(now + day), "week"))).toMatchObject({
    short: false,
    left: 50,
  });
  expect(outlook([], now, limit(null, "balance"))).toBe(null);
});
it("tells how long a balance lasts, also after a payment", () => {
  const w = week(100, null, { windowKind: "balance", total: 60, used: 0 });
  const points: Point[] = [
    [now - 6 * day, 5],
    [now - 4 * day, 100],
    [now - 2 * day, 80],
    [now - day, 70],
    [now - hour, 60],
  ];
  const o = outlook(points, now, limit(null, "balance"));
  expect(foretell(o, w, now)).toBe("照这速度还能用约 6 天");
  expect(foretell(outlook([[now - 3 * day, 60]], now, limit(null, "balance")), w, now)).toBe(null);
});
it("ends a week in the reading on the page and only takes the same limit", () => {
  const p = present({
    providerId: "a",
    displayName: "A",
    providerType: "codex",
    category: "llm",
    enabled: true,
    poll: { lastStatus: "ok", lastPollAt: at(now), lastError: null, lastOkAt: at(now) },
    windows: [week(40, now + day)],
  } as QuotaApiProvider);
  const points: Point[] = [
    [now - day, 60],
    [now - hour / 2, 39],
  ];
  expect(recent({ name: "weekly (7d)", points }, p)).toEqual([
    [now - day, 60],
    [now - hour, 40],
    [now, 40],
  ]);
  expect(recent({ name: "session (5h)", points }, p)).toEqual([]);
  expect(recent(undefined, p)).toEqual([]);
});
it("holds a level until the next reading and leaves a gap at a reset", () => {
  const { line, area } = curve(
    [
      [0, 80],
      [40, 40],
      [60, 100],
      [90, 100],
    ],
    0,
    100,
  );
  expect(line).toBe("M0 20H40V60H60M60 0H90V0H90");
  expect(area).toBe("M0 20H40V60H60V100H0ZM60 0H90V0H90V100H60Z");
  expect(curve([], 0, 1).line).toBe("");
  // Readings from before the first day shown start at its edge.
  expect(curve([[-50, 100]], 0, 100).line).toBe("M0 0H0");
});
it("counts from when the present window began, not from an idle time before it", () => {
  // Full since the evening; the five hours began an hour ago, and half of them is gone.
  const night: Point[] = [
    [now - 14 * hour, 20],
    [now - 12 * hour, 100],
    [now - hour / 2, 75],
    [now - hour / 60, 50],
  ];
  const o = outlook(night, now, limit(at(now + 4 * hour), "session"))!;
  expect(o.short).toBe(true);
  expect((o.empty - now) / hour).toBeCloseTo(1, 5);
  // Four minutes in, nothing can be said yet.
  const early: Point[] = [
    [now - 12 * hour, 100],
    [now - hour / 60, 97],
  ];
  expect(outlook(early, now, limit(at(now + 5 * hour - hour / 15), "session"))).toBe(null);
  // From 99% back to 100%: too small to be seen as a reset.
  const week: Point[] = [
    [now - 6 * day, 99],
    [now - day + hour, 100],
    [now - hour, 55],
  ];
  const w = outlook(week, now, limit(at(now + 6 * day), "week"))!;
  expect((w.empty - now) / day).toBeCloseTo(55 / 45, 5);
});
it("takes a window as full at its start, also if nothing was collected then", () => {
  const slept: Point[] = [
    [now - 8 * hour, 80],
    [now - hour / 60, 70],
  ];
  const o = outlook(slept, now, limit(at(now + 4 * hour), "session"))!;
  expect((o.empty - now) / hour).toBeCloseTo(70 / 30, 5);
  expect(o.short).toBe(true);
  // A period longer than its name says: what was seen has to do.
  const grant: Point[] = [
    [now - 2 * day, 90],
    [now - hour, 70],
  ];
  const g = outlook(grant, now, limit(at(now + 45 * day), "month"))!;
  expect((g.empty - now) / day).toBeCloseTo(7, 5);
});
it("does not take a period of unknown length for a full one", () => {
  // One percent a day, for a long time.
  const steady: Point[] = Array.from({ length: 7 }, (_, i) => [now - (6 - i) * day, 44 - i]);
  for (const [kind, left] of [
    ["unknown", 5 * day],
    ["month", 29 * day],
  ] as const) {
    const o = outlook(steady, now, limit(at(now + left), kind))!;
    expect((o.empty - now) / day).toBeCloseTo(38, 5);
  }
});
it("waits for a whole day before it speaks of a week, and is silent on the last crumbs", () => {
  const morning: Point[] = [
    [now - 6 * day, 10],
    [now - 6 * hour, 100],
    [now - hour, 91],
  ];
  expect(outlook(morning, now, limit(at(now + 7 * day - 6 * hour), "week"))).toBe(null);
  const crumbs: Point[] = [
    [now - 5 * day, 900],
    [now - 2 * day, 400],
    [now - day, 90],
    [now - hour, 3],
  ];
  expect(outlook(crumbs, now, limit(null, "balance"))).toBe(null);
  // One large payment, and nothing for days.
  const once: Point[] = [
    [now - 3.6 * day, 52],
    [now - 2.5 * day, 6],
  ];
  expect(outlook(once, now, limit(null, "balance"))).toBe(null);
  const steps: Point[] = [52, 40, 28, 16, 6].map((v, i) => [now - 2.5 * day + (i * hour) / 15, v]);
  expect(outlook([[now - 4 * day, 60], ...steps], now, limit(null, "balance"))).toBe(null);
  // Ten hours of steady use are one.
  const burn: Point[] = Array.from({ length: 40 }, (_, i) => [now - (40 - i) * (hour / 4), 99 - i]);
  expect(outlook([[now - 4 * day, 100], ...burn], now, limit(null, "balance"))).not.toBe(null);
});
it("foretells nothing from readings that are out of date", () => {
  const poll = { lastStatus: "ok", lastPollAt: at(now), lastOkAt: at(now), lastError: null };
  const channel = (more: object) =>
    present({
      providerId: "a",
      providerType: "claude",
      displayName: "A",
      category: "llm",
      enabled: true,
      windows: [week(60, now + 5 * day)],
      poll: { ...poll, ...more },
    } as unknown as QuotaApiProvider);
  const points: Point[] = [
    [now - 2 * day, 100],
    [now - hour, 60],
  ];
  expect(outlookOf(channel({}), points, now)).not.toBe(null);
  expect(outlookOf(channel({ lastStatus: "auth_expired" }), points, now)).toBe(null);
  expect(outlookOf(channel({ lastOkAt: at(now - 2 * hour) }), points, now)).toBe(null);
});
it("knows a small payment, and draws an empty line", () => {
  const paid: Point[] = [
    [now - 5 * day, 1.2],
    [now - 1.5 * day, 2.4],
    [now - day, 1.8],
    [now - day / 2, 1.2],
    [now, 0.6],
  ];
  const o = outlook(paid, now, limit(null, "balance"))!;
  // 1.8 in five days: the day and a half since the payment are too short to go by.
  expect((o.empty - now) / day).toBeCloseTo(0.6 / (1.8 / 5), 5);
  expect(cycles(paid, true)).toHaveLength(2);
  const nothing: Point[] = [
    [0, 0],
    [1, 0],
  ];
  expect(curve(nothing, 0, 1, [0, 0], true).line).not.toContain("NaN");
});
