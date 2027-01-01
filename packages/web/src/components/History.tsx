import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import type { QuotaHistory } from "@quota-watch/core";
import { amount, calendar, detailsTime, percent, unit } from "@/lib/quota";
import { curve, cycles, foretell, isSum, outlook, valueOf, type Point } from "@/lib/trend";
import type { LatestSnapshot, Pace } from "@/lib/types";
import { useHold } from "./Controls";
import { Note } from "./Say";

const day = 86_400_000;

export type Past = { value: number; time: string } | null;
/** What was left over seven days, and where the present pace leads. */
export function History({
  data,
  w,
  now,
  month,
  refill,
  spent,
  stale,
  recall,
}: {
  data: QuotaHistory;
  w: LatestSnapshot;
  now: number;
  month?: Pace;
  /** When a balance is filled up again. */
  refill?: number;
  /** Too little left to do anything with. */
  spent?: boolean;
  /** The readings are out of date: nothing is foretold from them. */
  stale: boolean;
  /** The reading that is pointed at. */
  recall: (past: Past) => void;
}) {
  const [cursor, setCursor] = useState<number | null>(null);
  // Nothing is pointed at any more once the chart is gone.
  useEffect(() => () => recall(null), [recall]);
  const chart = useRef<HTMLDivElement>(null);
  const release = useHold(chart, () => {
    setCursor(null);
    recall(null);
  });
  const rows = data.windows.find(
    (row) => row.windowName === w.windowName && row.unit === w.unit,
  )?.points;
  if (!rows?.length) return <p className="hint">这七天没有可显示的记录。</p>;
  const balance = w.windowKind === "balance";
  const points = rows.map((r): Point => [Date.parse(r.timestamp), valueOf(r, w.windowKind)]);
  const until = Date.parse(data.until);
  const end = Math.min(until, Math.max(points.at(-1)![0], Date.parse(data.lastOkAt ?? "") || 0));
  points.push([end, points.at(-1)![1]]);
  // A limit that returns every few hours would be a comb over a whole week.
  const first = w.windowKind === "session" ? until - day : Date.parse(data.since);
  const start = Math.max(first, points[0][0]);
  const o = stale || spent ? null : outlook(points, now, w, month);
  const reset = w.resetAt ? Date.parse(w.resetAt) : NaN;
  const goal = o && Math.min(o.empty, reset > now && !balance ? reset : Infinity, now + 7 * day);
  const last = Math.max(until, goal || 0);
  const high = balance ? Math.max(...points.map((p) => p[1]), 1) * 1.08 : 100;
  const { line, area } = curve(points, first, last, [0, high], balance);
  const x = (t: number) => ((t - first) / (last - first)) * 100;
  const y = (v: number) => 100 - (v / high) * 100;
  const left = points.at(-1)![1];
  const lead = !goal
    ? 0
    : o.empty <= goal
      ? 0
      : isSum(w)
        ? left - ((goal - now) * left) / (o.empty - now)
        : (o.left - left) * ((goal - now) / (reset - now)) + left;
  const within = (t: number) => Math.max(start, Math.min(end, t));
  const indexAt = (t: number) =>
    Math.max(
      0,
      points.findLastIndex((p) => p[0] <= t),
    );
  const minute = (t: number) => detailsTime(new Date(t).toISOString()).slice(0, -3);
  const at = within(cursor ?? end);
  const index = indexAt(at);
  const value = points[index][1];
  const text = balance ? `${amount(w, value)} ${unit(w)}` : percent(value) + "%";
  const move = (t: number | null) => {
    setCursor(t);
    recall(t === null ? null : { value: points[indexAt(within(t))][1], time: minute(within(t)) });
  };
  const point = (e: PointerEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    move(first + ((last - first) * (e.clientX - rect.left)) / rect.width);
  };
  const resets = cycles(points, balance)
    .slice(1)
    .map((own) => own[0][0])
    .filter((t) => t > first);
  const words = foretell(o, w, now, true, refill) ?? (spent && !stale && left > 0 ? "几乎用完" : null);
  const step = (last - first) / 4;
  return (
    <div className="trend">
      <p className="hint">{words ? <Note text={words} /> : "\u00a0"}</p>
      <div
        className="trend-area"
        style={{ "--at": x(at) + "%", "--part": x(at) / 100 } as CSSProperties}
        ref={chart}
        onPointerMove={point}
        onPointerDown={point}
        onPointerLeave={release}
        onPointerCancel={release}
      >
        {(balance ? [] : [100, 50, 0]).map((n) => (
          <span key={n} className="level" style={{ top: 100 - n + "%" }}>
            <b>{n}</b>
          </span>
        ))}
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <linearGradient id="trend-fill" x2="0" y2="1">
            <stop />
            <stop offset="1" />
          </linearGradient>
          <path className="area" d={area} fill="url(#trend-fill)" />
          <path className="line" d={line} />
          {goal && <path className="ahead" d={`M${x(end)} ${y(left)}L${x(goal)} ${y(lead)}`} />}
        </svg>
        {resets.length < 8 &&
          resets.map((t) => <span key={t} className="refill" style={{ left: x(t) + "%" }} />)}
        {cursor !== null && (
          <span aria-hidden="true" className="guide">
            <span className="pill">
              {minute(at)} <b>{text}</b>
            </span>
          </span>
        )}
        <i style={{ left: x(at) + "%", top: y(value) + "%" }} />
        <input
          type="range"
          min={first}
          max={last}
          value={Math.round(at)}
          aria-label="查看历史余量"
          aria-valuetext={`${minute(at)} ${text}`}
          onFocus={(e) => e.currentTarget.matches(":focus-visible") && move(at)}
          onKeyDown={(e) => {
            if (!["ArrowLeft", "ArrowDown", "ArrowRight", "ArrowUp"].includes(e.key)) return;
            e.preventDefault();
            const before = e.key === "ArrowLeft" || e.key === "ArrowDown";
            move((before ? points[index - 1] : points[index + 1])?.[0] ?? (before ? start : end));
          }}
          onChange={(e) => move(Number(e.target.value))}
          onBlur={() => move(null)}
        />
      </div>
      <div className="chart-dates" aria-hidden="true">
        {[0, 1, 2, 3, 4].map((i) => {
          const t = first + step * i;
          return (
            <span key={i}>
              {Math.abs(t - now) < step / 3
                ? "现在"
                : last - first < 3 * day
                  ? detailsTime(new Date(t).toISOString()).split(" ")[1].slice(0, 5)
                  : calendar(new Date(t))}
            </span>
          );
        })}
      </div>
    </div>
  );
}
