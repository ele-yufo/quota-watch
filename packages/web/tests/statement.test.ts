import { expect, it } from "vitest";
import { present, type Channel } from "../src/lib/quota";
import * as statement from "../src/lib/statement";
import { aboutUsage, aloud, stress } from "../src/lib/statement";
import { levelOf } from "../src/lib/tone";

const now = new Date(2026, 5, 20, 13).getTime();
const at = (hours: number) => new Date(now + hours * 3600_000).toISOString();
type Limit = [name: string, kind: string, left: number, hours: number | null];
const service = (displayName: string, ...limits: Limit[]): Channel =>
  present({
    providerId: displayName,
    providerType: displayName.toLowerCase(),
    displayName,
    category: "llm",
    poll: { lastStatus: "ok", lastOkAt: at(0) },
    windows: limits.map(([windowName, windowKind, remainingPct, hours]) => ({
      windowName,
      windowKind,
      remainingPct,
      used: 100 - remainingPct,
      total: 100,
      unit: "percent",
      resetAt: hours === null ? null : at(hours),
      timestamp: at(0),
    })),
  } as unknown as Parameters<typeof present>[0]);
const week = (name: string, left: number, hours: number | null = 24) =>
  service(name, ["weekly (7d)", "week", left, hours]);

/** Without the moment behind "5 小时后重置（18:00）", which has a test of its own. */
const bare = (s: statement.Statement) => ({
  ...s,
  notes: s.notes.map((note) => note.replace(/（[^）]*）/g, "")),
});
const aboutAll = (...args: Parameters<typeof statement.aboutAll>) =>
  bare(statement.aboutAll(...args));
const aboutOne = (...args: Parameters<typeof statement.aboutOne>) =>
  bare(statement.aboutOne(...args));

const old = (p: Channel, lastStatus = "ok", hours = -72) =>
  ({ ...p, poll: { ...p.poll, lastStatus, lastOkAt: at(hours) } }) as Channel;

it("says that everything can be used, and which one is lowest", () => {
  const s = aboutAll([week("Claude", 97), week("Codex", 41, 5), week("Grok", 60)], now);
  expect(s.what).toBe("3 个模型都能用");
  expect(s.notes).toEqual(["Codex 最少，还剩 41%", "5 小时后重置"]);
});
it("says how long until then, and the moment itself behind it", () => {
  const noon = new Date(2026, 5, 20, 12).getTime();
  const on = (day: number, hour: number) => new Date(2026, 5, day, hour).toISOString();
  const p = week("Codex", 0);
  const used = (resetAt: string) => {
    const w = { ...p.primary!, resetAt };
    const read = { ...p.poll!, lastOkAt: new Date(noon).toISOString() };
    return statement.aboutOne({ ...p, primary: w, windows: [w], poll: read }, noon).notes[1];
  };
  expect(used(on(25, 10))).toBe("5 天后恢复（6月25日 10:00）");
  expect(used(on(21, 5))).toBe("17 小时后恢复（明天 05:00）");
  expect(used(on(20, 15))).toBe("3 小时后恢复（15:00）");
});
it("names the one that is used up, and when it is back", () => {
  const kimi = service(
    "Kimi",
    ["session (5h)", "session", 60, 2],
    ["monthly (1mo)", "month", 0, 300],
  );
  const s = aboutAll([week("Claude", 42), kimi], now);
  expect(aloud(s)).toBe("Kimi 用完了，13 天后恢复，其余 1 个模型能用");
});
it("goes by the outermost limit of each, not by a shorter one that is lower", () => {
  const glm = service("GLM", ["session (5h)", "session", 9, 2], ["weekly (7d)", "week", 72, 48]);
  const s = aboutAll([glm, week("Claude", 42)], now);
  expect(aloud(s)).toBe("2 个模型都能用，Claude 最少，还剩 42%，1 天后重置");
  expect(aloud(aboutOne(glm, now))).toBe("GLM 还剩 72%，周额度，2 天后重置");
});
it("says what there is beside the main limit, and only without that how it will go on", () => {
  const more = "5 小时剩 9%";
  const ahead = "照这速度还能用约 3 天";
  const glm = service("GLM", ["session (5h)", "session", 9, 2], ["weekly (7d)", "week", 72, 48]);
  const notes = (p: Channel, beside = more) => aboutOne(p, now, ahead, beside).notes;
  expect(notes(glm)).toEqual(["周额度，2 天后重置", more]);
  expect(notes(glm, "")).toEqual(["周额度，2 天后重置", ahead]);
  expect(notes(waits("Kimi"), "每周剩 9%").at(-1)).toBe("5 小时额度用完，2 小时后恢复，每周剩 9%");
  expect(notes(waits("Kimi"), "").at(-1)).toBe("5 小时额度用完，2 小时后恢复");
  expect(notes(week("Kimi", 0), "余额 $12.40")).toEqual(["周额度，1 天后恢复", "余额 $12.40"]);
  // Readings that are out of date say nothing about now.
  expect(notes(old(glm, "auth_expired"))).toEqual(["周额度", "授权过期"]);
});
/** Has a month left, but none of its five hours. */
const waits = (name: string, left = 75, hours = 2) =>
  service(name, ["session (5h)", "session", 0, hours], ["monthly (1mo)", "month", left, 300]);
