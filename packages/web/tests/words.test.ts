import { expect, it } from "vitest";
import { present } from "../src/lib/quota";
import type { LatestSnapshot, QuotaApiProvider } from "../src/lib/types";
import type { Point } from "../src/lib/trend";
import { aloud, beside, phrase } from "../src/lib/words";

const now = new Date(2027, 0, 1, 10, 0).getTime();
const hour = 3_600_000;
const limit = (
  windowName: string,
  windowKind: string,
  remainingPct: number,
  hours?: number,
  more = {},
) =>
  ({
    windowName,
    windowKind,
    remainingPct,
    used: 100 - remainingPct,
    total: 100,
    unit: "percent",
    timestamp: new Date(now).toISOString(),
    resetAt: hours ? new Date(now + hours * hour).toISOString() : null,
    ...more,
  }) as LatestSnapshot;
const monthly = (n: number, hours?: number) => limit("monthly (1mo)", "month", n, hours);
const weekly = (n: number, hours?: number) => limit("weekly (7d)", "week", n, hours);
const session = (n: number, hours?: number) => limit("session (5h)", "session", n, hours);
const money = (left: number) =>
  limit("balance (USD)", "balance", 100, undefined, { total: left, used: 0, unit: "usd" });
const channel = (windows: LatestSnapshot[], poll = {}, providerType = "glm-cn") =>
  present({
    providerId: "a",
    displayName: "GLM CN",
    providerType,
    category: "llm",
    enabled: true,
    windows,
    poll: { lastStatus: "ok", lastOkAt: new Date(now).toISOString(), ...poll },
  } as unknown as QuotaApiProvider);
/** What the row says, its level, and what there is beside it. */
const said = (windows: LatestSnapshot[], service?: string) => {
  const p = channel(windows, {}, service);
  const { text, more = "", level } = phrase(p, [], now);
  return [text + more, level, beside(p)];
};

