import { calendar, health, joined, remaining, resetTime, type Channel } from "./quota";
import type { Level } from "./tone";
import { isBare, isSum, lasts, outlook, roughly, type Point } from "./trend";
import type { Pace } from "./types";

const day = 86_400_000;
/** What the whole length of a bar stands for. */
export const horizon = 28;

/** How far an account gets: the one measure that credits, compute units and money share. */
export type Runway = {
  /** Part of the four weeks it lasts. */
  reach: number;
  text: string;
  level: Level;
  /** What cannot be vouched for: a failed or an old reading. */
  issue: boolean;
  /** Practically nothing left. */
  spent: boolean;
  /** When it is filled up again, if it runs out before that. */
  back?: { from: number; text: string };
};

/** Too little to do anything with: next to nothing of what there was in a month, or a
    handful of credits, however long they have been lying there. */
export const isSpent = (p: Channel, left: number, month?: Pace, points: Point[] = []) =>
  isBare(left, Math.max(month?.high ?? 0, ...points.map((x) => x[1]))) ||
  (p.primary?.unit === "credits" && p.primary.windowKind === "balance" && left < 5);

/** The next date on which something is granted again. */
function refill(p: Channel, now: number) {
  const times = p.windows.map((w) => Date.parse(w.resetAt ?? "")).filter(Number.isFinite);
  const next = times.filter((t) => t > now);
  return { at: next.length ? Math.min(...next) : Infinity, due: times.length > next.length };
}
function again(at: number, now: number, relative: boolean) {
  const days = (at - now) / day;
  if (days < 1) return joined(resetTime(new Date(at).toISOString(), now, relative)!, "重置");
  return relative ? `${Math.round(days)} 天后重置` : calendar(new Date(at)) + "重置";
}

/** Credits, compute units and money have no common size, but all of them last some time. */
export function runway(
  p: Channel,
  points: Point[],
  now: number,
  relative = false,
  month?: Pace,
): Runway {
  const issue = health(p, now);
  const none = {
    reach: 0,
    text: issue ?? "",
    level: issue ? "less" : "fine",
    issue: !!issue,
    spent: false,
  } as const;
  if (!p.primary) return none;
  const left = points.at(-1)?.[1] ?? remaining(p.primary);
  const { at, due } = refill(p, now);
  const back = {
    from: Math.min(1, (at - now) / day / horizon),
    text: at < Infinity ? again(at, now, relative) : due ? "重置时间等待确认" : "",
  };
  if (isSpent(p, left, month, points))
    return {
      ...none,
      text: issue ?? (left > 0 ? "几乎用完" : "用完了"),
      level: "low",
      spent: true,
      back: back.text ? back : undefined,
    };
  if (!points.length) return none;
  // A limit with a date of its own is told as in its detail.
  const read = points.at(-1)![0];
  const o = isSum(p.primary) ? null : outlook(points, read, p.primary);
  const days = isSum(p.primary)
    ? lasts(points, p.primary.windowKind === "balance", month)
    : o && (o.empty - read) / day;
  if (days === null)
    return {
      ...none,
      text: issue ?? (at < Infinity || !due ? "用满一天后估算" : "暂时估不出"),
      back: back.text ? back : undefined,
    };
  const until = now + days * day;
  // Whatever is left on the day of a refill, there is more after it.
  if (at <= until && at < Infinity)
    return { ...none, reach: 1, text: issue ?? `够用到 ${back.text}` };
  return {
    ...none,
    reach: Math.min(1, days / horizon),
    text: issue ?? (days === Infinity ? "最近没用过" : `还能用${roughly(days)}`),
    level: issue ? "less" : days < 2 ? "low" : days < 7 ? "less" : "fine",
    back: back.text ? back : undefined,
  };
}

/** What stands beside the name: the share of a grant if that is all there is, or how many
    accounts or machines it is about. */
export function aside(p: Channel): { text: string } | { share: number } | null {
  const w = p.primary;
  if (!w) return null;
  const running = /^(\d+)(?: active$|× )/.exec(p.poll?.plan ?? "");
  if (running) return { text: `${running[1]} 台运行中` };
  if (p.providerType === "flow") {
    const accounts = /^(\d+) accounts?$/.exec(p.poll?.plan ?? "")?.[1] ?? p.others.length;
    return Number(accounts) > 0 ? { text: `${accounts} 个账户` } : null;
  }
  const grant = p.windows.find(
    (x) => x.windowKind === "month" && x.total > 0 && Math.abs(remaining(x) - remaining(w)) < 0.5,
  );
  return grant ? { share: grant.remainingPct } : null;
}
