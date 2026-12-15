"use client";

import type { CardData, LatestSnapshot } from "@/lib/types";
import { windowKindLabel } from "@/lib/types";
import { InkBand } from "./InkBand";
import {
  formatBalance,
  formatCount,
  formatResetCountdown,
  formatUsedPct,
  INK_TEXT,
  statusFromRemaining,
} from "@/lib/format";

/**
 * One compact row per provider in the broadsheet list view.
 *
 * Layout (horizontal):
 *   [provider name + plan]  [session]  [week]  [month]  [reset countdown]
 *
 * - window order is FIXED by kind (session → day → week → month), sorted
 *   upstream in loadCards; up to 4 windows render inline (Antigravity's
 *   2 families × 5h/weekly all visible at once), extras remain in the Drawer.
 * - the 4 window columns are always reserved so numbers align vertically
 *   across providers even when a provider has fewer windows.
 * - shows USED % (consumption), not remaining.
 * - clicking the row opens the Drawer (detail view untouched).
 */

const INLINE_WINDOWS = 4;

/** Inline balance text. Credits use the compact "cr" suffix the drawer already
 *  uses in its totals ("of 92.0k cr"), so long balances like "11.9k credits"
 *  fit the narrow window column on one line instead of wrapping. */
function inlineBalance(remaining: number, unit: string): string {
  if (unit === "credits") return `${formatCount(remaining)} cr`;
  return formatBalance(remaining, unit);
}

/** Compact inline window cell: kind chip + used% + small ink band + reset.
 *  Balance windows show the remaining amount instead of a percentage. */
function WindowCell({ snap }: { snap: LatestSnapshot }) {
  const isBalance = snap.windowKind === "balance";
  const usedPct = 100 - snap.remainingPct;
  const level = statusFromRemaining(snap.remainingPct);
  const reset = formatResetCountdown(snap.resetAt);
  const label = `${windowKindLabel(snap.windowKind)} · ${snap.windowName}`;

  return (
    <div className="min-w-0 flex-1">
      <div className="flex items-baseline justify-between gap-1.5">
        <span
          className="font-mono text-[9px] tracking-[0.1em] uppercase text-ink-3 truncate"
          title={label}
        >
          <span className="text-ink-2">{windowKindLabel(snap.windowKind)}</span>
          {" · "}
          {snap.windowName}
        </span>
        <span className="shrink-0 font-mono text-[9px] tracking-[0.08em] text-ink-4 whitespace-nowrap">
          {reset ? `↻ ${reset}` : ""}
        </span>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 mt-0.5">
        <span
          className={`whitespace-nowrap font-serif font-semibold tnum leading-none text-[20px] sm:text-[24px] ${INK_TEXT[level]}`}
          style={{ letterSpacing: "-0.03em" }}
        >
          {isBalance ? inlineBalance(Math.max(0, snap.total - snap.used), snap.unit) : formatUsedPct(snap.remainingPct)}
        </span>
        {!isBalance && (
          <span
            className={`shrink-0 font-serif leading-none ${INK_TEXT[level]}`}
            style={{ fontSize: 12 }}
          >
            %
          </span>
        )}
        <span className="shrink-0 font-mono text-[9px] tracking-[0.1em] uppercase text-ink-4 ml-0.5 whitespace-nowrap">
          {isBalance ? "剩余" : "used"}
        </span>
      </div>
      {!isBalance && (
        <div className="mt-1.5">
          <InkBand usedPct={usedPct} level={level} variant="sec" />
        </div>
      )}
    </div>
  );
}

interface ProviderRowProps {
  card: CardData;
  onOpen?: (card: CardData) => void;
}

