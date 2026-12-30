"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  TokenDayBucket,
  TokenRange,
  TokenUsageSummary,
} from "@/lib/types";
import { formatCount } from "@/lib/format";

const RANGES: Array<{ id: TokenRange; label: string }> = [
  { id: "today", label: "Today" },
  { id: "7d", label: "7D" },
  { id: "30d", label: "30D" },
  { id: "all", label: "All" },
];

const REFRESH_MS = 30_000;

function pctLabel(part: number, whole: number): string {
  if (whole <= 0) return "0%";
  const p = (part / whole) * 100;
  return p >= 99.5 ? `${p.toFixed(0)}%` : p >= 10 ? `${p.toFixed(0)}%` : `${p.toFixed(1)}%`;
}

function relativeAge(iso: string | null): string {
  if (!iso) return "—";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "now";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

function localDateKey(ms: number, tzOffsetMin: number): string {
  const d = new Date(ms + tzOffsetMin * 60_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function buildCalendarSeries(
  byDay: TokenDayBucket[],
  range: TokenRange,
  tzOffsetMin: number,
  sinceIso: string | null,
  untilIso: string,
): TokenDayBucket[] {
  const byKey = new Map(byDay.map((d) => [d.day, d]));
  const emptyDay = (day: string): TokenDayBucket => ({
    day,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    equivalentTokens: 0,
    estimatedCostUsd: 0,
    calls: 0,
    byProvider: {},
    byProviderEquivalent: {},
  });
  const parsedUntil = Date.parse(untilIso);
  const anchorMs = Number.isFinite(parsedUntil) ? parsedUntil : Date.now();

  if (range === "7d" || range === "30d") {
    const endKey = localDateKey(anchorMs, tzOffsetMin);
    const parsedSince = sinceIso ? Date.parse(sinceIso) : NaN;
    const startKey = Number.isFinite(parsedSince)
      ? localDateKey(parsedSince, tzOffsetMin)
      : localDateKey(anchorMs - (range === "7d" ? 7 : 30) * 86_400_000, tzOffsetMin);
    const out: TokenDayBucket[] = [];
    const [sy, sm, sd] = startKey.split("-").map(Number);
    let cursorMs = Date.UTC(sy!, sm! - 1, sd!);
    for (let guard = 0; guard < 40; guard++) {
      const key = localDateKey(cursorMs, 0);
      out.push(byKey.get(key) ?? emptyDay(key));
      if (key >= endKey) break;
      cursorMs += 86_400_000;
    }
    return out;
  }
  if (range === "today") {
    const key = localDateKey(anchorMs, tzOffsetMin);
    return [byKey.get(key) ?? emptyDay(key)];
  }
  // All: cap chart to the most recent 60 active days so bars remain legible
  return byDay.length > 60 ? byDay.slice(-60) : byDay;
}

function topProviderOfDay(day: TokenDayBucket): string | null {
  let best: [string, number] | null = null;
  for (const [k, v] of Object.entries(day.byProvider)) {
    if (!best || v > best[1]) best = [k, v];
  }
  return best ? best[0] : null;
}

interface DailyTrendChartProps {
  series: TokenDayBucket[];
  range: TokenRange;
  providerNames: Map<string, string>;
  truncated?: boolean;
}

function DailyTrendChart({ series, range, providerNames, truncated }: DailyTrendChartProps) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  useEffect(() => {
    setHoveredIdx(null);
  }, [range, series.length]);
  const maxTotal = useMemo(
    () => series.reduce((m, d) => Math.max(m, d.totalTokens), 0),
    [series],
  );
  const activeDay =
    hoveredIdx !== null && series[hoveredIdx]
      ? series[hoveredIdx]!
      : series.length > 0
        ? series[series.length - 1]!
        : null;

  if (series.length === 0) return null;

  const activeTopSlug = activeDay ? topProviderOfDay(activeDay) : null;
  const activeTopName = activeTopSlug
    ? (providerNames.get(activeTopSlug) ?? activeTopSlug)
    : null;

  const barHeightPx = 112;

  return (
    <section className="border-b border-line bg-paper px-4 sm:px-5 py-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-4">
        <div className="flex items-baseline gap-3">
          <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-ink-3">
            daily burn
          </span>
          <span className="font-mono text-[10px] tracking-[0.06em] text-ink-4 flex items-center gap-3">
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block w-2 h-2 bg-vermillion" />
              in+out
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block w-2 h-2 bg-ink/25" />
              cache
            </span>
          </span>
        </div>

        {activeDay && (
          <div className="font-mono text-[11px] text-ink-2 tnum">
            <span className="text-ink font-medium">{activeDay.day}</span>
            {" · "}
            <span className="text-ink">{formatCount(activeDay.totalTokens)}</span>
            {activeDay.totalTokens > 0 && (
              <span className="text-ink-3">
                {" "}
                (in {formatCount(activeDay.inputTokens)} · out{" "}
                {formatCount(activeDay.outputTokens)} · cache{" "}
                {formatCount(activeDay.cacheReadTokens + activeDay.cacheWriteTokens)}
                {activeTopName ? ` · top ${activeTopName}` : ""})
              </span>
            )}
          </div>
        )}
      </div>

      {/* Editorial ruled bar chart */}
      <div className="relative">
        {/* Horizontal hairlines */}
        <div
          className="pointer-events-none absolute inset-x-0 top-0 flex flex-col justify-between"
          style={{ height: barHeightPx }}
        >
          <div className="border-t border-line-soft flex justify-end">
            <span className="font-mono text-[9px] text-ink-4 tnum -mt-2 bg-paper pl-1">
              {maxTotal > 0 ? formatCount(maxTotal) : ""}
            </span>
          </div>
          <div className="border-t border-line-soft border-dashed" />
          <div className="border-t border-line" />
        </div>

        <div
          className="relative flex items-end gap-[3px] sm:gap-1"
          style={{ height: barHeightPx }}
          onMouseLeave={() => setHoveredIdx(null)}
        >
          {series.map((d, idx) => {
            const totalRatio = maxTotal > 0 ? d.totalTokens / maxTotal : 0;
            const activeTok = d.inputTokens + d.outputTokens;
            const cacheTok = d.cacheReadTokens + d.cacheWriteTokens;
            const totalH = d.totalTokens > 0 ? Math.max(3, Math.round(totalRatio * (barHeightPx - 8))) : 0;
            const activeH =
              totalH > 0 && d.totalTokens > 0
                ? Math.max(activeTok > 0 ? 2 : 0, Math.round((activeTok / d.totalTokens) * totalH))
                : 0;
            const cacheH = Math.max(0, totalH - activeH);
            const isHovered = hoveredIdx === idx;

            return (
              <button
                key={d.day}
                type="button"
                onMouseEnter={() => setHoveredIdx(idx)}
                onFocus={() => setHoveredIdx(idx)}
                onBlur={() => setHoveredIdx(null)}
                aria-label={`${d.day}: ${formatCount(d.totalTokens)} tokens`}
                className={`group flex-1 h-full flex flex-col justify-end items-stretch cursor-pointer focus:outline-none ${
                  isHovered ? "bg-paper-2/70" : ""
                }`}
              >
                {cacheH > 0 && (
                  <div
                    className={`w-full transition-opacity ${
                      isHovered ? "bg-ink/40" : "bg-ink/20"
                    }`}
                    style={{ height: cacheH }}
                  />
                )}
                {activeH > 0 && (
                  <div
                    className={`w-full transition-opacity ${
                      isHovered ? "bg-vermillion" : "bg-vermillion/85"
                    }`}
                    style={{ height: activeH }}
                  />
                )}
              </button>
            );
          })}
        </div>

        {/* Date axis labels */}
        <div className="flex justify-between mt-1.5 font-mono text-[9px] tracking-[0.06em] text-ink-4 tnum">
          <span>{series[0]?.day.slice(5) ?? ""}</span>
          {series.length > 4 && (
            <span>{series[Math.floor(series.length / 2)]?.day.slice(5) ?? ""}</span>
          )}
          {series.length > 1 && (
            <span>
              {truncated
                ? `${series[series.length - 1]?.day.slice(5)} (last 60 active days)`
                : (series[series.length - 1]?.day.slice(5) ?? "")}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}

export function TokensDashboard() {
  const [range, setRange] = useState<TokenRange>("7d");
  const [hostFilter, setHostFilter] = useState<string>("");
  const [providerFilter, setProviderFilter] = useState<string>("");
  const [summary, setSummary] = useState<TokenUsageSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (signal: AbortSignal, isStale: () => boolean) => {
      try {
        const tz = -new Date().getTimezoneOffset();
        const params = new URLSearchParams({ range, tz: String(tz) });
        if (hostFilter) params.set("host", hostFilter);
        if (providerFilter) params.set("provider", providerFilter);
        const timeout = AbortSignal.timeout(15_000);
        const combined =
          typeof AbortSignal.any === "function"
            ? AbortSignal.any([signal, timeout])
            : signal;
        const res = await fetch(`/api/tokens?${params.toString()}`, {
          cache: "no-store",
          signal: combined,
        });
        if (isStale() || signal.aborted) return;
        if (res.status === 401) {
          window.location.href = "/login";
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as TokenUsageSummary;
        if (isStale() || signal.aborted) return;
        setSummary(data);
        setError(null);
      } catch (err) {
        if (isStale() || signal.aborted) return;
        setError(err instanceof Error ? err.message : "Failed to load token usage");
      } finally {
        if (!isStale() && !signal.aborted) setLoading(false);
      }
    },
    [range, hostFilter, providerFilter],
  );

  useEffect(() => {
    let active = true;
    let controller = new AbortController();
    const isStale = () => !active;
    if (summary === null) {
      setLoading(true);
      setError(null);
    }
    void load(controller.signal, isStale);
    const id = setInterval(() => {
      controller.abort();
      controller = new AbortController();
      void load(controller.signal, isStale);
    }, REFRESH_MS);
    return () => {
      active = false;
      clearInterval(id);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  const providerNames = useMemo(() => {
    const m = new Map<string, string>();
    if (summary) {
      for (const p of summary.byProvider) m.set(p.provider, p.displayName);
    }
    return m;
  }, [summary]);

  const calendarSeries = useMemo(() => {
    if (!summary) return [];
    return buildCalendarSeries(
      summary.byDay,
      summary.range,
      summary.tzOffsetMin,
      summary.since,
      summary.until,
    );
  }, [summary]);

  const totals = summary?.totals;
  const inputPool = totals
    ? totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
    : 0;
  const topProv = summary?.byProvider[0] ?? null;

  return (
    <div className="bg-paper">
      {/* Range & Host filter bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 sm:px-5 py-3 border-b border-line-soft bg-paper">
        <div className="flex items-center gap-1.5" role="group" aria-label="Time range">
          {RANGES.map((r) => {
            const active = range === r.id;
            return (
              <button
                key={r.id}
                type="button"
                onClick={() => setRange(r.id)}
                className={`font-mono text-[10px] tracking-[0.14em] uppercase px-2.5 py-1 border transition-colors cursor-pointer ${
                  active
                    ? "border-ink bg-ink text-paper"
                    : "border-line text-ink-2 hover:text-ink hover:border-ink/60"
                }`}
              >
                {r.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {providerFilter && (
            <button
              type="button"
              onClick={() => setProviderFilter("")}
              className="font-mono text-[10px] tracking-[0.08em] px-2 py-0.5 border border-vermillion/60 text-vermillion hover:bg-vermillion/10 cursor-pointer"
              title="清除渠道筛选"
            >
              provider: {providerNames.get(providerFilter) ?? providerFilter} ×
            </button>
          )}
          {summary && summary.hosts.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => setHostFilter("")}
                className={`font-mono text-[10px] tracking-[0.08em] px-2 py-0.5 border transition-colors cursor-pointer ${
                  hostFilter === ""
                    ? "border-ink text-ink bg-paper-2"
                    : "border-line-soft text-ink-3 hover:text-ink"
                }`}
              >
                All hosts
              </button>
              {summary.hosts.map((h) => {
                const active = hostFilter === h;
                return (
                  <button
                    key={h}
                    type="button"
                    onClick={() => setHostFilter(active ? "" : h)}
                    className={`font-mono text-[10px] tracking-[0.06em] px-2 py-0.5 border transition-colors cursor-pointer ${
                      active
                        ? "border-ink text-ink bg-paper-2"
                        : "border-line-soft text-ink-3 hover:text-ink"
                    }`}
                  >
                    {h}
                  </button>
                );
              })}
            </>
          )}
        </div>
      </div>

      {loading && !summary && (
        <div className="px-5 py-14 text-center font-mono text-[12px] text-ink-3">
          loading token ledger…
        </div>
      )}

      {error && !summary && (
        <div className="px-5 py-14 text-center font-mono text-[12px] text-vermillion">
          无法读取 token 数据：{error}
        </div>
      )}

      {error && summary && (
        <div className="px-4 sm:px-5 py-2 border-b border-vermillion/40 bg-paper-2 font-mono text-[11px] text-vermillion">
          刷新失败（{error}）— 当前显示上次成功数据
        </div>
      )}

      {summary && totals && totals.calls === 0 && (
        <div className="border-b border-line px-5 py-12 text-center">
          <p className="font-serif italic text-[15px] text-ink-2">
            所选范围内暂无 LLM token 消耗记录
          </p>
          <p className="font-mono text-[11px] text-ink-4 mt-2">
            daemon 每 2 分钟自动增量扫描本机日志，Linux 执行机每 5 分钟上报
          </p>
        </div>
      )}

      {summary && totals && totals.calls > 0 && (
        <>
          {/* Hero KPI strip */}
          <section className="grid grid-cols-2 lg:grid-cols-4 border-b border-line">
            <div className="min-w-0 px-4 sm:px-5 py-4 border-b border-r border-line-soft lg:border-b-0">
              <div className="font-mono text-[9px] tracking-[0.16em] uppercase text-ink-3">
                total tokens
              </div>
              <div
                className="font-serif font-semibold tnum leading-none text-ink mt-1.5 text-[30px] sm:text-[36px] truncate"
                style={{ letterSpacing: "-0.03em" }}
              >
                {formatCount(totals.totalTokens)}
              </div>
              <div className="font-mono text-[10px] text-ink-3 tnum mt-1.5 truncate">
                {totals.calls.toLocaleString()} turns
              </div>
            </div>

            <div className="min-w-0 px-4 sm:px-5 py-4 border-b border-line-soft lg:border-b-0 lg:border-r">
              <div className="font-mono text-[9px] tracking-[0.16em] uppercase text-ink-3">
                active · in + out
              </div>
              <div
                className="font-serif font-semibold tnum leading-none text-vermillion mt-1.5 text-[30px] sm:text-[36px] truncate"
                style={{ letterSpacing: "-0.03em" }}
              >
                {formatCount(totals.inputTokens + totals.outputTokens)}
              </div>
              <div className="font-mono text-[10px] text-ink-3 tnum mt-1.5 truncate">
                in {formatCount(totals.inputTokens)} · out {formatCount(totals.outputTokens)}
              </div>
            </div>

            <div className="min-w-0 px-4 sm:px-5 py-4 border-r border-line-soft">
              <div className="font-mono text-[9px] tracking-[0.16em] uppercase text-ink-3">
                cache read
              </div>
              <div
                className="font-serif font-semibold tnum leading-none text-ink mt-1.5 text-[30px] sm:text-[36px] truncate"
                style={{ letterSpacing: "-0.03em" }}
              >
                {formatCount(totals.cacheReadTokens)}
              </div>
              <div className="font-mono text-[10px] text-ink-3 tnum mt-1.5 truncate">
                {pctLabel(totals.cacheReadTokens, inputPool)} cache hit
                {totals.cacheWriteTokens > 0
                  ? ` · write ${formatCount(totals.cacheWriteTokens)}`
                  : ""}
              </div>
            </div>

            <div className="min-w-0 px-4 sm:px-5 py-4">
              <div className="font-mono text-[9px] tracking-[0.16em] uppercase text-ink-3">
                top provider
              </div>
              <div className="font-serif font-semibold leading-tight text-ink mt-1.5 text-[24px] sm:text-[28px] truncate">
                {topProv ? topProv.displayName : "—"}
              </div>
              <div className="font-mono text-[10px] text-ink-3 tnum mt-1.5 truncate">
                {topProv ? `${pctLabel(topProv.totalTokens, totals.totalTokens)} share` : ""}
                {summary.byHost.length > 0
                  ? ` · ${summary.byHost.length} host${summary.byHost.length === 1 ? "" : "s"}`
                  : ""}
              </div>
            </div>
          </section>

          {/* Daily trend */}
          <DailyTrendChart
            series={calendarSeries}
            range={summary.range}
            providerNames={providerNames}
            truncated={summary.range === "all" && summary.byDay.length > 60}
          />

          {/* By Provider */}
          <section className="border-b border-line">
            <div className="flex items-baseline justify-between px-4 sm:px-5 pt-4 pb-2.5 border-b border-line-soft">
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-ink-3">
                by provider
              </span>
              <span className="font-mono text-[9px] tracking-[0.12em] uppercase text-ink-4">
                click row to filter
              </span>
            </div>
            <div className="divide-y divide-line-soft">
              {summary.byProvider.map((p) => {
                const share = totals.totalTokens > 0 ? (p.totalTokens / totals.totalTokens) * 100 : 0;
                const active = providerFilter === p.provider;
                return (
                  <button
                    key={p.provider}
                    type="button"
                    onClick={() => setProviderFilter(active ? "" : p.provider)}
                    className={`w-full text-left grid grid-cols-1 sm:grid-cols-[minmax(140px,185px)_1fr_auto] items-center gap-3 sm:gap-5 px-4 sm:px-5 py-3.5 transition-colors cursor-pointer ${
                      active ? "bg-paper-2" : "hover:bg-paper-2/60"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-baseline gap-2">
                        <span className="font-serif font-semibold text-[16px] text-ink truncate">
                          {p.displayName}
                        </span>
                        <span className="font-mono text-[10px] text-ink-4 tnum">
                          {pctLabel(p.totalTokens, totals.totalTokens)}
                        </span>
                      </div>
                      <div className="font-mono text-[9px] tracking-[0.1em] uppercase text-ink-4 mt-0.5">
                        {p.provider} · {p.calls.toLocaleString()} turns
                      </div>
                    </div>

                    {/* Proportional share band */}
                    <div className="w-full">
                      <div className="h-[6px] w-full bg-paper-3 overflow-hidden flex">
                        <div
                          className="h-full bg-vermillion"
                          style={{
                            width: `${Math.min(
                              100,
                              totals.totalTokens > 0
                                ? ((p.inputTokens + p.outputTokens) / totals.totalTokens) * 100
                                : 0,
                            )}%`,
                          }}
                        />
                        <div
                          className="h-full bg-ink/30"
                          style={{
                            width: `${Math.min(
                              100,
                              totals.totalTokens > 0
                                ? ((p.cacheReadTokens + p.cacheWriteTokens) / totals.totalTokens) * 100
                                : 0,
                            )}%`,
                          }}
                        />
                      </div>
                      <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10px] text-ink-3 tnum mt-1">
                        <span>in {formatCount(p.inputTokens)}</span>
                        <span>out {formatCount(p.outputTokens)}</span>
                        <span>cache {formatCount(p.cacheReadTokens)}</span>
                        {p.cacheWriteTokens > 0 && (
                          <span>write {formatCount(p.cacheWriteTokens)}</span>
                        )}
                      </div>
                    </div>

                    <div className="text-left sm:text-right">
                      <div
                        className="font-serif font-semibold text-[22px] leading-none text-ink tnum"
                        style={{ letterSpacing: "-0.03em" }}
                      >
                        {formatCount(p.totalTokens)}
                      </div>
                      <div className="font-mono text-[9px] text-ink-4 tnum mt-0.5">
                        {share.toFixed(1)}%
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Two-column: Models & Projects */}
          <section className="grid grid-cols-1 lg:grid-cols-2 border-b border-line divide-y lg:divide-y-0 lg:divide-x divide-line-soft">
            {/* By Model */}
            <div className="px-4 sm:px-5 py-4">
              <div className="flex items-baseline justify-between mb-3">
                <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-ink-3">
                  by model
                </span>
                <span className="font-mono text-[9px] text-ink-4 tnum">
                  top {Math.min(12, summary.byModel.length)}
                </span>
              </div>
              <div className="divide-y divide-line-soft">
                {summary.byModel.slice(0, 12).map((m) => {
                  const ratio =
                    summary.byModel[0] && summary.byModel[0].totalTokens > 0
                      ? (m.totalTokens / summary.byModel[0].totalTokens) * 100
                      : 0;
                  return (
                    <div key={`${m.provider}:${m.model}`} className="py-2.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <div className="min-w-0 flex items-baseline gap-2">
                          <span className="font-mono text-[12px] text-ink truncate" title={m.model}>
                            {m.model}
                          </span>
                          <span className="shrink-0 font-mono text-[9px] uppercase tracking-[0.08em] text-ink-4">
                            {m.provider}
                          </span>
                        </div>
                        <span className="shrink-0 font-serif font-semibold text-[16px] text-ink tnum">
                          {formatCount(m.totalTokens)}
                        </span>
                      </div>
                      <div className="h-[3px] w-full bg-paper-3 mt-1.5 overflow-hidden">
                        <div className="h-full bg-ink/55" style={{ width: `${ratio}%` }} />
                      </div>
                      <div className="flex justify-between font-mono text-[9px] text-ink-3 tnum mt-1">
                        <span>
                          in {formatCount(m.inputTokens)} · out {formatCount(m.outputTokens)} · cache{" "}
                          {formatCount(m.cacheReadTokens)}
                          {m.cacheWriteTokens > 0 ? ` · write ${formatCount(m.cacheWriteTokens)}` : ""}
                        </span>
                        <span>{m.calls.toLocaleString()} turns</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* By Project */}
            <div className="px-4 sm:px-5 py-4">
              <div className="flex items-baseline justify-between mb-3">
                <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-ink-3">
                  by project
                </span>
                <span className="font-mono text-[9px] text-ink-4 tnum">
                  top {Math.min(10, summary.byProject.length)}
                </span>
              </div>
              <div className="divide-y divide-line-soft">
                {summary.byProject.slice(0, 10).map((pr) => {
                  const ratio =
                    summary.byProject[0] && summary.byProject[0].totalTokens > 0
                      ? (pr.totalTokens / summary.byProject[0].totalTokens) * 100
                      : 0;
                  return (
                    <div key={pr.project} className="py-2.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <span
                          className="font-mono text-[12px] text-ink truncate"
                          title={pr.project}
                        >
                          {pr.project}
                        </span>
                        <span className="shrink-0 font-serif font-semibold text-[16px] text-ink tnum">
                          {formatCount(pr.totalTokens)}
                        </span>
                      </div>
                      <div className="h-[3px] w-full bg-paper-3 mt-1.5 overflow-hidden">
                        <div className="h-full bg-ochre/75" style={{ width: `${ratio}%` }} />
                      </div>
                      <div className="flex justify-between font-mono text-[9px] text-ink-3 tnum mt-1">
                        <span className="truncate">{pr.providers.join(" · ")}</span>
                        <span className="shrink-0 ml-2">
                          {pctLabel(pr.totalTokens, totals.totalTokens)} · {pr.calls.toLocaleString()} turns
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>

          {/* By Host strip */}
          {summary.byHost.length > 0 && (
            <section className="border-b border-line px-4 sm:px-5 py-4">
              <div className="flex items-baseline justify-between mb-3">
                <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-ink-3">
                  by host
                </span>
                <span className="font-mono text-[9px] text-ink-4">
                  click host to isolate
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
                {summary.byHost.map((h) => {
                  const active = hostFilter === h.host;
                  return (
                    <button
                      key={h.host}
                      type="button"
                      onClick={() => setHostFilter(active ? "" : h.host)}
                      className={`text-left border px-3 py-2.5 transition-colors cursor-pointer ${
                        active
                          ? "border-ink bg-paper-2"
                          : "border-line-soft hover:border-line bg-paper"
                      }`}
                    >
                      <div className="flex items-baseline justify-between gap-1">
                        <span className="font-mono text-[11px] font-medium text-ink truncate">
                          {h.host}
                        </span>
                        <span className="font-mono text-[9px] text-ink-4 tnum">
                          {pctLabel(h.totalTokens, totals.totalTokens)}
                        </span>
                      </div>
                      <div className="font-serif font-semibold text-[20px] leading-tight text-ink tnum mt-1">
                        {formatCount(h.totalTokens)}
                      </div>
                      <div className="font-mono text-[9px] text-ink-4 tnum mt-0.5">
                        {h.calls.toLocaleString()} turns · {relativeAge(h.lastEventAt)}
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
