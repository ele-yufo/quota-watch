import { expect, it } from "vitest";
import { present } from "../src/lib/quota";
import { refill, runway } from "../src/lib/runway";
import { foretell, lasts, outlook, paceOf, roughly, type Point } from "../src/lib/trend";
import type { LatestSnapshot, QuotaApiProvider } from "../src/lib/types";

const hour = 3_600_000;
const day = 24 * hour;
// Days are counted by the calendar of the reader, so the time is theirs as well.
const now = new Date(2026, 11, 31, 12).getTime();
const at = (t: number) => new Date(t).toISOString();
const sum = (left: number): LatestSnapshot => ({
  windowName: "balance (credits)",
  windowKind: "balance",
  used: 0,
  total: left,
  unit: "credits",
  remainingPct: 100,
  resetAt: null,
  timestamp: at(now),
});
const grant = (left: number, total: number, resetAt: string | null): LatestSnapshot => ({
  ...sum(left),
  windowName: "credits (1mo)",
  windowKind: "month",
  total,
  used: total - left,
  remainingPct: (left / total) * 100,
  resetAt,
});
const account = (windows: LatestSnapshot[], poll: object = {}) =>
  present({
    providerId: "a",
    providerType: "libtv",
    displayName: "A",
    category: "media",
    enabled: true,
    windows,
    poll: {
      lastStatus: "ok",
      lastPollAt: at(now),
      lastOkAt: at(now),
      lastError: null,
      plan: null,
      ...poll,
    },
  } as QuotaApiProvider);
/** So much a day for a week, down to what is left. */
const steady = (left: number, perDay: number): Point[] =>
  Array.from({ length: 15 }, (_, i) => [
    now - (14 - i) * (day / 2),
    left + ((14 - i) * perDay) / 2,
  ]);

