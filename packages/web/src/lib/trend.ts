import { calendar, health, moment, percent, wait, type Channel } from "./quota";
import type { LatestSnapshot, Pace, Trends } from "./types";

export type Point = [time: number, value: number];
const hour = 3_600_000;
const day = 24 * hour;

export const valueOf = (
  w: Pick<LatestSnapshot, "used" | "total" | "remainingPct">,
  kind: string,
) => (kind === "balance" ? Math.max(0, w.total - w.used) : w.remainingPct);
/** The last seven days of the main limit or balance, up to when it was last read.
    Only changes are kept: until the next point a value has stayed as it was. */
export function recent(trend: Trends[string] | undefined, p: Channel): Point[] {
  const w = p.primary;
  if (!trend || !w || trend.name !== w.windowName) return [];
  const at = Date.parse(w.timestamp);
  const value = valueOf(w, w.windowKind);
  const until = Math.max(at, Date.parse(p.poll?.lastOkAt ?? "") || 0);
  return [...trend.points.filter(([t]) => t < at), [at, value], [until, value]];
}
/** Pieces between which something was added: a reset, or a payment.
    `money` is a balance of any size, everything else a percentage. */
export function cycles(points: Point[], money = false): Point[][] {
  const out: Point[][] = [];
  points.forEach((p, i) => {
    // A rounding step up of one percent is no reset, nor a small refund a payment.
    const before = points[i - 1]?.[1];
    if (before === undefined || p[1] - before > (money ? Math.max(0.005, before * 0.02) : 1.5))
      out.push([p]);
    else out.at(-1)!.push(p);
  });
  return out;
}
type Limit = Pick<LatestSnapshot, "windowName" | "windowKind" | "resetAt">;
/** Something that is used up rather than reset: a balance, or a grant without a date. */
export const isSum = (w: Pick<Limit, "windowKind" | "resetAt">) =>
  w.windowKind === "balance" || (w.windowKind === "month" && !w.resetAt);

/** Less than a hundredth of what there has been: nobody can do anything with that. */
export const isBare = (left: number, high: number) => left <= 0 || left < high * 0.01;
/** What was spent, whatever was added in between, and on how many days until the last
    reading there was anything to spend: an account that lay empty says nothing about its use. */
export function paceOf(points: Point[], until: number, money = true, high = 0): Pace {
  high = Math.max(high, ...points.map((p) => p[1]));
  let days = 0;
  points.forEach(([t, v], i) => {
    if (!isBare(v, high)) days += Math.max(0, (points[i + 1]?.[0] ?? until) - t) / day;
  });
  const spent = cycles(points, money).reduce(
    (sum, own) => sum + Math.max(0, own[0][1] - own.at(-1)![1]),
    0,
  );
  return { spent, days, high };
}
/** How many days a sum lasts: at the pace of the last seven, or of the last thirty if it
    was hardly used in these. Infinity if nobody uses it, null as long as nobody can tell.
    The points end when it was last read: nothing is known of the time after that. */
export function lasts(points: Point[], money = true, month?: Pace) {
  if (!points.length) return null;
  const [until, left] = points.at(-1)!;
  const week = paceOf(points, until, money, month?.high);
  if (isBare(left, week.high)) return 0;
  if (until - points[0][0] < day) return null;
  // One large payment is no pace, however many steps it was charged in.
  let times = 0;
  let since = -Infinity;
  points.forEach(([t, v], i) => {
    if (!i || v >= points[i - 1][1] || t - since < 3 * hour) return;
    times++;
    since = t;
  });
  const per = ({ spent, days }: Pace) => spent / Math.max(1, days);
  let pace = times > 1 ? per(week) : 0;
  if (month && (times < 2 || week.days < 2)) pace = per(month);
  // What was put in a few days ago may go faster than the little there was before.
  const own = paceOf(cycles(points, money).at(-1)!, until, money, week.high);
  if (times > 1 && own.days >= 2) pace = Math.max(pace, per(own));
  return pace > 0 ? left / pace : Infinity;
}

/** When the present window of a limit began: a reset shows in the readings only
    if something had been used before it. */
function began({ windowName, windowKind, resetAt }: Limit) {
  const reset = Date.parse(resetAt ?? "");
  if (!Number.isFinite(reset) || windowKind === "balance" || windowKind === "unknown")
    return -Infinity;
  if (windowKind === "month") {
    const d = new Date(reset);
    d.setMonth(d.getMonth() - 1);
    // There is no 31 February.
    if (d.getDate() !== new Date(reset).getDate()) d.setDate(0);
    return d.getTime();
  }
  const hours = Number(/\((\d+)h\)/.exec(windowName)?.[1] ?? 5);
  return reset - (windowKind === "session" ? hours * hour : windowKind === "day" ? day : 7 * day);
}
/** What the pace in the present window, over the last days at most, leads to.
    Null as long as there is too little to go by. */
