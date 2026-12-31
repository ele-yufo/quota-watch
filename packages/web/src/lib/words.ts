import {
  amount,
  health,
  joined,
  percent,
  reach,
  remaining,
  resetTime,
  scoped,
  unit,
  type Channel,
} from "./quota";
import { levelOf, type Level } from "./tone";
import { foretell, outlookOf, type Point } from "./trend";
import type { LatestSnapshot as Window } from "./types";
import { awaited, lesser, naming, stopped } from "./windows";

/** The one thing to know about a model beside how much is left of it. `more` goes where
    there is no room for all of it, `of` is the limit that all of it is about. */
export type Phrase = { text: string; more?: string; level?: Level; of?: Window };

const until = (iso: string | null, now: number, relative: boolean, word: string) => {
  const time = resetTime(iso, now, relative);
  if (!time) return;
  return time === "等待确认" ? `${word}时间待确认` : joined(time, word);
};
const isBalance = (w: Window) => w.windowKind === "balance";
const gone = (w: Window) => (isBalance(w) ? remaining(w) : w.remainingPct) <= 0;
/** Of what cannot be used in any case, because a limit that reaches further is used up,
    nothing more has to be said. */
const moot = (x: Window, all: Window[]) =>
  !isBalance(x) &&
  all.some((y) => {
    if (y === x || isBalance(y) || !gone(y)) return false;
    const [mine, its] = [naming(x).scope, naming(y).scope];
    if (its && its !== mine) return false;
    return reach(y) > reach(x) || (reach(y) === reach(x) && (!gone(x) || its !== mine));
  });
const others = (p: Channel) => lesser(p).filter((x) => !moot(x, p.windows));
/** Whom a limit is for has to be said unless all of them are for the same models. */
function calling(p: Channel) {
  const limits = p.windows.filter((w) => !isBalance(w));
  const groups = new Set(limits.flatMap((w) => (scoped(p, w) ? [] : (naming(w).scope ?? []))));
  const [only] = groups.size === 1 ? groups : [];
  return (w: Window) => {
    const { scope, period } = naming(w);
    return scope && scope !== only ? `${scope} ${period}` : period;
  };
}

const left = (x: Window, call: (w: Window) => string) => `${call(x)}剩 ${percent(x.remainingPct)}%`;

export function phrase(p: Channel, points: Point[], now: number, relative = false): Phrase {
  const w = p.primary;
  const state = health(p, now);
  if (!w || state) return { text: state ?? "暂无数据", level: "less" };
  if (w.remainingPct <= 0)
    return { text: until((awaited(p) ?? w).resetAt, now, relative, "恢复") ?? "已用完", of: w };
  const call = calling(p);
  const spent = (x: Window, name: string): Phrase => {
    const back = until(x.resetAt, now, relative, "恢复")?.replace("今天 ", "");
    return { text: `${name}用完`, more: back && `，${back}`, level: "low", of: x };
  };
  // What keeps it from being used, though there is room in the main limit.
  const held = stopped(p);
  if (held) return spent(held, naming(held).period);
  const ahead = outlookOf(p, points, now);
  const soon = ahead?.short && foretell(ahead, w, now, relative);
  if (soon) return { text: soon.replace(/^照这速度 ?/, "预计 "), level: "less" };
  // Some of its models have to wait, or will have to before long. That there is little left
  // of a few hours is nothing to act on.
  const [low] = others(p)
    .filter((x) => !isBalance(x))
    .filter((x) => gone(x) || (x.windowKind !== "session" && levelOf(x.remainingPct) !== "fine"))
    .sort((a, b) => a.remainingPct - b.remainingPct);
  if (low && gone(low)) return spent(low, call(low));
  if (low) return { text: left(low, call), level: levelOf(low.remainingPct), of: low };
  return { text: until(w.resetAt, now, relative, "重置") ?? call(w), of: w };
}

/** What there is of the limits beside the main one, and beside one that is spoken of already. */
export function beside(p: Channel, said?: Window): string {
  const call = calling(p);
  return others(p)
    .filter((x) => x !== said)
    .map((x) => {
      if (!isBalance(x)) return gone(x) ? `${call(x)}用完` : left(x, call);
      const sign = { cny: "¥", usd: "$" }[x.unit as string];
      return `${naming(x).period} ${sign ? sign + amount(x) : `${amount(x)} ${unit(x)}`}`;
    })
    .join("，");
}

/** All of it, as it is read out: which limit the number is for, the phrase, and the others. */
export function aloud(p: Channel, points: Point[], now: number, relative = false): string {
  const { text, more = "", of } = phrase(p, points, now, relative);
  const w = p.primary;
  if (!w || health(p, now)) return text;
  const name = calling(p)(w);
  const time = of === w ? text : until(w.resetAt, now, relative, "重置");
  const main = !time || time === name ? name : `${name} ${time}`;
  return [main, of !== w && text + more, beside(p, of)].filter(Boolean).join("，");
}