it("measures every account by how long it lasts", () => {
  const run = runway(account([sum(6000)]), steady(6000, 1000), now);
  expect(run).toMatchObject({ text: "还能用约 6 天", level: "less", spent: false, issue: false });
  expect(run.reach).toBeCloseTo(6 / 28, 5);
  expect(run.back).toBeUndefined();
  const plenty = runway(account([sum(60000)]), steady(60000, 1000), now);
  expect(plenty).toMatchObject({ text: "还能用约 2 个月", level: "fine", reach: 1 });
  expect(runway(account([sum(1500)]), steady(1500, 1000), now)).toMatchObject({ level: "low" });
});
it("shows the gap until something is granted again", () => {
  const reset = at(now + 14 * day);
  const p = account([sum(3000), grant(3000, 100000, reset)]);
  const run = runway(p, steady(3000, 1000), now);
  expect(run).toMatchObject({ text: "还能用约 3 天", back: { from: 0.5, text: "14 天后重置" } });
  // More than enough until then.
  const enough = runway(account([sum(3000), grant(3000, 100000, reset)]), steady(3000, 100), now);
  expect(enough).toMatchObject({ reach: 1, level: "fine", text: "够用，14 天后重置" });
  expect(enough.back).toBeUndefined();
});
it("counts days on both sides of a refill, and sees no gap smaller than one", () => {
  const lasts = (days: number, refill: number) =>
    runway(account([sum(1000 * days), grant(1000 * days, 1e6, at(now + refill * day))]), steady(1000 * days, 1000), now);
  expect(lasts(18.6, 22)).toMatchObject({ text: "还能用约 19 天", back: { text: "22 天后重置" } });
  expect(lasts(18.6, 19.1)).toMatchObject({ reach: 1, text: "够用，19 天后重置" });
  expect(lasts(8.7, 8.9).text).toBe("够用，9 天后重置");
  expect(lasts(1.5, 2.6)).toMatchObject({ text: "还能用不到 2 天", level: "low" });
  expect(lasts(0.5, 0.7)).toMatchObject({ text: "还能用约 12 小时", back: { text: "17 小时后重置" } });
});
it("says the same of a balance with a refill on its bar and in its detail", () => {
  for (const days of [0.3, 0.9, 1.2, 1.7, 2.08, 2.5, 8.6, 17.3])
    for (const more of [0.02, 0.2, 0.6, 0.91, 1.3, 3]) {
      const w = sum(1000 * days);
      const p = account([w, grant(1000 * days, 1e6, at(now + (days + more) * day))]);
      const points = steady(1000 * days, 1000);
      const bar = runway(p, points, now).text;
      const detail = foretell(outlook(points, now, w), w, now, true, refill(p, now).at)!;
      if (bar.startsWith("够用")) expect(detail).toBe("照这速度够用到重置");
      else expect(detail).toBe(`照这速度${bar}`);
    }
});
it("calls crumbs what they are, by what there has been in a month", () => {
  const p = account([sum(3), grant(3, 92000, at(now + 17 * day))]);
  const flat: Point[] = [
    [now - 7 * day, 3],
    [now, 3],
  ];
  const month = { spent: 150000, days: 22, high: 159000 };
  expect(runway(p, flat, now, month)).toMatchObject({
    reach: 0,
    text: "几乎用完",
    level: "low",
    spent: true,
    back: { text: "17 天后重置" },
  });
  expect(runway(account([sum(0)]), [[now, 0]], now)).toMatchObject({ text: "用完了", spent: true });
});
it("goes by the month if the week says little, and by nothing if there was no use", () => {
  const flat: Point[] = [
    [now - 7 * day, 2000],
    [now, 2000],
  ];
  const month = { spent: 6000, days: 30, high: 8000 };
  expect(lasts(flat, true, month)).toBeCloseTo(10, 5);
  expect(lasts(flat, true, { ...month, spent: 0 })).toBe(Infinity);
  const idle = runway(account([sum(2000)]), flat, now);
  expect(idle).toMatchObject({ reach: 1, text: "最近没用过", level: "fine" });
  // The first day is too short to go by.
  expect(
    lasts([
      [now - 5 * hour, 2100],
      [now, 2000],
    ]),
  ).toBeNull();
  expect(runway(account([sum(2000)]), [[now - hour, 2000]], now).reach).toBe(0);
});
it("leaves out the days on which there was nothing to spend", () => {
  // Empty for five days, then filled up.
  const points: Point[] = [
    [now - 7 * day, 10],
    [now - 2 * day, 1000],
    [now - day, 900],
    [now, 800],
  ];
  const pace = paceOf(points, now, true, 200000);
  expect(pace.days).toBeCloseTo(0, 5);
  expect(paceOf(points, now, true, 1500).days).toBeCloseTo(2, 5);
  expect(lasts(points, true, { spent: 0, days: 1, high: 1500 })).toBeCloseTo(8, 5);
});
it("says the same in the detail, also for a grant without a date", () => {
  const points = steady(50, 5);
  const o = outlook(points, now, grant(50, 100, null))!;
  expect((o.empty - now) / day).toBeCloseTo(lasts(points, false)!, 5);
});
it("vouches for nothing it could not read", () => {
  const p = account([sum(6000)], { lastStatus: "auth_expired" });
  expect(runway(p, steady(6000, 1000), now)).toMatchObject({ text: "授权过期", issue: true });
  expect(runway(account([]), [], now)).toMatchObject({ text: "暂无数据", reach: 0 });
  // The history may arrive later than the balance.
  expect(runway(account([sum(6000)]), [], now)).toMatchObject({ text: "", reach: 0 });
});
it("stays as long as it was while an account cannot be read", () => {
  for (const out of [0, 1, 3, 5]) {
    // The week before now, of which the last days are missing.
    const points = steady(6000, 1000)
      .map(([t, v]): Point => [t - out * day, v])
      .filter(([t]) => t >= now - 7 * day);
    const p = account([sum(6000)], {
      lastStatus: "auth_expired",
      lastOkAt: at(now - out * day),
    });
    expect(runway(p, points, now).reach).toBeCloseTo(6 / 28, 5);
  }
});
it("tells a monthly limit with a date as its detail does", () => {
  const reset = at(now + 20 * day);
  const points: Point[] = [
    [now - 7 * day, 100],
    [now - 3 * day, 70],
    [now - 3 * day + hour, 40],
    [now, 40],
  ];
  const w = grant(40, 100, reset);
  const o = outlook(points, now, w)!;
  const run = runway(account([w]), points, now);
  expect(run.reach).toBeCloseTo((o.empty - now) / day / 28, 5);
  expect(run.text).toBe("还能用约 5 天");
});
it("waits for a day of readings after a reset, as the detail does", () => {
  const points: Point[] = [
    ...steady(20, 10).filter(([t]) => t < now - 5 * hour),
    [now - 5 * hour, 100],
    [now, 97],
  ];
  const fresh = runway(account([grant(97, 100, at(now + 30 * day - 5 * hour))]), points, now);
  expect(fresh).toMatchObject({ reach: 0, text: "用满一天后估算", level: "fine" });
  const past = runway(account([grant(97, 100, at(now - hour))]), points, now);
  expect(past).toMatchObject({ text: "暂时估不出", back: { text: "重置时间待确认" } });
});
it("does not call a handful of credits enough because nobody touches them", () => {
  const idle = (left: number): Point[] => [
    [now - 7 * day, left],
    [now, left],
  ];
  const month = { spent: 0, days: 30, high: 2 };
  expect(runway(account([sum(2)]), idle(2), now, month)).toMatchObject({
    reach: 0,
    text: "几乎用完",
  });
  const money = { ...sum(2), unit: "usd" };
  expect(runway(account([money]), idle(2), now, month)).toMatchObject({ reach: 1 });
});
it("waits for a reset that has come but was not read yet", () => {
  const p = account([sum(0), grant(0, 1000, at(now - hour / 60))]);
  expect(runway(p, [[now, 0]], now)).toMatchObject({
    text: "用完了",
    back: { from: 1, text: "重置时间待确认" },
  });
});
it("counts days, weeks and months as roughly as they can be known", () => {
  expect([0.4, 1, 6.6, 13.4, 13.6, 36, 59, 61, 90, 91, 700].map(roughly)).toEqual([
    "不到 1 天",
    "约 1 天",
    "约 7 天",
    "约 13 天",
    "约 2 周",
    "约 5 周",
    "约 8 周",
    "约 2 个月",
    "约 3 个月",
    " 3 个月以上",
    " 3 个月以上",
  ]);
});