export function outlook(points: Point[], now: number, w: Limit, month?: Pace) {
  const { windowKind: kind, resetAt } = w;
  if (isSum(w)) {
    const days = lasts(points, kind === "balance", month);
    return days && days < Infinity ? { empty: now + days * day, short: false, left: 0 } : null;
  }
  const own = cycles(points).at(-1);
  if (!own?.length) return null;
  // A period of an unusual length may seem to begin only later: then it does not help.
  const opened = began(w) <= now ? began(w) : -Infinity;
  // Three days for a week; what has to last a month is used less evenly.
  const from = Math.max(own[0][0], now - (kind === "month" ? 7 : 3) * day, opened);
  const held = (own.findLast(([t]) => t <= from) ?? own[0])[1];
  // A window begins full, also if nobody saw it: the reset may have been too small
  // to notice, or have passed while nothing was collected. What is given once for a
  // while is stored as a month too, so there a rise has to show.
  const start =
    from !== opened
      ? held
      : kind === "month"
        ? Math.max(held, ...own.filter(([t]) => t > from).map(([, v]) => v))
        : 100;
  const left = own.at(-1)![1];
  const span = now - from;
  // A few hours of work are not the pace of a week: that has nights in it.
  if (span < (kind === "session" ? hour / 2 : kind === "day" ? 3 * hour : day)) return null;
  const pace = Math.max(0, (start - left) / span);
  const empty = pace > 0 ? now + left / pace : Infinity;
  const reset = resetAt ? Date.parse(resetAt) : NaN;
  if (!(reset > now)) return null;
  return { empty, short: empty < reset, left: Math.max(0, left - pace * (reset - now)) };
}
export type Outlook = ReturnType<typeof outlook>;

/** A number of days, as roughly as it can be known. */
export function roughly(days: number) {
  if (days < 1) return "不到 1 天";
  if (days < 13.5) return `约 ${Math.round(days)} 天`;
  if (days < 59.5) return `约 ${Math.round(days / 7)} 周`;
  return days <= 90 ? `约 ${Math.round(days / 30)} 个月` : " 3 个月以上";
}
/** How long it lasts, as exactly as anybody can tell: not the minute hours ahead, nor the
    hour days ahead. A reset that is less than `slack` later comes in time. */
export function lasting(empty: number, now: number) {
  const span = empty - now;
  if (span > 2 * day) return { words: `约 ${wait(empty, now)}`, slack: day };
  // Never as long in words as a reset two days ahead.
  if (span > day) return { words: span < 1.5 * day ? "约 1 天" : "不到 2 天", slack: day / 2 };
  if (span > hour)
    return { words: `约 ${wait(now + Math.round(span / hour) * hour, now)}`, slack: hour };
  return { words: `约 ${wait(empty, now)}`, slack: hour / 12 };
}
/** It runs out before the reset, by more than can be told. */
export const fallsShort = (o: Outlook, w: LatestSnapshot, now: number) =>
  !!o?.short &&
  !isSum(w) &&
  !(Date.parse(w.resetAt ?? "") - o.empty < lasting(o.empty, now).slack);
/** The same in a few words. A balance may be filled up again on the day of `refill`. */
export function foretell(
  o: Outlook,
  w: LatestSnapshot,
  now: number,
  full = false,
  refill = Infinity,
) {
  if (!o) return null;
  const span = o.empty - now;
  if (isSum(w)) {
    if (refill === Infinity) return `照这速度还能用${roughly(span / day)}`;
    const { words, slack } = lasting(o.empty, now);
    return refill - o.empty < slack ? "照这速度够用到重置" : `照这速度还能用${words}`;
  }
  if (w.remainingPct <= 0) return null;
  if (!o.short) return `照这速度，重置时还剩约 ${percent(o.left)}%`;
  if (!fallsShort(o, w, now)) return "照这速度刚够用到重置";
  const words = `照这速度还能用${lasting(o.empty, now).words}`;
  // Between one day and two the count and the date would not agree.
  if (!full || (span > day && span <= 2 * day)) return words;
  const date = new Date(o.empty);
  if (span > hour) date.setMinutes(Math.floor(date.getMinutes() / 10) * 10, 0, 0);
  const then = span > day ? calendar(date) : moment(date, now);
  return `${words}，到${/^\d/.test(then) ? " " : ""}${then}`;
}
/** Nothing is foretold from readings that are out of date. */
export const outlookOf = (p: Channel, points: Point[], now: number, month?: Pace) =>
  p.primary && points.length && !health(p, now) ? outlook(points, now, p.primary, month) : null;

/** Lines and the areas below them in a 100 by 100 box, broken at every reset. */
export function curve(
  points: Point[],
  from: number,
  to: number,
  [low, high]: [number, number] = [0, 100],
  money = false,
) {
  const f = (n: number) => String(+n.toFixed(2));
  const x = (t: number) => f(Math.min(100, Math.max(0, ((t - from) / (to - from)) * 100)));
  const y = (v: number) => f(100 - Math.min(1, Math.max(0, (v - low) / (high - low || 1))) * 100);
  let line = "";
  let area = "";
  const list = cycles(points, money);
  list.forEach((own, i) => {
    const end = list[i + 1]?.[0][0] ?? own.at(-1)![0];
    const path =
      own.map(([t, v], k) => (k ? `H${x(t)}V${y(v)}` : `M${x(t)} ${y(v)}`)).join("") + `H${x(end)}`;
    line += path;
    area += `${path}V100H${x(own[0][0])}Z`;
  });
  return { line, area };
}
