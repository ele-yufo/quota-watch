import { it, expect, describe } from "vitest";
import type { LatestSnapshot as W, QuotaApiProvider } from "../src/lib/types";
import {
  amount,
  health,
  percent,
  planText,
  present,
  resetTime,
  unit,
  label,
} from "../src/lib/quota";
import { aside } from "../src/lib/runway";

const now = Date.UTC(2026, 11, 31, 4, 0),
  stamp = new Date(now).toISOString();
function snapshot(windowName: string, windowKind: W["windowKind"], left: number): W {
  return {
    windowKind,
    windowName,
    remainingPct: left,
    used: 100 - left,
    total: 100,
    resetAt: null,
    timestamp: stamp,
    unit: "percent",
  };
}
const balance = (n: number, name = "balance (credits)") => ({
  ...snapshot(name, "balance", n ? 100 : 0),
  unit: "credits",
  total: n,
  used: 0,
});
function provider(
  id: string,
  windows: W[],
  category: QuotaApiProvider["category"] = "llm",
): QuotaApiProvider {
  return {
    providerId: id,
    providerType: id,
    displayName: id,
    category,
    enabled: true,
    windows,
    poll: { lastPollAt: stamp, lastOkAt: stamp, lastStatus: "ok", lastError: null },
  };
}

describe("dashboard readings", () => {
  it("keeps explicit zero caps with or without companion windows", () => {
    const zero = { ...snapshot("monthly (1mo)", "month", 0), unit: "credits", total: 0, used: 0 };
    for (const windows of [[zero], [zero, snapshot("session (5h)", "session", 80)]]) {
      const p = present(provider("commandcode", windows));
      expect(p.primary).toEqual(zero);
      expect(amount(p.primary!)).toBe("0");
      expect(health(p, now)).toBeNull();
    }
  });
  it("keeps running machines and their price separate from the wallet", () => {
    const p = provider("autodl", [balance(18)], "gpu");
    const colab = provider("colab", [{ ...balance(18), unit: "cu" }], "gpu");
    for (const [from, plan, full, short] of [
      [p, "1 active", "1 台运行中", "1 台运行中"],
      [p, "2× · ¥3.76/hr", "2 台运行中 · ¥3.76/小时", "2 台运行中"],
      [colab, "1× · 2.73/hr", "1 台运行中 · 2.73 CU/小时", "1 台运行中"],
    ] as const) {
      const channel = present({ ...from, poll: { ...from.poll!, plan } });
      expect(planText(channel)).toBe(full);
      expect(aside(channel)).toEqual({ text: short });
    }
    expect(planText(present({ ...p, poll: { ...p.poll!, plan: "Creator" } }))).toBe("Creator");
  });
  it("selects the general allowance without losing scope", () => {
    const shared = snapshot("weekly (7d)", "week", 56);
    const fable = snapshot("weekly fable (7d)", "week", 0);
    const p = present(provider("claude", [fable, shared]));
    expect(p.primary).toEqual(shared);
    expect(label(p.others[0])).toContain("Fable");
    expect(p.others[0].remainingPct).toBe(0);
    expect(present(provider("claude", [fable])).primary).toEqual(fable);
  });
  it("goes by the outermost limit, whatever is left of the shorter ones", () => {
    const [session, day, week, month] = [
      { ...snapshot("session (5h)", "session", 0), unit: "requests" },
      snapshot("daily (24h)", "day", 1),
      snapshot("weekly (7d)", "week", 72),
      snapshot("monthly (1mo)", "month", 59.95),
    ];
    const main = (...windows: ReturnType<typeof snapshot>[]) =>
      present(provider("kimi", windows)).primary?.windowKind;
    expect(main(session, month, week, day)).toBe("month");
    expect(main(week, session, day)).toBe("week");
    expect(main(session, day)).toBe("day");
    expect(main(session)).toBe("session");
    // One that does not say how far it reaches only stands in where there is no other.
    expect(main(snapshot("quota", "unknown", 5), session)).toBe("session");
    expect(main(balance(12), session)).toBe("session");
    const p = present(provider("kimi", [month, session]));
    expect(percent(p.primary!.remainingPct)).toBe("60");
    expect(unit(p.others[0])).toBe("次");
    expect(health(p, now)).toBeNull();
  });
  it("takes the tighter one of two that reach equally far", () => {
    const [gemini, other] = [
      snapshot("Gemini (weekly)", "week", 80),
      snapshot("Claude+GPT (weekly)", "week", 30),
    ];
    const five = snapshot("Gemini (5h)", "session", 2);
    expect(present(provider("antigravity", [five, gemini, other])).primary).toEqual(other);
  });
  it("does not let downloads exhaust generation credits or invent a denominator", () => {
    const p = present(
      provider(
        "suno",
        [
          balance(0, "downloads"),
          { ...snapshot("credits (1mo)", "month", 91.6), unit: "credits", total: 2500, used: 210 },
        ],
        "media",
      ),
    );
    expect(amount(p.primary!)).toBe("2,290");
    expect(aside(p)).toEqual({ share: 91.6 });
  });
  it("uses aggregate credits once, including quiet or almost-spent component pools", () => {
    const member = {
      ...snapshot("member credits (1mo)", "month", (9 / 92000) * 100),
      unit: "credits",
      total: 92000,
    };
    const gift = {
      ...snapshot("gift credits", "unknown", (20 / 67320) * 100),
      unit: "credits",
      total: 67320,
    };
    const p = present(provider("libtv", [balance(29), gift, member], "media"));
    expect(amount(p.primary!)).toBe("29");
    // A grant that is only a part of the whole is not the share of the whole.
    expect(aside(p)).toBeNull();
    const flow = present(
      provider("flow", [balance(3, "pro #1"), balance(6), balance(3, "pro #2")], "media"),
    );
    expect(amount(flow.primary!)).toBe("6");
    expect(aside(flow)).toEqual({ text: "2 个账户" });
  });
  it("keeps the reported precision for ratios, credits and currencies", () => {
    expect(percent(0.002)).toBe("<1");
    expect(percent(99.97)).toBe(">99");
    expect(amount({ ...balance(120), unit: "usd", used: 90.5 })).toBe("29.50");
    expect(amount({ ...balance(2132.69), unit: "cu" })).toBe("2,132.69");
  });
  it("does not infer recovery from time alone", () => {
    expect(resetTime(stamp, now + 1000)).toBe("等待确认");
    expect(resetTime("broken", now)).toBeNull();
    expect(resetTime(null, now)).toBeNull();
    expect(resetTime(stamp, now - 60000, true)).toBe("1 分钟后");
  });
  it("distinguishes absence, old readings, expired credentials, errors and throttling", () => {
    const p = present(provider("codex", []));
    expect(health(p, now)).toBe("暂无数据");
    expect(health({ ...p, poll: null }, now)).toBe("等待采集");
    for (const [lastStatus, message] of [
      ["auth_expired", "授权过期"],
      ["rate_limited", "采集限流"],
      ["error", "采集失败"],
    ]) {
      expect(health({ ...p, poll: { ...p.poll!, lastStatus } }, now)).toBe(message);
    }
    const quiet = present(
      provider("codex", [
        { ...snapshot("weekly (7d)", "week", 100), timestamp: "2026-11-01T10:00:00Z" },
      ]),
    );
    expect(health(quiet, now)).toBeNull();
    expect(health(quiet, now + 3600000)).toBe("数据未更新");
  });
});
