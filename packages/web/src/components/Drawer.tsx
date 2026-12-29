"use client";

import { useEffect, useState } from "react";
import type { CardData, LatestSnapshot, TokenUsageSummary } from "@/lib/types";
import { InkBand } from "./InkBand";
import {
  formatBalance,
  formatCount,
  formatResetCountdown,
  formatUsage,
  headline,
  INK_TEXT,
  statusFromRemaining,
} from "@/lib/format";

function WindowRow({ snap }: { snap: LatestSnapshot }) {
  const isBalance = snap.windowKind === "balance";
  const usedPct = 100 - snap.remainingPct;
  const level = statusFromRemaining(snap.remainingPct);
  const reset = formatResetCountdown(snap.resetAt);
  const usage = formatUsage(snap.used, snap.total, snap.unit);
  const head = isBalance
    ? { value: formatBalance(Math.max(0, snap.total - snap.used), snap.unit), sub: "" }
    : headline(snap.remainingPct, snap.used, snap.unit);

  return (
    <div>
      <div className="flex items-baseline justify-between">
        <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-ink-3">
          {snap.windowName}
        </span>
        <span className="font-mono text-[10px] tracking-[0.1em] text-ink-2">
          {reset ? `RESETS  ${reset}` : "NO RESET"}
        </span>
      </div>
      <div
        className={`font-serif font-semibold tnum leading-none mt-2 ${INK_TEXT[level]}`}
        style={{ fontSize: 64, letterSpacing: "-0.04em" }}
      >
        {head.value}
        {head.sub && (
          <span style={{ fontSize: 22, fontWeight: 400, verticalAlign: "super" }}>
            {head.sub}
          </span>
        )}
      </div>
      {!isBalance && (
        <>
          <div className="mt-3">
            <InkBand usedPct={usedPct} level={level} variant="hero" />
          </div>
          <p className="font-serif italic text-[12px] text-ink-2 mt-2">
            of {usage.total}
            {usage.suffix ? ` ${usage.suffix}` : ""} · used {usage.used}
            {usage.suffix ? ` ${usage.suffix}` : ""}
          </p>
        </>
      )}
      {isBalance && (
        <p className="font-serif italic text-[12px] text-ink-2 mt-2">
          {snap.unit === "cu"
            ? "剩余 Compute Units · 90 天滚动有效，无固定重置"
            : snap.unit === "credits"
              ? "剩余积分 · 无固定重置"
              : "剩余余额 · 按量付费，无重置"}
        </p>
      )}
    </div>
  );
}

interface DrawerProps {
  card: CardData;
  onClose: () => void;
}

function todayBucketOf(summary: TokenUsageSummary | null): { totalTokens: number; calls: number } {
  if (!summary) return { totalTokens: 0, calls: 0 };
  const anchorMs = Date.parse(summary.until);
  const d = new Date((Number.isFinite(anchorMs) ? anchorMs : Date.now()) + summary.tzOffsetMin * 60_000);
  const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  const hit = summary.byDay.find((b) => b.day === key);
  return { totalTokens: hit?.totalTokens ?? 0, calls: hit?.calls ?? 0 };
}

export function Drawer({ card, onClose }: DrawerProps) {
  const [weekSummary, setWeekSummary] = useState<TokenUsageSummary | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    setWeekSummary(null);
    if (card.category !== "llm") return;
    const controller = new AbortController();
    const tz = -new Date().getTimezoneOffset();
    const qWeek = new URLSearchParams({
      range: "7d",
      provider: card.providerType,
      tz: String(tz),
    });
    void fetch(`/api/tokens?${qWeek}`, { cache: "no-store", signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((w) => {
        if (!controller.signal.aborted) {
          setWeekSummary(w as TokenUsageSummary | null);
        }
      })
      .catch(() => {
        /* token ledger is supplemental in the drawer */
      });
    return () => {
      controller.abort();
    };
  }, [card.category, card.providerType]);

  const today = todayBucketOf(weekSummary);

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="absolute inset-0 bg-ink/30 [animation:qw-fade-in_0.15s_ease-out]"
        onClick={onClose}
      />
      <aside className="relative w-full max-w-[460px] h-full bg-paper border-l border-line overflow-y-auto [animation:qw-slide-in_0.2s_ease-out]">
        <div className="p-8">
          <div className="flex items-baseline justify-between mb-1">
            <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-ink-3">
              {card.providerType}
            </span>
            <button
              onClick={onClose}
              className="font-mono text-[11px] uppercase tracking-[0.12em] text-ink-3 hover:text-ink"
            >
              close ×
            </button>
          </div>
          <h2 className="font-serif italic text-[28px] leading-tight text-ink pb-5 border-b-[3px] border-ink">
            {card.displayName}
          </h2>

          <section className="mt-6 mb-9">
            <div className="font-mono text-[10px] tracking-[0.18em] uppercase text-ink-3 mb-5">
              windows
            </div>
            <div className="space-y-7">
              {card.windows.map((w) => (
                <WindowRow key={w.windowName} snap={w} />
              ))}
            </div>
          </section>

          {card.category === "llm" && weekSummary && weekSummary.totals.calls > 0 && (
            <section className="pt-6 border-t border-line">
              <div className="font-mono text-[10px] tracking-[0.18em] uppercase text-ink-3 mb-4">
                token burn
              </div>
              <div className="grid grid-cols-2 gap-4 pb-4 border-b border-line-soft">
                <div>
                  <div className="font-mono text-[9px] tracking-[0.12em] uppercase text-ink-4">
                    today
                  </div>
                  <div className="font-serif font-semibold text-[26px] leading-tight text-ink tnum mt-0.5">
                    {formatCount(today.totalTokens)}
                  </div>
                  <div className="font-mono text-[9px] text-ink-3 tnum">
                    {today.calls.toLocaleString()} turns
                  </div>
                </div>
                <div>
                  <div className="font-mono text-[9px] tracking-[0.12em] uppercase text-ink-4">
                    last 7 days
                  </div>
                  <div className="font-serif font-semibold text-[26px] leading-tight text-ink tnum mt-0.5">
                    {formatCount(weekSummary.totals.totalTokens)}
                  </div>
                  <div className="font-mono text-[9px] text-ink-3 tnum">
                    in {formatCount(weekSummary.totals.inputTokens)} · out{" "}
                    {formatCount(weekSummary.totals.outputTokens)} · cache{" "}
                    {formatCount(weekSummary.totals.cacheReadTokens)}
                    {weekSummary.totals.cacheWriteTokens > 0
                      ? ` · write ${formatCount(weekSummary.totals.cacheWriteTokens)}`
                      : ""}
                  </div>
                </div>
              </div>
              {weekSummary.byModel.length > 0 && (
                <div className="mt-3 space-y-1.5">
                  <div className="font-mono text-[9px] tracking-[0.12em] uppercase text-ink-4">
                    top models (7d)
                  </div>
                  {weekSummary.byModel.slice(0, 4).map((m) => (
                    <div
                      key={m.model}
                      className="flex items-baseline justify-between gap-2 font-mono text-[11px]"
                    >
                      <span className="text-ink-2 truncate">{m.model}</span>
                      <span className="text-ink tnum shrink-0">
                        {formatCount(m.totalTokens)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      </aside>
    </div>
  );
}
