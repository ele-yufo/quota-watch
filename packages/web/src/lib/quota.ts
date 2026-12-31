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
/** "12:30 重置" but "2 小时后重置". */
export const joined = (time: string, word: string) => time + (/\d$/.test(time) ? " " : "") + word;
export function resetTime(iso: string | null, now: number, relative = false) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return null;
  const d = new Date(iso);
  const ms = d.getTime() - now;
  if (ms <= 0) return "等待确认";
  if (relative) {
    const mins = Math.ceil(ms / 60_000),
      hours = Math.floor(mins / 60);
    if (hours >= 24)
      return (
        Math.floor(hours / 24) + " 天" + (hours % 24 ? " " + (hours % 24) + " 小时" : "") + "后"
      );
    return (
      (hours > 0 ? hours + " 小时" : "") +
      (mins % 60 ? (hours ? " " + (mins % 60) + " 分" : (mins % 60) + " 分钟") : "") +
      "后"
    );
  }
  const today = new Date(now);
  const tomorrow = new Date(now);
  tomorrow.setDate(today.getDate() + 1);
  const prefix =
    d.toDateString() === today.toDateString()
      ? "今天"
      : d.toDateString() === tomorrow.toDateString()
        ? "明天"
        : calendar(d);
  return prefix + " " + clock(d);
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
