import { calendar, health, joined, label, percent, resetTime, type Channel } from "./quota";
import type { TokenRange, TokenUsageSummary } from "./types";
import { levelOf, type Level } from "./tone";
import { type Metric } from "./usage";
import { awaited, stopped } from "./windows";

/** The one sentence a glance is for, and up to two lines that go with it. */
export type Statement = { who?: string; what: string; notes: string[] };
export const aloud = ({ who, what, notes }: Statement) =>
  [who ? `${who} ${what}` : what, ...notes].join("，");

/** The part of a sentence, or of a line under it, that says how much is left. */
export function stress(text: string): { text: string; level?: Level }[] {
  return text
    .split(/((?:[<>]?\d+%)|快?用完了)/)
    .map((part, i): { text: string; level?: Level } => {
      if (i % 2 === 0) return { text: part };
      if (part.endsWith("了") || part[0] === "<") return { text: part, level: "low" };
      return { text: part, level: levelOf(parseInt(part.replace(">", ""))) };
    })
    .filter((part) => part.text);
}

/** Claude's own weekly limit sits next to weekly limits for single models. */
export function windowTitle(p: Channel, w: Channel["windows"][number]) {
  return p.providerType === "claude" &&
    w.windowName === "weekly (7d)" &&
    p.windows.some((x) => x !== w && x.windowKind === "week")
    ? "通用周额度"
    : label(w);
}
const resets = (iso: string | null, now: number, relative: boolean, word = "重置") => {
  const time = resetTime(iso, now, relative);
  return !time ? null : time === "等待确认" ? "重置时间等待确认" : joined(time, word);
};
/** A login that has run out, or a reading that is no longer recent, says nothing about now. */
const current = (p: Channel, now: number) =>
  !!p.primary &&
  p.poll?.lastStatus !== "auth_expired" &&
  Date.parse(p.poll?.lastOkAt ?? "") > now - 10 * 60_000;
const lines = (...notes: (string | null | false)[]) => notes.filter((s): s is string => !!s);
/** Which shorter limit is used up, and when it is back. */
const pause = (p: Channel, w: Channel["windows"][number], now: number, relative: boolean) => {
  const name = windowTitle(p, w);
  const said = `${name}${name.endsWith("额度") ? "" : "额度"}用完`;
  return lines(said, resets(w.resetAt, now, relative, "恢复")).join("，");
};
const left = (p: Channel) => p.primary!.remainingPct;

/** `beside` is what there is of the other limits, `ahead` what to say when there are none. */
export function aboutOne(
  p: Channel,
  now: number,
  relative = false,
  ahead: string | null = null,
  beside = "",
): Statement {
  const w = p.primary;
  if (!w) return { who: p.displayName, what: health(p, now) ?? "暂无数据", notes: [] };
  if (w.remainingPct <= 0) {
    const notes = lines(
      current(p, now) ? windowTitle(p, w) : health(p, now),
      resets(awaited(p)!.resetAt, now, relative, "恢复"),
    );
    return {
      who: p.displayName,
      what: "用完了",
      notes: beside && current(p, now) ? [notes.join("，"), beside] : notes,
    };
  }
  const stop = current(p, now) && stopped(p);
  if (stop)
    return {
      who: p.displayName,
      what: `还剩 ${percent(w.remainingPct)}%`,
      notes: [
        lines(windowTitle(p, w), resets(w.resetAt, now, relative)).join("，"),
        lines(pause(p, stop, now, relative), beside).join("，"),
      ],
    };
  const more = beside || ahead;
  return {
    who: p.displayName,
    what: `还剩 ${percent(w.remainingPct)}%`,
    notes:
      more && current(p, now)
        ? [lines(windowTitle(p, w), resets(w.resetAt, now, relative)).join("，"), more]
        : lines(
            windowTitle(p, w),
            current(p, now) ? resets(w.resetAt, now, relative) : health(p, now),
          ),
  };
}