it("does not call a service usable while a shorter limit is used up", () => {
  const [a, b, kimi] = [week("A", 97), week("B", 41), waits("Kimi")];
  const say = (...list: Channel[]) => aloud(aboutAll(list, now));
  expect(aboutOne(kimi, now)).toEqual({
    who: "Kimi",
    what: "还剩 75%",
    notes: ["月额度，13 天后重置", "5 小时额度用完，2 小时后恢复"],
  });
  expect(say(a, b, kimi)).toBe("2 个模型能用，B 最少，还剩 41%，Kimi 5 小时额度用完，2 小时后恢复");
  expect(say(a, kimi)).toBe("A 还剩 97%，1 天后重置，Kimi 5 小时额度用完，2 小时后恢复");
  expect(say(kimi)).toBe("Kimi 暂时用不了，5 小时额度用完，2 小时后恢复，月额度还剩 75%");
  expect(say(kimi, waits("GLM", 50, 1))).toBe("2 个模型暂时用不了，GLM 最早，1 小时后恢复");
  expect(say(a, b, kimi, waits("GLM", 50))).toBe(
    "2 个模型能用，B 最少，还剩 41%，2 个模型暂时用不了",
  );
  expect(say(a, kimi, week("C", 8))).toBe(
    "C 只剩 8%，1 天后重置，Kimi 5 小时额度用完，2 小时后恢复",
  );
  expect(say(a, waits("Kimi", 8))).toBe(
    "Kimi 只剩 8%，月额度，13 天后重置，5 小时额度用完，2 小时后恢复",
  );
  expect(say(a, b, kimi, week("D", 0, 3))).toBe(
    "D 用完了，3 小时后恢复，2 个模型能用，Kimi 暂时用不了",
  );
  // The lowest of those that can be used; and nobody is named or counted twice.
  expect(say(a, b, waits("Kimi", 18))).toBe(
    "2 个模型能用，B 最少，还剩 41%，Kimi 5 小时额度用完，2 小时后恢复",
  );
  expect(say(a, waits("Kimi", 8), week("D", 0, 3))).toBe(
    "D 用完了，3 小时后恢复，Kimi 只剩 8%，暂时用不了",
  );
  expect(say(a, waits("Kimi", 8), waits("GLM", 9))).toBe(
    "2 个模型快用完了，Kimi 最少，还剩 8%，其中 2 个暂时用不了",
  );
  // What was read long ago does not say that it is still so.
  expect(say(a, b, old(kimi))).toBe("2 个模型能用，B 最少，还剩 41%，Kimi 数据未更新");
  expect(say(a, b, kimi, service("Grok"))).toBe(
    "2 个模型能用，B 最少，还剩 41%，Kimi 暂时用不了，Grok 暂无数据",
  );
});
it("is back only once the last of several used-up limits has been reset", () => {
  const kimi = service(
    "Kimi",
    ["session (5h)", "session", 0, 2],
    ["monthly (1mo)", "month", 0, 49],
  );
  expect(aboutOne(kimi, now).notes.at(-1)).toBe("2 天后恢复");
});
it("does not promise a time nobody has reported", () => {
  const open = service(
    "Kimi",
    ["session (5h)", "session", 0, 2],
    ["monthly (1mo)", "month", 0, null],
  );
  expect(aboutAll([open], now)).toEqual({ who: "Kimi", what: "用完了", notes: [] });
  expect(aboutOne(week("Kimi", 0, -1), now).notes.at(-1)).toBe("恢复时间待确认");
});
it("counts several, and does not call a nearly empty one usable", () => {
  const s = aboutAll([week("A", 0, 9), week("B", 0, 3), week("C", 8), week("D", 90)], now);
  expect(s.what).toBe("2 个模型用完了");
  expect(s.notes).toEqual(["B 最早，3 小时后恢复", "C 只剩 8%"]);
  expect(aboutAll([week("C", 8), week("D", 90)], now).what).toBe("只剩 8%");
  expect(aboutAll([week("C", 8), week("D", 12)], now).what).toBe("2 个模型快用完了");
});
it("keeps to what is known", () => {
  expect(aboutAll([], now).what).toBe("还没有读数");
  expect(aloud(aboutAll([week("Codex", 50)], now))).toBe(
    "Codex 还剩 50%，周额度，1 天后重置",
  );
});
it("names a service without a reading in every kind of sentence", () => {
  const none = service("Kimi");
  const say = (...list: Channel[]) => aloud(aboutAll([...list, none], now));
  const [a, b, c, d] = [week("A", 97), week("B", 41), week("C", 8), week("D", 0, 3)];
  expect(say(a, b)).toBe("2 个模型能用，B 最少，还剩 41%，Kimi 暂无数据");
  expect(say(a)).toBe("A 还剩 97%，1 天后重置，Kimi 暂无数据");
  expect(say(a, c)).toBe("C 只剩 8%，1 天后重置，Kimi 暂无数据");
  expect(say(a, c, week("E", 9))).toBe("2 个模型快用完了，C 最少，还剩 8%，Kimi 暂无数据");
  expect(say(a, b, d)).toBe("D 用完了，3 小时后恢复，2 个模型能用，Kimi 暂无数据");
  expect(say(a, c, d)).toBe("D 用完了，3 小时后恢复，C 只剩 8%，Kimi 暂无数据");
  expect(say(a, service("Grok"))).toBe("A 还剩 97%，1 天后重置，2 个模型没有最新读数");
});
it("does not call a service usable on the strength of an old reading", () => {
  const [a, b, c] = [week("A", 97), week("B", 41), week("C", 60)];
  expect(aloud(aboutAll([a, b, old(c)], now))).toBe(
    "2 个模型能用，B 最少，还剩 41%，C 数据未更新",
  );
  expect(aloud(aboutAll([a, b, old(c, "auth_expired", 0)], now))).toMatch(/C 授权过期$/);
  // A short pause of the upstream leaves the last reading good.
  expect(aboutAll([a, b, old(c, "rate_limited", -0.1)], now).what).toBe("3 个模型都能用");
  expect(aloud(aboutAll([old(a), old(b)], now))).toBe("没有最新读数，上次读到 B 最少，还剩 41%");
  expect(aloud(aboutAll([old(a)], now))).toBe("A 还剩 97%，周额度，数据未更新");
});
it("marks an old reading that is used up or low as old", () => {
  const [a, b, c] = [week("A", 0), week("B", 9), week("C", 60)];
  const say = (...list: Channel[]) => aloud(aboutAll(list, now));
  expect(say(old(a, "auth_expired"), c)).toBe("A 用完了，1 天后恢复，1 个模型能用，A 授权过期");
  expect(say(a, old(b), c)).toBe("A 用完了，1 天后恢复，B 只剩 9%，B 数据未更新");
  expect(say(old(b), c)).toBe("B 只剩 9%，周额度，数据未更新");
  expect(say(old(b), old(week("D", 5)), c)).toBe(
    "2 个模型快用完了，D 最少，还剩 5%，2 个模型没有最新读数",
  );
  expect(aboutOne(old(a, "auth_expired"), now).notes).toEqual(["授权过期", "1 天后恢复"]);
});
it("waits for general limits only, not for those of a single model", () => {
  const claude = service(
    "Claude",
    ["session (5h)", "session", 0, 2],
    ["weekly (7d)", "week", 60, 90],
    ["weekly fable (7d)", "week", 0, 120],
  );
  expect(aboutOne(claude, now).notes).toEqual([
    "通用周额度，4 天后重置",
    "5 小时额度用完，2 小时后恢复",
  ]);
});
it("calls one the first to be back only when all of them have a time", () => {
  const some = aboutAll([week("A", 0, null), week("B", 0, 3), week("C", 50)], now);
  expect(some.notes[0]).toBe("B 3 小时后恢复");
  const past = aboutAll([week("A", 0, -1), week("B", 0, 3)], now);
  expect(past.notes).toEqual(["B 3 小时后恢复"]);
  expect(aboutAll([week("A", 0, -1), week("B", 0, null)], now).notes).toEqual([]);
});