export function ProviderRow({ card, onOpen }: ProviderRowProps) {
  const clickable = Boolean(onOpen);
  // kind-sorted upstream; render up to 4 inline, pad so columns stay aligned
  const inline = card.windows.slice(0, INLINE_WINDOWS);
  const padding = Array.from({ length: INLINE_WINDOWS - inline.length });

  return (
    <article
      onClick={clickable ? () => onOpen!(card) : undefined}
      onKeyDown={
        clickable
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onOpen!(card);
              }
            }
          : undefined
      }
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      className={`group relative grid grid-cols-1 gap-3 px-4 py-4 lg:grid-cols-[minmax(130px,180px)_1fr_1fr_1fr_1fr_auto] lg:items-center lg:gap-5 lg:px-5 bg-paper border-t border-line-soft ${
        clickable
          ? "cursor-pointer transition-colors hover:bg-paper-2 focus:outline-none focus:bg-paper-2"
          : ""
      }`}
    >
      {/* Provider nameplate + plan type */}
      <div className="min-w-0">
        <div className="font-mono text-[9px] tracking-[0.18em] uppercase text-ink-3 truncate">
          {card.providerType}
          {card.poll?.lastStatus === "rate_limited" ? (
            // A wait, not a failure: the upstream is throttling this account
            // and the last reading stands (possibly lagging).
            <span className="text-ochre normal-case tracking-[0.06em]">
              {" "}· 上游限流，等待重试（数据可能滞后）
            </span>
          ) : card.poll?.network ? (
            // The channel is fine; the path to it broke (proxy node switch,
            // Wi-Fi drop). A different thing to act on than a broken collector.
            <span className="text-ochre normal-case tracking-[0.06em]">
              {" "}· 网络不通，数据可能滞后
            </span>
          ) : card.poll?.lastStatus === "auth_expired" ? (
            // The channel is fine; its login is not. Signing in again is the
            // fix — "collection failed" sent people looking in the wrong place.
            <span className="text-vermillion normal-case tracking-[0.06em]">
              {" "}· 登录已失效，请重新登录（数据可能滞后）
            </span>
          ) : card.poll && card.poll.lastStatus !== "ok" ? (
            <span className="text-ochre normal-case tracking-[0.06em]">
              {" "}· 采集失败，数据可能滞后
            </span>
          ) : null}
        </div>
        <div className="flex items-baseline gap-1.5 min-w-0">
          <h3 className="font-serif italic text-[17px] leading-tight text-ink truncate min-w-0">
            {card.displayName}
          </h3>
          {card.poll?.plan && (
            <span
              className="shrink-0 font-mono not-italic text-[9px] tracking-[0.14em] uppercase text-ink-3 border border-line-soft rounded px-1 py-px"
              title="订阅档位（provider API 实时上报）"
            >
              {card.poll.plan}
            </span>
          )}
        </div>
      </div>

      {/* Windows: session → week → month, columns aligned across rows.
          Below lg the cells form their own 2-col grid instead of squeezing
          four windows into ~70px columns that overlap. */}
      {card.primary ? (
        <div className="grid grid-cols-2 gap-3 lg:contents">
          {inline.map((w) => (
            <WindowCell key={w.windowName} snap={w} />
          ))}
          {padding.map((_, i) => (
            <div key={`pad-${i}`} aria-hidden className="hidden lg:block" />
          ))}
        </div>
      ) : (
        <div className="lg:col-span-4 py-2 text-left lg:text-center">
          <p className="font-serif italic text-[12px] text-ink-3">等待采集</p>
          <p className="font-mono text-[9px] text-ink-4 mt-0.5">该渠道暂无采集数据</p>
        </div>
      )}

      {/* Reset countdown for the most-at-risk window + open affordance */}
      {card.primary ? (
        <div className="flex items-baseline gap-3 lg:block lg:text-right whitespace-nowrap">
          <div className="font-mono text-[9px] tracking-[0.14em] uppercase text-ink-3">
            reset
          </div>
          <div className="font-mono text-[11px] tracking-[0.06em] text-ink-2 tnum">
            {formatResetCountdown(card.primary.resetAt) ?? "—"}
          </div>
          <div className="font-mono text-[9px] tracking-[0.12em] uppercase text-ink-4 lg:mt-0.5 group-hover:text-ink-2">
            details →
          </div>
        </div>
      ) : (
        <div />
      )}
    </article>
  );
}