export function aboutAll(models: Channel[], now: number, relative = false): Statement {
  const known = models.filter((p) => p.primary).sort((a, b) => left(a) - left(b));
  if (!known.length) return { what: "还没有读数", notes: [] };
  const out = known.filter((p) => left(p) <= 0);
  const low = known.filter((p) => left(p) > 0 && levelOf(left(p)) === "low");
  const paused = known.filter((p) => stopped(p) && current(p, now));
  const fine = known.filter((p) => levelOf(left(p)) !== "low" && !stopped(p) && current(p, now));
  /** What the sentence cannot vouch for, apart from the one it already speaks of. */
  const unsure = (said?: Channel) => {
    const list = models.filter((p) => p !== said && !current(p, now));
    return list.length > 1
      ? `${list.length} 个模型没有最新读数`
      : list.length > 0 && `${list[0].displayName} ${health(list[0], now)}`;
  };
  const together = (...parts: (string | false)[]) => lines(...parts).join("，");
  /** Who has to wait for a shorter limit, apart from the one it already speaks of. */
  const waiting = (said?: Channel, full = false) => {
    const list = paused.filter((p) => p !== said);
    if (list.length > 1)
      return !out.length && low.length > 1 && list.every((p) => low.includes(p))
        ? `其中 ${list.length} 个暂时用不了`
        : `${list.length} 个模型暂时用不了`;
    return (
      list.length > 0 &&
      `${list[0].displayName} ${full ? pause(list[0], stopped(list[0])!, now, relative) : "暂时用不了"}`
    );
  };
  /** One of them in full, or both in short. */
  const besides = (said?: Channel) => {
    const old = unsure(said);
    return together(waiting(said, !old), old);
  };
  const missing = together(waiting(), unsure());
  /** Who of these is back before the others. */
  const earliest = (list: Channel[]) => {
    const next = list
      .map((p) => ({ p, at: awaited(p)!.resetAt }))
      .filter((x) => x.at && Date.parse(x.at) > now)
      .sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!));
    // Only the first of all of them when every one has a time.
    const first = next.length === list.length ? " 最早，" : " ";
    return (
      next.length > 0 &&
      `${next[0].p.displayName}${first}${resets(next[0].at, now, relative, "恢复")}`
    );
  };

  if (out.length) {
    const next = low[0];
    const others = together(waiting(next), unsure());
    const rest = next
      ? `${next.displayName} 只剩 ${percent(left(next))}%${paused.includes(next) ? "，暂时用不了" : ""}`
      : fine.length > 0 &&
        (others
          ? `${fine.length} 个模型能用`
          : `其余 ${fine.length} 个模型${fine.length > 1 ? "都" : ""}能用`);
    if (out.length === 1)
      return {
        who: out[0].displayName,
        what: "用完了",
        notes: lines(
          resets(awaited(out[0])!.resetAt, now, relative, "恢复"),
          together(rest, others),
        ),
      };
    return {
      what: `${out.length} 个模型用完了`,
      notes: lines(earliest(out), together(rest, others)),
    };
  }
  if (low.length === 1 || (!low.length && fine.length === 1)) {
    const one = low[0] ?? fine[0];
    const { who, what, notes } = aboutOne(one, now, relative);
    const others = besides(one);
    return {
      who,
      what: low.length ? what.replace("还剩", "只剩") : what,
      notes: others ? lines(notes.at(-1)!, others) : notes,
    };
  }
  if (!low.length && !fine.length && paused.length) {
    const [one, ...more] = paused;
    if (more.length)
      return {
        what: `${paused.length} 个模型暂时用不了`,
        notes: lines(earliest(paused), unsure()),
      };
    return {
      who: one.displayName,
      what: "暂时用不了",
      notes: lines(
        pause(one, stopped(one)!, now, relative),
        unsure(one) || `${windowTitle(one, one.primary!)}还剩 ${percent(left(one))}%`,
      ),
    };
  }
  // The lowest of those the sentence is about.
  const lowest = low[0] ?? fine[0] ?? known[0];
  const least = `${lowest.displayName} 最少，还剩 ${percent(left(lowest))}%`;
  const time = resets(lowest.primary!.resetAt, now, relative);
  if (low.length)
    return { what: `${low.length} 个模型快用完了`, notes: lines(least, besides() || time) };
  if (!fine.length)
    return models.length === 1
      ? aboutOne(models[0], now, relative)
      : { what: "没有最新读数", notes: known.length > 1 ? [`上次读到 ${least}`] : lines(missing) };
  return {
    what: `${fine.length} 个模型${missing ? "" : "都"}能用`,
    notes: lines(least, besides() || time),
  };
}

const spans: Record<TokenRange, string> = {
  today: "今天",
  "7d": "这\u00a07\u00a0天",
  "30d": "这\u00a030\u00a0天",
  all: "有记录以来",
};
/** Who used the most, or the busiest day of the one service that is looked at. */
export function aboutUsage(s: TokenUsageSummary, metric: Metric, service = ""): Statement {
  const word =
    metric === "calls" ? "调用最多" : metric === "estimatedCostUsd" ? "估值最高" : "用得最多";
  const total = s.byProvider.reduce((n, p) => n + p[metric], 0);
  const list = s.byProvider.filter((p) => p[metric] > 0).sort((a, b) => b[metric] - a[metric]);
  // A title breaks between its parts, not inside a name.
  const whole = (name: string) => name.replaceAll(" ", "\u00a0");
  const part = (n: number, all: number) => `${percent((n / all) * 100)}%`;
  const one = list.find((p) => p.provider === service);
  if (service && one) {
    const share = `占${s.range === "today" ? "今天" : "全部"}的 ${part(one[metric], total)}`;
    const own = (d: (typeof s.byDay)[number]) =>
      (metric === "totalTokens" ? d.byProvider : d.byProviderEquivalent)[service] ?? 0;
    const busiest = [...s.byDay].sort((a, b) => own(b) - own(a))[0];
    // Calls are not recorded per service and day.
    if (s.range === "today" || metric === "calls" || !busiest || !own(busiest))
      return { who: whole(one.displayName), what: spans[s.range] + "的用量", notes: [share] };
    return {
      who: whole(one.displayName),
      what: `${calendar(new Date(busiest.day + "T12:00"))}用得最多`,
      notes: [share],
    };
  }
  if (!list.length) return { what: spans[s.range] + "没有用量", notes: [] };
  if (list.length === 1)
    return { what: `${spans[s.range]}只用了 ${whole(list[0].displayName)}`, notes: [] };
  return {
    what: `${spans[s.range]} ${whole(list[0].displayName)} ${word}`,
    notes: [
      `占 ${part(list[0][metric], total)}，其次是 ${list[1].displayName}，占 ${part(list[1][metric], total)}`,
    ],
  };
}