const usage = (range: string, ...rows: [string, number, number][]) =>
  ({
    range,
    byProvider: rows.map(([displayName, totalTokens, calls]) => ({
      provider: displayName.toLowerCase(),
      displayName,
      totalTokens,
      equivalentTokens: totalTokens,
      estimatedCostUsd: totalTokens / 1e6,
      calls,
    })),
    byDay: [
      { day: "2026-06-18", byProvider: { codex: 10, claude: 50 }, byProviderEquivalent: {} },
      { day: "2026-06-19", byProvider: { codex: 90 }, byProviderEquivalent: {} },
    ],
  }) as unknown as Parameters<typeof aboutUsage>[0];
const plain = (s: string) => s.replaceAll("\u00a0", " ");
it("says who used the most, by the measure that is shown", () => {
  const s = usage("7d", ["Codex", 60, 1], ["Claude", 30, 9], ["Grok", 10, 0]);
  const said = aboutUsage(s, "totalTokens");
  expect(plain(said.what)).toBe("这 7 天 Codex 用得最多");
  expect(said.notes).toEqual(["占 60%，其次是 Claude，占 30%"]);
  expect(plain(aboutUsage(s, "calls").what)).toBe("这 7 天 Claude 调用最多");
  expect(plain(aboutUsage(s, "estimatedCostUsd").what)).toBe("这 7 天 Codex 估值最高");
  expect(plain(aboutUsage(usage("today", ["Grok", 1, 1]), "calls").what)).toBe("今天只用了 Grok");
  expect(plain(aboutUsage(usage("30d"), "calls").what)).toBe("这 30 天没有用量");
});
it("speaks of the busiest day of a single service", () => {
  const s = usage("7d", ["Codex", 60, 1], ["Claude", 40, 9]);
  expect(aboutUsage(s, "totalTokens", "codex")).toEqual({
    who: "Codex",
    what: "6月19日用得最多",
    notes: ["占全部的 60%"],
  });
  // Nobody counted the calls of a service day by day.
  expect(plain(aboutUsage(s, "calls", "codex").what)).toBe("这 7 天的用量");
  const gone = aboutUsage(s, "totalTokens", "gone");
  expect(gone.who).toBe(undefined);
  expect(plain(gone.what)).toBe("这 7 天 Codex 用得最多");
  // A title does not break inside a name.
  const go = aboutUsage(
    usage("7d", ["OpenCode Go", 1, 1], ["Codex", 1, 1]),
    "calls",
    "opencode go",
  );
  expect(go.who).toBe("OpenCode\u00a0Go");
});
it("marks the part of a line that says how much is left", () => {
  const said = (text: string) => stress(text).map((x) => (x.level ? [x.text, x.level] : x.text));
  expect(said("Codex 最少，还剩 41%")).toEqual(["Codex 最少，还剩 ", ["41%", "fine"]]);
  expect(said("Grok 只剩 9%，其余 3 个模型都能用")).toEqual([
    "Grok 只剩 ",
    ["9%", "low"],
    "，其余 3 个模型都能用",
  ]);
  expect(said("还剩 <1%")).toEqual(["还剩 ", ["<1%", "low"]]);
  expect(said("还剩 >99%")).toEqual(["还剩 ", [">99%", "fine"]]);
  expect(said("2 个模型快用完了")).toEqual(["2 个模型", ["快用完了", "low"]]);
  expect(said("照这速度明天用完")).toEqual(["照这速度明天用完"]);
});
it("grades a sentence as the numbers beside it", () => {
  for (const left of [100, 99.7, 29.6, 29.4, 14.6, 14.4, 0.4, 0]) {
    const s = aboutAll([week("Claude", left)], now);
    expect(stress(s.what).at(-1)!.level).toBe(levelOf(left));
  }
  expect(aboutAll([week("A", 14.6), week("B", 90)], now).what).toBe("2 个模型都能用");
  expect(aboutAll([week("A", 14.4), week("B", 90)], now).what).toBe("只剩 14%");
});
