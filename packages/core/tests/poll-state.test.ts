import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QuotaDB } from '../src/db.js';

/**
 * provider_poll_state is where every surface learns how a channel's last poll
 * went. Reviewed 2026-12-08: nothing dated a READING (last_poll_at moves on
 * every attempt, throttled ones included), a dead login was filed as a broken
 * poll, and the schema ladder ran as loose statements that two processes
 * opening the file at once could interleave.
 */

let dir: string;
let dbPath: string;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function fresh(): { db: QuotaDB; path: string } {
  dir = mkdtempSync(join(tmpdir(), 'qw-poll-state-'));
  dbPath = join(dir, 'data.db');
  return { db: new QuotaDB(dbPath), path: dbPath };
}

const PROVIDER = {
  id: 'claude-main',
  provider: 'claude',
  displayName: 'Claude',
  credentials: {},
  enabled: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

/** A database as the v8 release left it: no live_windows, no last_ok_at. */
function seedV8(): void {
  dir = mkdtempSync(join(tmpdir(), 'qw-poll-state-'));
  dbPath = join(dir, 'data.db');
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
    INSERT INTO providers VALUES
      ('ok-now', 'codex', 'Codex', '{}', 1, '2026-01-01', '2026-01-01'),
      ('throttled-now', 'claude', 'Claude', '{}', 1, '2026-01-01', '2026-01-01');
    INSERT INTO provider_poll_state (provider_id, last_poll_at, last_status, last_error) VALUES
      ('ok-now', '2026-12-08T01:00:00.000Z', 'ok', NULL),
      ('throttled-now', '2026-12-08T01:05:00.000Z', 'rate_limited', 'HTTP 429');
    PRAGMA user_version = 8;
  `);
  raw.close();
}

describe('recordPoll / getPollState', () => {
  it('a success stamps when the reading was taken; waits and failures do not move it', () => {
    const { db } = fresh();
    db.upsertProvider(PROVIDER);

    db.recordPoll(PROVIDER.id, 'ok');
    const okAt = db.getPollState(PROVIDER.id)!.lastOkAt;
    expect(okAt).toBe(db.getPollState(PROVIDER.id)!.lastPollAt);

    // a throttle wait, a failed poll, a dead login: the reading is still the last good one
    for (const status of ['rate_limited', 'error', 'auth_expired'] as const) {
      db.recordPoll(PROVIDER.id, status, 'why');
      const state = db.getPollState(PROVIDER.id)!;
      expect(state.lastStatus).toBe(status);
      expect(state.lastOkAt).toBe(okAt);
    }

    db.recordPoll(PROVIDER.id, 'ok');
    expect(db.getPollState(PROVIDER.id)!.lastOkAt).toBe(db.getPollState(PROVIDER.id)!.lastPollAt);
    db.close();
  });

  it('a dead login is its own state, apart from a broken poll', () => {
    const { db } = fresh();
    db.upsertProvider(PROVIDER);

    db.recordPoll(PROVIDER.id, 'auth_expired', 'run `claude` to log in again');
    expect(db.getPollState(PROVIDER.id)).toMatchObject({
      lastStatus: 'auth_expired',
      lastError: 'run `claude` to log in again',
      lastOkAt: null,
    });
    db.close();
  });

  it('the first success of a channel records its windows and its reading time together', () => {
    const { db } = fresh();
    db.upsertProvider(PROVIDER);

    db.setLiveWindows(PROVIDER.id, ['weekly (7d)']);
    const state = db.getPollState(PROVIDER.id)!;
    expect(state.lastStatus).toBe('ok');
    expect(state.lastOkAt).toBe(state.lastPollAt);
    db.close();
  });
});

describe('migration', () => {
  it('v8 → v10: gains both columns, and a channel that is ok now was last ok at its last poll', () => {
    seedV8();
    const db = new QuotaDB(dbPath);
    const cols = (db as unknown as { db: Database.Database }).db
      .prepare(`PRAGMA table_info(provider_poll_state)`)
      .all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toEqual(
      expect.arrayContaining(['plan', 'live_windows', 'last_ok_at']),
    );
    expect(db.getPollState('ok-now')!.lastOkAt).toBe('2026-12-08T01:00:00.000Z');
    // nothing claims when a channel that is waiting last succeeded
    expect(db.getPollState('throttled-now')!.lastOkAt).toBeNull();
    db.close();

    const again = new QuotaDB(dbPath); // the ALTERs are guarded: no duplicate column
    expect(again.getPollState('ok-now')!.lastOkAt).toBe('2026-12-08T01:00:00.000Z');
    again.close();
  });

  it('runs as one transaction: a step that fails leaves the schema and the version untouched', () => {
    seedV8();
    const raw = new Database(dbPath);
    raw.exec(`CREATE TRIGGER block_backfill BEFORE UPDATE ON provider_poll_state
              BEGIN SELECT RAISE(ABORT, 'blocked for the test'); END`);
    raw.close();

    expect(() => new QuotaDB(dbPath)).toThrow();
    const after = new Database(dbPath);
    expect(after.pragma('user_version', { simple: true })).toBe(8); // not left half-way
    const cols = after.prepare(`PRAGMA table_info(provider_poll_state)`).all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).not.toContain('live_windows'); // v9 rolled back with v10
    after.close();

    // with the obstacle gone the same file upgrades cleanly
    const fix = new Database(dbPath);
    fix.exec(`DROP TRIGGER block_backfill`);
    fix.close();
    const db = new QuotaDB(dbPath);
    expect(db.getPollState('ok-now')!.lastOkAt).toBe('2026-12-08T01:00:00.000Z');
    db.close();
  });
});
