import type Database from "better-sqlite3";
import type { LatestSnapshot } from "./db.js";

type Point = Pick<LatestSnapshot, "timestamp" | "used" | "total" | "remainingPct">;
type Series = Pick<LatestSnapshot, "windowName" | "windowKind" | "unit"> & { points: Point[] };

export interface QuotaHistory {
  providerId: string;
  since: string;
  until: string;
  lastOkAt: string | null;
  windows: Series[];
}

const dayMs = 86_400_000;

// Changes, not heartbeat samples, are persisted. A quiet period can still have
// a known value at its start. Never extend a reading past the last good poll.
export function readHistory(
  db: Database.Database,
  providerId: string,
  windows: Pick<LatestSnapshot, "windowName" | "windowKind" | "unit">[],
  lastOkAt: string | null,
  days = 7,
): QuotaHistory {
  const now = Date.now();
  const since = new Date(now - days * dayMs).toISOString();
  const until = new Date(now).toISOString();
  const anchor = db.prepare(`SELECT timestamp, used, total, remaining_pct AS remainingPct, unit
    FROM quota_snapshots WHERE provider_id=? AND window_name=? AND timestamp < ?
    ORDER BY timestamp DESC, id DESC LIMIT 1`);
  const changes = db.prepare(`SELECT timestamp, used, total, remaining_pct AS remainingPct, unit
    FROM quota_snapshots WHERE provider_id=? AND window_name=? AND timestamp BETWEEN ? AND ?
    ORDER BY timestamp, id`);

  return {
    providerId,
    since,
    until,
    lastOkAt,
    windows: windows.map(({ windowName, windowKind, unit }) => {
      const first = anchor.get(providerId, windowName, since) as
        | (Point & { unit: string })
        | undefined;
      const points: Point[] = [];
      if (first?.unit === unit && lastOkAt && lastOkAt >= since)
        points.push({ ...first, timestamp: since });
      for (const row of changes.iterate(providerId, windowName, since, until) as Iterable<
        Point & { unit: string }
      >) {
        // A provider can switch from ratios to absolute units between plans.
        if (row.unit !== unit) points.length = 0;
        else points.push(row);
      }
      return { windowName, windowKind, unit, points: sample(points, windowKind === "balance") };
    }),
  };
}

// Keep the endpoints and both extrema in each two-hour interval. In
// particular, a reset and the dip before it must not average into a slope.
function sample(points: Point[], balance: boolean) {
  if (points.length <= 336) return points;
  const value = (p: Point) => (balance ? p.total - p.used : p.remainingPct);
  const kept: Point[] = [];
  for (let start = 0; start < points.length; ) {
    const end = Date.parse(points[start]!.timestamp) + 7_200_000;
    let low = start,
      high = start,
      i = start + 1;
    while (i < points.length && Date.parse(points[i]!.timestamp) < end) {
      if (value(points[i]!) < value(points[low]!)) low = i;
      if (value(points[i]!) > value(points[high]!)) high = i;
      i++;
    }
    for (const j of [...new Set([start, low, high, i - 1])].sort((a, b) => a - b))
      kept.push(points[j]!);
    start = i;
  }
  return kept;
}
