import { describe, expect, it } from "vitest";
import { planText, present, returns, wait } from "../src/lib/quota";
import type { LatestSnapshot as W, QuotaApiProvider } from "../src/lib/types";
import { lesser, naming, stopped } from "../src/lib/windows";

const limit = (windowName: string, windowKind: W["windowKind"], left = 50): W => ({
  windowName,
  windowKind,
  remainingPct: left,
  used: 100 - left,
  total: 100,
  unit: "percent",
  timestamp: "",
  resetAt: null,
});
const five = limit("session (5h)", "session");
const week = limit("weekly (7d)", "week");
const month = limit("monthly (1mo)", "month");
const fable = limit("weekly fable (7d)", "week");
const service = (id: string, windows: W[], plan: string | null = null, displayName = id) =>
  present({
    providerId: id,
    providerType: id,
    displayName,
    category: "llm",
    enabled: true,
    windows,
    poll: { lastPollAt: "", lastOkAt: "", lastStatus: "ok", lastError: null, plan },
  } as QuotaApiProvider);
describe("the limits of a service", () => {
  it("are named by how often they return, and whom they are for", () => {
    expect([five, week, month].map((w) => naming(w))).toEqual([
      { scope: undefined, period: "5 小时" },
      { scope: undefined, period: "每周" },
      { scope: undefined, period: "每月" },
    ]);
    expect(naming(limit("daily (24h)", "day"))).toMatchObject({ period: "每天" });
    expect(naming(limit("daily (24h)", "day")).scope).toBeUndefined();
    expect(naming(fable)).toEqual({ scope: "Fable", period: "每周" });
    expect(naming(limit("Claude+GPT (5h)", "session"))).toMatchObject({
      scope: "Claude+GPT",
      period: "5 小时",
    });
    expect(naming(limit("Gemini (weekly)", "week"))).toMatchObject({
      scope: "Gemini",
      period: "每周",
    });
    // Unusual ones keep a name that tells them apart.
    expect(naming(limit("daily (48h)", "day"))).toEqual({
      scope: undefined,
      period: "48 小时",
    });
    expect(naming(limit("chat", "month"))).toMatchObject({ scope: "Chat", period: "每月" });
    expect(naming(limit("monthly credits (1mo)", "month")).scope).toBeUndefined();
    expect(naming(limit("credits (1mo)", "month")).scope).toBeUndefined();
    expect(naming(limit("member credits (1mo)", "month")).scope).toBeUndefined();
    expect(naming(limit("current period", "unknown"))).toEqual({ period: "本期" });
    expect(naming({ ...limit("balance (USD)", "balance"), unit: "usd" }).period).toBe("余额");
  });
  it("stand beside the main one in the order in which they matter", () => {
    const beside = (id: string, ...windows: W[]) =>
      lesser(service(id, windows)).map((w) => w.windowName);
    expect(beside("commandcode", five, week, month)).toEqual(["weekly (7d)", "session (5h)"]);
    expect(beside("kimi", month, five)).toEqual(["session (5h)"]);
    expect(beside("codex", week)).toEqual([]);
    expect(beside("grok")).toEqual([]);
    // Those for everything before the one of a single model, a sum of money last of all.
    expect(beside("claude", fable, five, week)).toEqual(["session (5h)", "weekly fable (7d)"]);
    const money = limit("balance (USD)", "balance");
    expect(beside("kimi", money, five, month)).toEqual(["session (5h)", "balance (USD)"]);
    // Those of the same group of models as the main one first.
    const groups = ["Claude+GPT", "Gemini"].flatMap((g) => [
      limit(`${g} (5h)`, "session"),
      limit(`${g} (weekly)`, "week", g === "Gemini" ? 40 : 60),
    ]);
    expect(beside("antigravity", ...groups)).toEqual([
      "Gemini (5h)",
      "Claude+GPT (weekly)",
      "Claude+GPT (5h)",
    ]);
  });
});

