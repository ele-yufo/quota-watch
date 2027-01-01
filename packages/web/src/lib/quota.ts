import {
  WINDOW_KIND_ORDER,
  type LatestSnapshot as Window,
  type QuotaApiProvider as Provider,
} from "./types";

export const formatNumber = (n: number, digits = 0) =>
  n.toLocaleString("en-US", { maximumFractionDigits: digits });
export function percent(n: number) {
  if (n > 0 && n < 1) return "<1";
  if (n > 99 && n < 100) return ">99";
  return String(Math.round(n));
}
export function remaining(w: Window) {
  // A provider can report a more precise fraction than its rounded usage.
  // Balances, in contrast, have no denominator (some return 100 for any amount).
  return w.windowKind === "balance"
    ? Math.max(0, w.total - w.used)
    : w.total > 0
      ? (w.total * w.remainingPct) / 100
      : 0;
}
export const isDownloads = (w: Window) => w.windowName === "downloads";
export function unit(w: Window) {
  if (isDownloads(w)) return "次";
  return (
    (
      {
        credits: "积分",
        requests: "次",
        cu: "CU",
        tokens: "tokens",
        cny: "元",
        usd: "美元",
        percent: "%",
      } as Record<string, string>
    )[w.unit] ?? w.unit
  );
}
export function amount(w: Window, n = remaining(w)) {
  if (["usd", "cny", "cu"].includes(w.unit))
    return n > 0 && n < 0.005
      ? "<0.01"
      : n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (w.unit === "percent") return percent(n);
  return n > 0 && n < 0.005 ? "<0.01" : formatNumber(n, w.unit === "credits" ? 2 : 0);
}

