import type { Band } from "./flow";
import { formatNumber } from "./quota";
import { most } from "./shape";
import { rank } from "./tone";
import type { TokenSlot, TokenTotals } from "./types";

export function compact(value: number) {
  if (value < 1000) return formatNumber(value);
  // What rounds to a thousand of one unit is one of the next.
  let order = Math.min(Math.floor(Math.log10(value) / 3), 4);
  if (order < 4 && value / 1000 ** order >= 999.5) order++;
  const n = value / 1000 ** order;
  return n.toFixed(n < 9.995 ? 2 : n < 99.95 ? 1 : 0) + ["", "K", "M", "B", "T"][order];
}
export const usd = (value: number) =>
  value > 0 && value < 0.005
    ? "<$0.01"
    : value.toLocaleString("en-US", { style: "currency", currency: "USD" });

export type Metric = "totalTokens" | "equivalentTokens" | "estimatedCostUsd" | "calls";
export const metrics: readonly (readonly [Metric, string])[] = [
  ["totalTokens", "总 Token"],
  ["equivalentTokens", "等效 Token"],
  ["estimatedCostUsd", "API 等效估值"],
  ["calls", "调用次数"],
];
export const printed = (metric: Metric, value: number) =>
  metric === "estimatedCostUsd"
    ? usd(value)
    : metric === "calls"
      ? formatNumber(value)
      : compact(value);

/** One reading of one slot. An estimate is equivalent tokens, a million to the dollar. */
export const parts = (slot: TokenSlot, metric: Metric): Record<string, number> =>
  metric === "calls" ? slot.calls : metric === "totalTokens" ? slot.tokens : slot.equivalent;
export function reading(slot: TokenSlot, metric: Metric, service?: string) {
  const all = parts(slot, metric);
  const sum = service ? (all[service] ?? 0) : Object.values(all).reduce((a, b) => a + b, 0);
  return metric === "estimatedCostUsd" ? sum / 1e6 : sum;
}

/** Everybody who used something, warm to cool. More than can be drawn share the last band. */
export function bandsOf(slots: TokenSlot[], metric: Metric): Band[] {
  const ids = [...new Set(slots.flatMap((s) => Object.keys(s.tokens)))];
  const total = (id: string) => slots.reduce((n, s) => n + (parts(s, metric)[id] ?? 0), 0);
  const scale = metric === "estimatedCostUsd" ? 1e-6 : 1;
  const own = ids.length > most ? ids.sort((a, b) => total(b) - total(a)).slice(0, most - 1) : ids;
  const bands = own
    .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1))
    .map((id) => ({ id, values: slots.map((s) => (parts(s, metric)[id] ?? 0) * scale) }));
  if (own.length < ids.length)
    bands.push({
      id: "other",
      values: slots.map((s) =>
        ids.reduce((n, id) => (own.includes(id) ? n : n + (parts(s, metric)[id] ?? 0) * scale), 0),
      ),
    });
  return bands;
}
/** Share of the input that was read from a cache, 0..1. */
export function cached(t: TokenTotals) {
  const input = t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens;
  return input ? t.cacheReadTokens / input : undefined;
}
