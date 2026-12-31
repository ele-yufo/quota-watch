import { label, reach, scoped, type Channel } from "./quota";
import type { LatestSnapshot as Window } from "./types";

/** Whom a limit is for, when not for everything, and how often it is filled up again. */
export function naming(w: Window): { scope?: string; period: string } {
  const name = w.windowName;
  const hours = Number(name.match(/\((\d+)h\)/)?.[1]);
  const period =
    hours > 0 && (w.windowKind === "session" || (w.windowKind === "day" && hours !== 24))
      ? `${hours} 小时`
      : { day: "每天", week: "每周", month: "每月" }[w.windowKind as string];
  if (!period) return { period: /^balance \(/.test(name) ? "余额" : label(w) };
  // What is left of the name without the words for its period.
  const scope = name
    .replace(/\s*\([^)]*\)$/, "")
    .replace(/^((session|daily|weekly|monthly|member|credits)\b\s*)+/i, "");
  return {
    scope: scope ? scope.charAt(0).toUpperCase() + scope.slice(1) : undefined,
    period,
  };
}

const returnsAt = (w: Window) => Date.parse(w.resetAt ?? "") || Infinity;
/** Of those that are used up the last to return. */
const last = (list: Window[]) =>
  list
    .filter((w) => w.remainingPct <= 0)
    .reduce<Window | undefined>((a, b) => (a && returnsAt(a) >= returnsAt(b) ? a : b), undefined);
/** The limits for one group of models. Those that name no group are for all of them,
    those of a single model for none. */
const within = (p: Channel, scope?: string) =>
  p.windows.filter(
    (w) =>
      w.windowKind !== "balance" && !scoped(p, w) && [scope, undefined].includes(naming(w).scope),
  );
/** What a group of models waits for. */
const blocked = (p: Channel, scope?: string) => last(within(p, scope));
/** The shorter limit that keeps a service from being used although there is room in the
    main one. Of two groups of models one that can be used is enough. */
export function stopped(p: Channel): Window | undefined {
  if (!p.primary || p.primary.remainingPct <= 0) return;
  const named = p.windows.filter((w) => !scoped(p, w)).flatMap((w) => naming(w).scope ?? []);
  const each = (named.length ? [...new Set(named)] : [undefined]).map((x) => blocked(p, x));
  return each.reduce((a, b) => (a && b ? (returnsAt(b) < returnsAt(a) ? b : a) : undefined));
}
/** The limit that has to return before a service can be used again. */
export const awaited = (p: Channel) =>
  p.primary && p.primary.remainingPct <= 0
    ? last([p.primary, ...within(p, naming(p.primary).scope)])
    : stopped(p);

/** The limits beside the main one: first those that are for the same models, and of these
    the one that reaches furthest. */
export function lesser(p: Channel): Window[] {
  if (!p.primary) return [];
  const { scope } = naming(p.primary);
  const other = (w: Window) => Number(naming(w).scope !== scope);
  return [...p.others].sort((a, b) => other(a) - other(b) || reach(b) - reach(a));
}