export function label(w: Window): string {
  const name = w.windowName;
  const scope = name.match(/^weekly (.+?) \(7d\)$/i)?.[1];
  if (scope) return scope.charAt(0).toUpperCase() + scope.slice(1) + " 专项周额度";
  const preset: Record<string, string> = {
    "weekly (7d)": "周额度",
    "monthly (1mo)": "月额度",
    "daily (24h)": "每日额度",
    downloads: "下载",
    "gift credits": "赠送",
    "credits (1mo)": "月度积分",
    "credits (1yr)": "年度积分",
    credits: "可用余额",
    "current period": "本期",
  };
  if (/^member credits/.test(name)) return "会员" + (name.match(/ #\d+/)?.[0] ?? "");
  if (/^balance \(/.test(name)) return "可用余额";
  if (/^session \(\d+h\)/.test(name)) return name.replace(/^session \((\d+)h\)/, "$1 小时");
  return (
    preset[name] ?? name.replace(/\s+\(weekly\)$/, " 周额度").replace(/ \((\d+)h\)$/, " $1 小时")
  );
}
/** A limit for one model only, beside the general one. */
export function scoped(p: Pick<Provider, "providerType">, w: Window) {
  return p.providerType === "claude" && /^weekly .+ \(7d\)$/i.test(w.windowName);
}

/** How far a limit reaches. The one that reaches furthest stands for its service: it decides
    how much can be done at all, a shorter one only how fast. */
export const reach = (w: Window) =>
  /^(unknown|balance)$/.test(w.windowKind) ? -1 : WINDOW_KIND_ORDER[w.windowKind];

export function present(p: Provider) {
  const category =
    p.category === "gpu"
      ? "gpu"
      : p.category === "media" || String(p.category) === "diffusion"
        ? "media"
        : "llm";
  const windows = p.windows
    .filter((w) => [w.remainingPct, w.used, w.total].every(Number.isFinite))
    .sort(
      (a, b) => (WINDOW_KIND_ORDER[a.windowKind] ?? 9) - (WINDOW_KIND_ORDER[b.windowKind] ?? 9),
    );
  // A reported 0/0 with zero remaining is an exhausted cap, not a missing window.
  const limits = windows.filter((w) => w.windowKind !== "balance" && !scoped(p, w));
  const mainBalance = windows.find(
    (w) => w.windowKind === "balance" && /^balance \(/.test(w.windowName),
  );
  const main = limits.reduce<Window | undefined>(
    (a, b) =>
      !a || reach(b) > reach(a) || (reach(b) === reach(a) && b.remainingPct < a.remainingPct)
        ? b
        : a,
    undefined,
  );
  const primary =
    category === "llm"
      ? (main ?? windows[0])
      : (mainBalance ?? windows.find((w) => !isDownloads(w)) ?? windows[0]);
  return { ...p, category, windows, primary, others: windows.filter((w) => w !== primary) };
}
export type Channel = ReturnType<typeof present>;

export function health(p: Channel, now: number) {
  switch (p.poll?.lastStatus) {
    case "auth_expired":
      return "授权过期";
    case "rate_limited":
      return "采集限流";
    case "error":
      return p.poll.network ? "网络异常" : "采集失败";
  }
  if (!p.poll) return "等待采集";
  if (!p.primary) return "暂无数据";
  if (!p.poll.lastOkAt || !(Date.parse(p.poll.lastOkAt) > now - 10 * 60_000)) return "数据未更新";
  return null;
}
const pad = (n: number) => String(n).padStart(2, "0");
export function clock(date: Date, seconds = false) {
  return (
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes()) +
    (seconds ? ":" + pad(date.getSeconds()) : "")
  );
}
export function calendar(date: Date) {
  return date.getMonth() + 1 + "月" + date.getDate() + "日";
}
const midnight = (t: number) => new Date(t).setHours(0, 0, 0, 0);
/** How long until then, as finely as it matters: from two days on whole ones, counted by the
    calendar as people do, from ten hours on whole hours. */
export function wait(until: number, now: number) {
  const mins = Math.ceil((until - now) / 60_000);
  const hours = Math.floor(mins / 60);
  if (until - now >= 48 * 3_600_000) return `${Math.round((midnight(until) - midnight(now)) / 86_400_000)} 天`;
  if (hours >= 24) {
    const rest = Math.min(23, Math.round(mins / 60) - 24);
    return rest ? `1 天 ${rest} 小时` : "1 天";
  }
  if (hours >= 10) return `${Math.round(mins / 60)} 小时`;
  if (hours < 1) return `${mins} 分钟`;
  return `${hours} 小时${mins % 60 ? ` ${mins % 60} 分` : ""}`;
}
/** The moment itself: "15:23" today, "明天 05:00", "1月7日 05:00". */
export function moment(date: Date, now: number) {
  const days = Math.round((midnight(date.getTime()) - midnight(now)) / 86_400_000);
  return (days ? (days === 1 ? "明天 " : calendar(date) + " ") : "") + clock(date);
}
/** When a limit returns: "6 天后重置", and in full "6 天后重置（1月7日 05:00）". */
export function returns(iso: string | null, now: number, word = "重置", full = false) {
  const at = Date.parse(iso ?? "");
  if (!Number.isFinite(at)) return null;
  if (at <= now) return `${word}时间待确认`;
  return `${wait(at, now)}后${word}` + (full ? `（${moment(new Date(at), now)}）` : "");
}
export function detailsTime(iso?: string | null) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return "暂无记录";
  const d = new Date(iso);
  return calendar(d) + " " + clock(d, true);
}
const plain = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** The plan as the service names it, or what it says about accounts and machines. */
export function planText(p: Channel) {
  const plan = p.poll?.plan;
  // Some give their own name for an answer.
  if (
    !plan ||
    [p.displayName, p.providerType, p.providerType + "code"].some((x) => plain(x) === plain(plan))
  )
    return;
  return plan
    .replace(/^[a-z]/, (c) => c.toUpperCase())
    .replace(/^(\d+) accounts?$/, "$1 个账户")
    .replace(/^(\d+) active$/, "$1 台运行中")
    .replace(/^(\d+)× · (.+)\/hr$/, (_, n, rate) => {
      const price = /^[\d.]+$/.test(rate) && p.primary ? `${rate} ${unit(p.primary)}` : rate;
      return `${n} 台运行中 · ${price}/小时`;
    });
}
