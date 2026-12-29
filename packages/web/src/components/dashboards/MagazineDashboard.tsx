"use client";

import Link from "next/link";
import { useRef } from "react";
import { Header } from "@/components/Header";
import { ProviderRow } from "@/components/ProviderRow";
import { TokensDashboard } from "@/components/dashboards/TokensDashboard";
import type { CardData, DashboardTab } from "@/lib/types";
import type { DashboardProps } from "./types";

const TABS: Array<{ id: DashboardTab; label: string; kicker: string }> = [
  { id: "llm", label: "LLM", kicker: "chat · coding · api" },
  { id: "media", label: "Media", kicker: "video · image · audio" },
  { id: "gpu", label: "GPU", kicker: "compute · cloud" },
  { id: "tokens", label: "Tokens", kicker: "consumption · models · hosts" },
];

/** True when a channel needs attention (dead login, collector failure, or <10% left).
 *  Network-path failures still count: the row names them "网络不通", but the
 *  data is stale and a balance-only tab (GPU) has no percentage alert to fall
 *  back on. A rate-limited channel is a wait, not a failure. */
function cardNeedsAttention(card: CardData): boolean {
  if (card.poll?.lastStatus === "auth_expired") return true;
  if (
    card.poll &&
    card.poll.lastStatus !== "ok" &&
    card.poll.lastStatus !== "rate_limited"
  ) {
    return true;
  }
  if (card.primary && card.primary.remainingPct < 10) return true;
  return false;
}

/**
 * Magazine theme — the original editorial broadsheet: a masthead, three
 * broadsheet section tabs (LLM / Media / GPU), and a ruled list of provider
 * rows with ink bands. Text-forward.
 */
export function MagazineDashboard({
  cards,
  daemon,
  updatedAt,
  activeTab,
  onTabChange,
  onSelect,
}: DashboardProps) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeTabMeta = TABS.find((t) => t.id === activeTab) ?? TABS[0]!;
  const isTokensTab = activeTab === "tokens";
  const visibleCards = isTokensTab ? [] : cards.filter((c) => c.category === activeTab);
  const hasSnapshots = visibleCards.some((c) => c.windows.length > 0);
  const showOfflineBanner = daemon !== null && !daemon.running && cards.length > 0;

  function handleTabKeyDown(e: React.KeyboardEvent, idx: number) {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % TABS.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = TABS.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    onTabChange(TABS[nextIdx]!.id);
    tabRefs.current[nextIdx]?.focus();
  }

  return (
    <main className="max-w-[1100px] mx-auto px-4 sm:px-8 pt-20 sm:pt-16 pb-16">
      <Header cards={cards} daemon={daemon} updatedAt={updatedAt} />

      {/* Broadsheet section rail — docked directly under the 3px masthead rule */}
      <div className="flex items-end justify-between gap-4 border-b border-line pt-3">
        <nav
          role="tablist"
          aria-label="Channel categories"
          className="flex items-end gap-7"
        >
          {TABS.map((tab, idx) => {
            const selected = tab.id === activeTab;
            const isCategory = tab.id !== "tokens";
            const group = isCategory ? cards.filter((c) => c.category === tab.id) : [];
            // Show the badge on the active tab too: the dot is the tab's own
            // status, not just a nudge from a neighbouring section.
            const alert = isCategory && group.some(cardNeedsAttention);
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                id={`tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`panel-${tab.id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => onTabChange(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                className={`group relative flex items-baseline gap-2 pt-1 pb-2.5 -mb-px border-b-2 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ink focus-visible:ring-offset-2 focus-visible:ring-offset-paper ${
                  selected
                    ? "border-ink text-ink"
                    : "border-transparent text-ink-3 hover:text-ink-2"
                }`}
              >
                <span className="font-serif font-medium text-[15px] leading-[1.2] tracking-[-0.01em]">
                  {tab.label}
                </span>
                {isCategory && (
                  <span
                    className={`font-mono text-[10px] leading-none tracking-[0.06em] tnum transition-colors ${
                      selected
                        ? "text-ink-2"
                        : "text-ink-4 group-hover:text-ink-3"
                    }`}
                  >
                    {group.length}
                  </span>
                )}
                {alert && (
                  <span
                    className="w-1.5 h-1.5 rounded-full bg-vermillion self-center"
                    title="该页签有渠道异常或余量不足"
                    aria-label="有渠道需要关注"
                  />
                )}
              </button>
            );
          })}
        </nav>
        <span className="hidden sm:block pb-2.5 font-mono text-[10px] leading-none tracking-[0.14em] uppercase text-ink-4 whitespace-nowrap">
          {activeTabMeta.kicker}
        </span>
      </div>

      {showOfflineBanner && (
        <div className="border border-vermillion/50 bg-paper px-5 py-3 my-4 flex items-baseline justify-between gap-4 flex-wrap">
          <div>
            <span className="font-mono text-[10px] tracking-[0.16em] uppercase text-vermillion mr-3">
              daemon offline
            </span>
            <span className="font-serif italic text-[13px] text-ink-2">
              数据不再更新 — 在终端启动采集进程：
            </span>
          </div>
          <code className="font-mono text-[12px] text-ink bg-paper-2 border border-line px-2 py-0.5">
            quota-watch daemon start
          </code>
        </div>
      )}

      <div
        role="tabpanel"
        id={`panel-${activeTab}`}
        aria-labelledby={`tab-${activeTab}`}
      >
        {isTokensTab ? (
          <TokensDashboard />
        ) : visibleCards.length > 0 ? (
          <section
            aria-label="providers"
            className={`${
              showOfflineBanner ? "border-t " : ""
            }border-b border-line bg-paper [&>article:first-child]:border-t-0`}
          >
            {visibleCards.map((c) => (
              <ProviderRow key={c.providerId} card={c} onOpen={onSelect} />
            ))}
          </section>
        ) : (
          <div
            className={`${
              showOfflineBanner ? "border-t " : ""
            }border-b border-line bg-paper px-5 py-10 text-center`}
          >
            <p className="font-serif italic text-[14px] text-ink-3">
              当前页签暂无已启用渠道
            </p>
            <p className="font-mono text-[11px] text-ink-4 mt-2">
              <Link href="/setup" className="underline hover:text-ink">
                前往 setup 开启或添加 →
              </Link>
            </p>
          </div>
        )}
      </div>

      {!isTokensTab && visibleCards.length > 0 && !hasSnapshots && daemon?.running && (
        <p className="font-serif italic text-[13px] text-ink-3 text-center mt-6">
          daemon 已运行，等待第一轮采集（约 10 秒）…
        </p>
      )}
    </main>
  );
}