it("says until when the main limit lasts, and nothing of shorter ones with enough in them", () => {
  const windows = [session(89, 3), weekly(44, 100)];
  expect(said(windows)).toEqual(["4 天后重置", undefined, "5 小时剩 89%"]);
  expect(said([weekly(44, 3)])[0]).toBe("3 小时后重置");
  expect(said([weekly(44)])[0]).toBe("每周");
  expect(said([weekly(44, -1)])[0]).toBe("重置时间待确认");
});
it("does not raise an alarm for a few hours that are nearly used up", () => {
  expect(said([session(3, 3), weekly(44, 100)])).toEqual([
    "4 天后重置",
    undefined,
    "5 小时剩 3%",
  ]);
  // A low week inside a month is one.
  expect(said([session(3, 3), weekly(12, 100), monthly(80, 400)])).toEqual([
    "每周剩 12%，4 天后重置",
    "low",
    "每周剩 12%，5 小时剩 3%",
  ]);
});
it("says when a service can be used again", () => {
  // The main limit is used up: the shorter one has nothing to add.
  expect(said([session(100, 3), weekly(0, 100)])).toEqual(["4 天后恢复", undefined, ""]);
  expect(said([weekly(0)])[0]).toBe("已用完");
  // A shorter one is. Without room for all of it, when it returns goes.
  const held = channel([session(0, 3), weekly(44, 100)]);
  expect(phrase(held, [], now)).toMatchObject({
    text: "5 小时用完",
    more: "，3 小时后恢复",
    level: "low",
  });
  expect(said([session(0, 20), weekly(44, 100)])[0]).toBe("5 小时用完，20 小时后恢复");
});
it("foretells when it runs out before it is filled up again", () => {
  const points: Point[] = Array.from({ length: 25 }, (_, i) => [now - (24 - i) * hour, 90 - i * 2]);
  const { text, more, level } = phrase(channel([weekly(42, 100)]), points, now);
  expect(text).toMatch(/^还能用约 \d+ 小时$/);
  expect(more).toBe("，4 天后重置");
  expect(level).toBe("less");
  // What keeps it from being used now goes before that.
  expect(phrase(channel([session(0, 3), weekly(42, 100)]), points, now).level).toBe("low");
});
it("raises no alarm for less than can be told apart", () => {
  // 48% in a day, 42% left: 21 hours.
  const points: Point[] = Array.from({ length: 25 }, (_, i) => [now - (24 - i) * hour, 90 - i * 2]);
  const row = (hours: number) => phrase(channel([weekly(42, hours)]), points, now);
  expect(row(21.5).text).toBe("22 小时后重置");
  expect(row(21.5).level).toBeUndefined();
  expect(row(23)).toMatchObject({ text: "还能用约 21 小时", more: "，23 小时后重置" });
});
it("says what is wrong instead of a time that may be past", () => {
  const expired = channel([weekly(44, 100)], { lastStatus: "auth_expired" });
  expect(phrase(expired, [], now)).toEqual({ text: "授权过期", level: "less" });
  expect(aloud(expired, [], now)).toBe("授权过期");
  expect(said([]).slice(0, 2)).toEqual(["暂无数据", "less"]);
});
it("names groups of models only where there are two of them", () => {
  const gemini = [
    limit("Gemini (5h)", "session", 90, 3),
    limit("Gemini (weekly)", "week", 30, 100),
  ];
  expect(said(gemini)[2]).toBe("5 小时剩 90%");
  const claude = limit("Claude+GPT (weekly)", "week", 60, 100);
  expect(said([...gemini, claude, money(12.4)])[2]).toBe(
    "Gemini 5 小时剩 90%，Claude+GPT 每周剩 60%，余额 $12.40",
  );
  // One group of two that has to wait does not keep the other from being used.
  const waiting = limit("Claude+GPT (5h)", "session", 0, 3);
  expect(said([gemini[1], claude, waiting]).slice(0, 2)).toEqual([
    "Claude+GPT 5 小时用完，3 小时后恢复",
    "low",
  ]);
  // Both of them do: what counts is which is back first.
  const both = [limit("Gemini (5h)", "session", 0, 2), gemini[1], claude, waiting];
  expect(said(both).slice(0, 2)).toEqual(["5 小时用完，2 小时后恢复", "low"]);
  // One model of its own beside the week for all of them.
  const opus = (n: number) => limit("weekly opus (7d)", "week", n, 50);
  expect(said([weekly(60, 100), opus(0)], "claude")[0]).toBe(
    "Opus 每周用完，2 天后恢复",
  );
  expect(said([weekly(60, 100), opus(20)], "claude")[0]).toBe("Opus 每周剩 20%，2 天后重置");
  expect(said([weekly(60, 100), opus(90)], "claude")[0]).toBe("4 天后重置");
});
it("knows what there still is of a service whose main limit is used up", () => {
  expect(said([session(100, 3), weekly(0, 100), money(12.4)])[2]).toBe("余额 $12.40");
  const gemini = limit("Gemini (weekly)", "week", 0, 100);
  const claude = (n: number, hours: number) => limit("Claude+GPT (weekly)", "week", n, hours);
  expect(said([gemini, claude(60, 100)])[2]).toBe("Claude+GPT 每周剩 60%");
  // Of what is used up for the week the 5 hours say nothing.
  const hours = limit("Claude+GPT (5h)", "session", 100, 3);
  expect(said([gemini, claude(0, 120), hours])[2]).toBe("Claude+GPT 每周用完");
});
it("reads out every limit once, and first which one the number is for", () => {
  const read = (windows: LatestSnapshot[], service?: string) =>
    aloud(channel(windows, {}, service), [], now);
  expect(read([session(89, 3), weekly(44, 100)])).toBe("每周额度 4 天后重置，5 小时剩 89%");
  expect(read([session(0, 3), weekly(9, 100), monthly(61, 400)])).toBe(
    "每月额度 17 天后重置，5 小时用完，3 小时后恢复，每周剩 9%",
  );
  expect(read([weekly(60, 100), limit("weekly opus (7d)", "week", 8, 50)], "claude")).toBe(
    "每周额度 4 天后重置，Opus 每周剩 8%，2 天后重置",
  );
  expect(read([session(100, 3), weekly(0, 100), money(12.4)])).toBe(
    "每周额度 4 天后恢复，余额 $12.40",
  );
  expect(read([weekly(44)])).toBe("每周");
  expect(read([session(44, 3)])).toBe("5 小时额度 3 小时后重置");
  const points: Point[] = Array.from({ length: 25 }, (_, i) => [now - (24 - i) * hour, 90 - i * 2]);
  expect(aloud(channel([weekly(42, 100)]), points, now)).toMatch(
    /^每周额度 4 天后重置，还能用约 \d+ 小时$/,
  );
});
