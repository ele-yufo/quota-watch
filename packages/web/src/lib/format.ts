/**
 * Display formatting — pure functions, safe for client bundle.
 * No prediction logic lives here anymore.
 */
import type { StatusLevel } from "./types";

/** 184320 -> "184k", 1240000 -> "1.24M", 2700000000 -> "2.70B". */
export function formatCount(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(Math.round(n));
}

const UNIT_SUFFIX: Record<string, string> = {
  tokens: "tok",
  requests: "req",
  credits: "cr",
  cu: "CU",
};

/** Format a used/total pair according to unit semantics. */
export function formatUsage(
  used: number,
  total: number,
  unit: string,
): { used: string; total: string; suffix: string } {
  switch (unit) {
    case "usd":
      return { used: "$" + used.toFixed(2), total: "$" + total.toFixed(2), suffix: "" };
    case "cny":
      return { used: "¥" + used.toFixed(2), total: "¥" + total.toFixed(2), suffix: "" };
    case "cu":
      return { used: used.toFixed(2), total: total.toFixed(2), suffix: "CU" };
    case "percent":
      return {
        used: formatUsedPctValue(used) + "%",
        total: total.toFixed(0) + "%",
        suffix: "",
      };
    case "tokens":
    case "requests":
    case "credits":
      return { used: formatCount(used), total: formatCount(total), suffix: UNIT_SUFFIX[unit] };
    default:
      return { used: formatCount(used), total: formatCount(total), suffix: unit };
  }
}

/** Used % from an already-computed used figure. Between 99.5% and 100% keep
 *  one decimal (capped at 99.9) so a live remainder never reads as exhausted —
 *  e.g. 0.02% left reads 99.9, not 100. */
export function formatUsedPctValue(usedPct: number): string {
  const used = Math.max(0, Math.min(100, usedPct));
  if (used >= 99.5 && used < 100) {
    return Math.min(99.9, Math.round(used * 10) / 10).toFixed(1);
  }
  return used.toFixed(0);
}

/** Used % for display from remainingPct. */
export function formatUsedPct(remainingPct: number): string {
  return formatUsedPctValue(100 - remainingPct);
}

/** The hero number — shows USED (usage), not remaining:
 *  used % for ratio units, used $ for usd. Users read consumption, not leftover. */
export function headline(
  remainingPct: number,
  used: number,
  unit: string,
): { value: string; sub: string } {
  if (unit === "usd") return { value: "$" + used.toFixed(2), sub: "" };
  if (unit === "cny") return { value: "¥" + used.toFixed(2), sub: "" };
  return { value: formatUsedPct(remainingPct), sub: "%" };
}

/** Balance windows headline the REMAINING amount, not consumption. */
export function formatBalance(remaining: number, unit: string): string {
  if (unit === "usd") return "$" + remaining.toFixed(2);
  if (unit === "cny") return "¥" + remaining.toFixed(2);
  if (unit === "cu") return `${remaining.toFixed(2)} CU`;
  return formatCount(remaining) + (unit !== "unknown" ? ` ${unit}` : "");
}

/** ms -> "3d 04h" / "1h 30m" / "45m" / "<1m". */
export function formatDuration(ms: number): string {
  if (ms < 60_000) return "<1m";
  const totalMin = Math.floor(ms / 60_000);
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return `${d}d ${String(h).padStart(2, "0")}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${m}m`;
}

/** "3d 04h" / "now" / null if no resetAt. Garbage timestamps parse to NaN —
 *  NaN <= 0 is false, so without the guard this returns "NaNm". */
export function formatResetCountdown(resetAt: string | null): string | null {
  if (!resetAt) return null;
  const ms = new Date(resetAt).getTime() - Date.now();
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return "now";
  return formatDuration(ms);
}

/** Status level from remaining % — drives ink colour. */
export function statusFromRemaining(remainingPct: number): StatusLevel {
  if (remainingPct < 10) return "low";
  if (remainingPct < 30) return "warn";
  return "ok";
}

/** Tailwind text-colour class per status — shared by card & drawer. */
export const INK_TEXT: Record<StatusLevel, string> = {
  ok: "text-ink",
  warn: "text-ochre",
  low: "text-vermillion",
};
