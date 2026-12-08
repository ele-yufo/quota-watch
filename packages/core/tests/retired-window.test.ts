import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QuotaDB } from '../src/db.js';
import { QuotaScheduler } from '../src/scheduler.js';
import { buildQuotaResponse } from '../src/api-server.js';
import type { ProviderAdapter } from '../src/providers/types.js';
import type { ProviderRegistry } from '../src/providers/index.js';
import type { ProviderConfig, ProviderQuota, QuotaWindow } from '../src/types.js';

/**
 * A window the upstream retires must leave every surface with the next poll.
 *
 * Live 2026-12-07: Codex went Plus → Pro at 12:11 JST and the 5-hour window
 * stopped coming back. It stayed on the dashboard for 24 hours — the prune
 * hysteresis — frozen at its last Plus reading, "100% used", on a plan that
 * has no such limit.
 */

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qw-retired-'));
  dbPath = join(dir, 'data.db');
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const CONFIG: ProviderConfig = {
  id: 'codex-main',
  provider: 'codex',
  displayName: 'Codex',
  credentials: { apiKey: 'test' },
  enabled: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const SESSION: QuotaWindow = {
  name: 'session (5h)',
  kind: 'session',
  used: 100,
  total: 100,
  unit: 'percent',
  remaining: 0,
  remainingPct: 0,
  resetAt: null,
  unlimited: false,
};
const WEEKLY: QuotaWindow = { ...SESSION, name: 'weekly (7d)', kind: 'week', used: 23, remaining: 77, remainingPct: 77 };

function quota(windows: QuotaWindow[]): ProviderQuota {
  return { provider: 'codex', account: 'codex-main', plan: 'pro', status: 'ok', windows, fetchedAt: new Date().toISOString() };
}

const names = (rows: Array<{ windowName: string }>) => rows.map((r) => r.windowName);
const HISTORY_SINCE = '2000-01-01T00:00:00.000Z';

/** A scheduler over a real DB whose adapter answers with `outcomes` in order, repeating the last. */
function harness(
  outcomes: Array<ProviderQuota | Error>,
  hooks: { onPollError?: (providerId: string, error: unknown) => void } = {},
) {
  const db = new QuotaDB(dbPath);
  db.upsertProvider(CONFIG);
  const queue = [...outcomes];
  const adapter: ProviderAdapter = {
    id: 'codex',
    displayName: 'Codex',
    async fetchQuota(): Promise<ProviderQuota> {
      const next = queue.length > 1 ? queue.shift() : queue[0];
      if (next instanceof Error) throw next;
      return next!;
    },
  };
  const registry = {
    register() {},
    get() { return adapter; },
    list() { return ['codex']; },
    has() { return true; },
  } as unknown as ProviderRegistry;
  const scheduler = new QuotaScheduler({ registry, db, baseIntervalMs: 60_000, ...hooks });
  return { db, scheduler };
}

describe('a retired window leaves the screen with the next poll', () => {
  it('Codex Plus → Pro: the 5-hour window is gone at once, its history stays for the day', async () => {
    // Plus reports 5h + weekly; from the next poll on, Pro reports weekly only
    const { db, scheduler } = harness([quota([SESSION, WEEKLY]), quota([WEEKLY])]);
    scheduler.start();

    await scheduler.pollNow();
    expect(names(db.getLatestSnapshots())).toEqual(['session (5h)', 'weekly (7d)']);

    await scheduler.pollNow();
    // what the dashboard, CLI and MCP read
    expect(names(db.getLatestSnapshots())).toEqual(['weekly (7d)']);
    expect(names(buildQuotaResponse(db)[0]!.windows)).toEqual(['weekly (7d)']);
    // …while its rows are untouched, so a comeback loses nothing
    expect(names(db.getLatestSnapshots(undefined, { includeMissing: true }))).toEqual(['session (5h)', 'weekly (7d)']);
    expect(db.getSnapshots('codex-main', 'session (5h)', HISTORY_SINCE)).toHaveLength(1);

    scheduler.stop();
    db.close();
  });

  it('a window that comes back reappears at once, with the history it left with', async () => {
    const { db, scheduler } = harness([quota([SESSION, WEEKLY]), quota([WEEKLY]), quota([SESSION, WEEKLY])]);
    scheduler.start();

    await scheduler.pollNow();
    await scheduler.pollNow();
    expect(names(db.getLatestSnapshots())).toEqual(['weekly (7d)']);
    await scheduler.pollNow();
    expect(names(db.getLatestSnapshots())).toEqual(['session (5h)', 'weekly (7d)']);
    expect(db.getSnapshots('codex-main', 'session (5h)', HISTORY_SINCE)).toHaveLength(1);

    scheduler.stop();
    db.close();
  });

  it('a failing channel keeps showing the windows of its last good reading', async () => {
    const onPollError = vi.fn();
    const { db, scheduler } = harness(
      [
        quota([SESSION, WEEKLY]),
        quota([WEEKLY]),
        new Error('HTTP 500: Internal Server Error'),
      ],
      { onPollError },
    );
    scheduler.start();

    await scheduler.pollNow();
    await scheduler.pollNow();
    await scheduler.pollNow();
    expect(onPollError).toHaveBeenCalledTimes(1);
    expect(names(db.getLatestSnapshots())).toEqual(['weekly (7d)']);

    scheduler.stop();
    db.close();
  });

  it('only after the full day absent are the rows deleted', async () => {
    const { db, scheduler } = harness([quota([SESSION, WEEKLY]), quota([WEEKLY])]);
    scheduler.start();

    await scheduler.pollNow();
    await scheduler.pollNow(); // first poll without the 5-hour window: the clock starts
    await vi.advanceTimersByTimeAsync(24 * 3_600_000 - 1);
    expect(db.getSnapshots('codex-main', 'session (5h)', HISTORY_SINCE)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(61_000); // past 24h, and a poll has run
    expect(db.getSnapshots('codex-main', 'session (5h)', HISTORY_SINCE)).toHaveLength(0);
    expect(names(db.getLatestSnapshots(undefined, { includeMissing: true }))).toEqual(['weekly (7d)']);

    scheduler.stop();
    db.close();
  });
});

describe('getLatestSnapshots filters by the last successful poll, per provider', () => {
  function seed(): QuotaDB {
    const db = new QuotaDB(dbPath);
    db.upsertProvider(CONFIG);
    db.upsertProvider({ ...CONFIG, id: 'claude-main', provider: 'claude', displayName: 'Claude' });
    const snap = (windowName: string, kind: QuotaWindow['kind']) => ({
      timestamp: new Date().toISOString(), provider: 'x', account: 'a', windowName, windowKind: kind,
      used: 1, total: 100, unit: 'percent', resetAt: null,
    });
    db.insertSnapshot(snap('session (5h)', 'session'), 'codex-main');
    db.insertSnapshot(snap('weekly (7d)', 'week'), 'codex-main');
    db.insertSnapshot(snap('session (5h)', 'session'), 'claude-main');
    return db;
  }

  it('a provider with nothing recorded yet is shown whole', () => {
    const db = seed();
    expect(names(db.getLatestSnapshots('codex-main'))).toEqual(['session (5h)', 'weekly (7d)']);
    db.close();
  });

  it('one provider\'s set does not touch another', () => {
    const db = seed();
    db.setLiveWindows('codex-main', ['weekly (7d)']);
    expect(names(db.getLatestSnapshots('codex-main'))).toEqual(['weekly (7d)']);
    expect(names(db.getLatestSnapshots('claude-main'))).toEqual(['session (5h)']);
    // scoped reads filter too, and the unfiltered read is explicit
    expect(names(db.getLatestSnapshots('codex-main', { includeMissing: true }))).toEqual(['session (5h)', 'weekly (7d)']);
    db.close();
  });

  it('an unreadable record hides nothing', () => {
    const db = seed();
    db.setLiveWindows('codex-main', ['weekly (7d)']);
    const raw = new Database(dbPath);
    raw.prepare(`UPDATE provider_poll_state SET live_windows = '{not json' WHERE provider_id = 'codex-main'`).run();
    raw.close();
    expect(names(db.getLatestSnapshots('codex-main'))).toEqual(['session (5h)', 'weekly (7d)']);
    db.close();
  });
});

describe('migration to the live-window record', () => {
  it('a version-8 database gains the column, and reopening is a no-op', () => {
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE providers (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, display_name TEXT NOT NULL,
        credentials TEXT NOT NULL, enabled INTEGER DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE quota_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL,
        provider_id TEXT NOT NULL, window_name TEXT NOT NULL, window_kind TEXT,
        used REAL NOT NULL, total REAL NOT NULL, unit TEXT NOT NULL,
        remaining_pct REAL NOT NULL, reset_at TEXT
      );
      CREATE TABLE provider_poll_state (
        provider_id TEXT PRIMARY KEY, last_poll_at TEXT NOT NULL,
        last_status TEXT NOT NULL, last_error TEXT, plan TEXT
      );
      INSERT INTO providers VALUES ('codex-main', 'codex', 'Codex', '{}', 1, '2026-01-01', '2026-01-01');
      INSERT INTO quota_snapshots (timestamp, provider_id, window_name, window_kind, used, total, unit, remaining_pct)
        VALUES ('2026-12-07T03:10:42Z', 'codex-main', 'session (5h)', 'session', 100, 100, 'percent', 0);
      PRAGMA user_version = 8;
    `);
    raw.close();

    const db = new QuotaDB(dbPath);
    const cols = (db as unknown as { db: Database.Database }).db.prepare(`PRAGMA table_info(provider_poll_state)`).all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain('live_windows');
    // nothing recorded yet → the day-old "100% used" row is shown until the first successful poll
    expect(names(db.getLatestSnapshots())).toEqual(['session (5h)']);
    db.setLiveWindows('codex-main', ['weekly (7d)']);
    expect(names(db.getLatestSnapshots())).toEqual([]);
    db.close();

    const again = new QuotaDB(dbPath); // the ALTER is guarded: no "duplicate column"
    expect(names(again.getLatestSnapshots())).toEqual([]);
    again.close();
  });
});
