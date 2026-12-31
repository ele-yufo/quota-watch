import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { QuotaDB } from "../src/db.js";

describe("quota history", () => {
  let db: QuotaDB, dir: string;
  const id = "test-id",
    now = Date.parse("2026-12-01T12:00:00Z");
  const cfg = {
    id,
    provider: "claude",
    displayName: "test",
    enabled: true,
    credentials: {},
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  function add(minutesAgo: number, left: number, name = "weekly", unit = "percent") {
    db.insertSnapshot(
      {
        provider: "claude",
        account: id,
        windowName: name,
        windowKind: "week",
        timestamp: new Date(now - minutesAgo * 60000).toISOString(),
        unit,
        used: 100 - left,
        total: 100,
        remainingPct: left,
        resetAt: null,
      },
      id,
    );
  }
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    dir = mkdtempSync(join(tmpdir(), "qw-glance-"));
    db = new QuotaDB(join(dir, "test.db"));
    db.upsertProvider(cfg);
    db.recordPoll(id, "ok");
  });
  afterEach(() => {
    db.close();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });
  it("preserves evidence preceding a quiet week without rounding small balances to zero", () => {
    add(15000, 0.009);
    const result = db.getQuotaHistory(id)!;
    expect(result.windows[0]!.points).toMatchObject([
      { timestamp: result.since, remainingPct: 0.009 },
    ]);
    expect(result.lastOkAt).toBe(result.until);
  });
  it("reaches back as many days as it is asked for", () => {
    add(20 * 1440, 80);
    add(60, 50);
    const windows = db.getQuotaHistory(id)!.windows;
    const left = (days?: number) =>
      db.readWindowHistory(id, windows, new Date().toISOString(), days).windows[0]!.points.map(
        (x) => x.remainingPct,
      );
    expect(left()).toEqual([80, 50]);
    expect(left(30)).toEqual([80, 50]);
    const first = (days?: number) =>
      db.readWindowHistory(id, windows, new Date().toISOString(), days).windows[0]!.points[0]!
        .timestamp;
    expect(first()).toBe(new Date(Date.now() - 7 * 86_400_000).toISOString());
    expect(first(30)).toBe(new Date(Date.now() - 20 * 86_400_000).toISOString());
  });
  it("excludes paused, absent, retired and user-hidden windows", () => {
    add(40, 50);
    add(30, 60, "other");
    db.setLiveWindows(id, ["weekly"]);
    expect(db.getQuotaHistory(id)!.windows).toHaveLength(1);
    expect(db.getQuotaHistory(id, { claude: ["weekly"] })!.windows).toHaveLength(0);
    expect(db.getQuotaHistory("other")).toBeNull();
    db.upsertProvider({ ...cfg, enabled: false });
    expect(db.getQuotaHistory(id)).toBeNull();
  });
  it("retains extremes and ends when reducing high frequency changes", () => {
    for (let i = 2000; i > 0; i--) add(i, i === 540 ? 0 : i === 539 ? 100 : (i % 2) + 40);
    const points = db.getQuotaHistory(id)!.windows[0]!.points;
    expect(points.length).toBeLessThanOrEqual(336);
    expect(points.map((x) => x.remainingPct)).toEqual(expect.arrayContaining([0, 100]));
    expect(points[0]!.remainingPct).toBe(40);
    expect(points.at(-1)!.remainingPct).toBe(41);
  });
});