describe("what stands beside the name", () => {
  it("is the plan, unless that is only the name again", () => {
    expect(planText(service("claude", [week], "Ultra", "Claude"))).toBe("Ultra");
    expect(planText(service("glm-cn", [week], "max", "GLM CN"))).toBe("Max");
    expect(planText(service("kimi", [week], "kimi-code", "Kimi Code"))).toBeUndefined();
    expect(planText(service("kimi", [week], "kimi-code", "Kimi"))).toBeUndefined();
    expect(planText(service("x", [week], "基础版", "即梦"))).toBe("基础版");
    expect(planText(service("antigravity", [week], "antigravity", "Antigravity"))).toBeUndefined();
    expect(planText(service("libtv", [week], "至尊版VIP", "LibTV"))).toBe("至尊版VIP");
    expect(planText(service("grok", [week], "", "Grok"))).toBeUndefined();
    expect(planText(service("grok", [week], null, "Grok"))).toBeUndefined();
  });
  it("counts down in few enough words for its place", () => {
    const noon = new Date(2027, 0, 1, 12).getTime();
    const at = (minutes: number) => wait(noon + minutes * 60_000, noon);
    expect([41, 60, 281, 605, 1410, 1440, 1499, 2879].map(at)).toEqual([
      "41 分钟",
      "1 小时",
      "4 小时 41 分",
      "10 小时",
      "24 小时",
      "1 天",
      "1 天 1 小时",
      "1 天 23 小时",
    ]);
  });
  it("counts days as the calendar does, so that they agree with the date", () => {
    const from = new Date(2027, 0, 1, 23, 0).getTime();
    const on = (d: number, h: number) =>
      returns(new Date(2027, 0, d, h).toISOString(), from, "重置", true);
    expect(on(2, 1)).toBe("2 小时后重置（明天 01:00）");
    expect(on(3, 22)).toBe("1 天 23 小时后重置（1月3日 22:00）");
    // Not a minute of "1 天" between two days and one day and 23 hours.
    const start = new Date(2027, 0, 1).getTime();
    expect(returns(new Date(start + 172_799_000).toISOString(), start)).toBe(
      "1 天 23 小时后重置",
    );
    expect(on(4, 1)).toBe("3 天后重置（1月4日 01:00）");
    expect(on(7, 5)).toBe("6 天后重置（1月7日 05:00）");
    expect(returns(new Date(2027, 0, 1, 23, 40).toISOString(), from, "恢复", true)).toBe(
      "40 分钟后恢复（23:40）",
    );
  });
  it("stop everything once a shorter one is used up, but only for whom it is", () => {
    const out = (w: W, hours?: number) => ({
      ...w,
      remainingPct: 0,
      resetAt: hours ? new Date(hours * 3600_000).toISOString() : null,
    });
    const by = (id: string, ...windows: W[]) => stopped(service(id, windows))?.windowName;
    expect(by("kimi", five, month)).toBeUndefined();
    expect(by("kimi", out(five, 2), month)).toBe("session (5h)");
    // Usable again only when the last of them has returned, or nobody knows when.
    expect(by("commandcode", out(five, 2), out(week, 60), month)).toBe("weekly (7d)");
    expect(by("commandcode", out(five), out(week, 60), month)).toBe("session (5h)");
    // The outermost one says so itself.
    expect(by("kimi", out(five, 2), out(month, 90))).toBeUndefined();
    expect(by("claude", out(fable, 60), week)).toBeUndefined();
    const [short, long] = [limit("Gemini (5h)", "session"), limit("Gemini (weekly)", "week")];
    const other = limit("Claude+GPT (5h)", "session");
    expect(by("antigravity", out(short, 2), long)).toBe("Gemini (5h)");
    // As long as one group of models can be used the service can, whichever its arc shows.
    for (const week of [40, 60])
      for (const list of [
        [short, out(other, 2)],
        [out(short, 2), other],
      ])
        expect(
          by("antigravity", ...list, long, limit("Claude+GPT (weekly)", "week", week)),
        ).toBeUndefined();
    expect(by("antigravity", out(short, 3), long, out(other, 2))).toBe("Claude+GPT (5h)");
    // One that names no group is for all of them.
    expect(by("antigravity", out(five, 4), long, out(other, 2))).toBe("session (5h)");
  });
});
