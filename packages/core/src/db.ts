import { readHistory, type QuotaHistory } from './quota-history.js';
import Database from "better-sqlite3";
import { existsSync, mkdirSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { ProviderConfig, UsageSnapshot } from "./types.js";
import { classifyWindowKind, type WindowKind } from "./windows.js";
import type { HiddenWindows } from "./config.js";
import { PROVIDER_AUTH_META } from "./auth/provider-meta.js";
import { hiddenFallbackProviderIds } from "./fallback.js";
import {
  normalizeCodexSourceId,
  providerDisplayName,
  resolveRangeWindow,
  slotGrid,
  type TokenEvent,
  type TokenIngestState,
  type TokenQueryOptions,
  type TokenSlot,
  type TokenTotals,
  type TokenUsageSummary,
} from "./token-ledger.js";
import { costToEquivalentTokens, estimateTokenCostUsd } from "./token-pricing.js";

export type { ProviderConfig, UsageSnapshot } from "./types.js";

/** One row of getLatestSnapshots — latest snapshot per provider×window. */
export interface LatestSnapshot {
  providerId: string;
  displayName: string;
  providerType: string;
  windowName: string;
  windowKind: WindowKind;
  used: number;
  total: number;
  unit: string;
  remainingPct: number;
  resetAt: string | null;
  timestamp: string;
}

/** How the last poll of a channel went. 'auth_expired' is the login, not the collection. */
export type PollStatus = 'ok' | 'error' | 'rate_limited' | 'auth_expired';

/** One channel's row of provider_poll_state. */
export interface PollState {
  /** when the last poll of any outcome finished */
  lastPollAt: string;
  lastStatus: PollStatus;
  lastError: string | null;
  /** Subscription tier as reported by the provider's own API, if it reports one. */
  plan: string | null;
  /** when the last SUCCESSFUL poll finished — the age of the reading on screen. */
  lastOkAt: string | null;
}

/**
 * The window names in a provider's live_windows record; null when none is
 * recorded or it is unreadable, which must hide nothing.
 */
function liveWindowNames(value: unknown): Set<string> | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((n): n is string => typeof n === 'string'))
      : null;
  } catch {
    return null;
  }
}

// ── Display ordering (shared: CLI status, dashboard TUI, daemon+web /quota) ──
// Progress-bar usage windows come first, PAYG balance rows sink to the bottom.
// Within a tier: PROVIDER_AUTH_META displayPriority (lower first), then name —
// the negative chain pins the user's preferred order (LLM: Claude → Codex →
// Antigravity → GLM → Command Code → OpenCode Go → Kimi → Grok last; media/GPU
// pinned at -7..-1); unprioritized providers follow alphabetically.
// A NEGATIVE displayPriority overrides the balance sink: a pinned balance row
// (Dreamina's VIP credits, -1) stays above the pay-as-you-go block instead of
// dropping below every progress-bar provider.
const DISPLAY_PRIORITY = new Map(
  PROVIDER_AUTH_META.map((m) => [m.slug, m.displayPriority ?? 0]),
);

export function sortSnapshotsForDisplay(rows: LatestSnapshot[]): LatestSnapshot[] {
  const sinks = (r: LatestSnapshot): number =>
    r.windowKind === "balance" && (DISPLAY_PRIORITY.get(r.providerType) ?? 0) >= 0 ? 1 : 0;
  return rows.slice().sort(
    (a, b) =>
      sinks(a) - sinks(b) ||
      (DISPLAY_PRIORITY.get(a.providerType) ?? 0) - (DISPLAY_PRIORITY.get(b.providerType) ?? 0) ||
      a.displayName.localeCompare(b.displayName) ||
      a.windowName.localeCompare(b.windowName),
  );
}

/** 0 = has progress-bar windows, 1 = balance-only, 2 = no snapshots yet. */
export function providerDisplayTier(snaps: LatestSnapshot[]): number {
  if (snaps.length === 0) return 2;
  // A pinned balance-only provider (negative priority, e.g. Dreamina -1)
  // counts as tier 0 — the same exception as sortSnapshotsForDisplay's
  // sinks(), so every surface agrees on where the pinned block sits instead
  // of the snapshot sort floating it while the provider tier keeps it down.
  const pinned =
    snaps.some(
      (s) =>
        s.windowKind === "balance" && (DISPLAY_PRIORITY.get(s.providerType) ?? 0) < 0,
    );
  return pinned || snaps.some((s) => s.windowKind !== "balance") ? 0 : 1;
}

/**
 * Provider order shared by the daemon API, web dashboard and MCP overview:
 * progress-bar channels first, balance-only next, no-reading channels last;
 * within a tier displayPriority then display name.
 */
export function sortProvidersForDisplay(
  providers: ProviderConfig[],
  snapshots: LatestSnapshot[],
): ProviderConfig[] {
  const byPid = new Map<string, LatestSnapshot[]>();
  for (const s of snapshots) {
    const arr = byPid.get(s.providerId);
    if (arr) arr.push(s);
    else byPid.set(s.providerId, [s]);
  }
  return providers.slice().sort(
    (a, b) =>
      providerDisplayTier(byPid.get(a.id) ?? []) - providerDisplayTier(byPid.get(b.id) ?? []) ||
      (DISPLAY_PRIORITY.get(a.provider) ?? 0) - (DISPLAY_PRIORITY.get(b.provider) ?? 0) ||
      a.displayName.localeCompare(b.displayName),
  );
}

/**
 * Drop the rows a provider's `hiddenWindows` rule names — what every surface
 * shows. Display only: getLatestSnapshots itself stays complete, so the
 * scheduler keeps collecting a hidden window and lifting the rule brings it
 * back with its history intact.
 */
export function withoutHiddenWindows<T extends { providerType: string; windowName: string }>(
  rows: T[],
  hidden: HiddenWindows | undefined,
): T[] {
  if (!hidden) return rows;
  return rows.filter((r) => !hidden[r.providerType]?.includes(r.windowName));
}

// ── Versioned migrations (PRAGMA user_version) ──────────────────────────

const BASE_TABLES = [
  `CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    display_name TEXT NOT NULL,
    credentials TEXT NOT NULL,
    enabled INTEGER DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS quota_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    window_name TEXT NOT NULL,
    used REAL NOT NULL,
    total REAL NOT NULL,
    unit TEXT NOT NULL,
    remaining_pct REAL NOT NULL,
    reset_at TEXT,
    FOREIGN KEY (provider_id) REFERENCES providers(id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_snapshots_ts ON quota_snapshots(timestamp)`,
  `CREATE INDEX IF NOT EXISTS idx_snapshots_provider ON quota_snapshots(provider_id, window_name, timestamp)`,
];

/**
 * Legacy → canonical window names, written before the naming convention
 * existed. Applied to snapshots so history stays attached to its windows
 * across the rename.
 */
const LEGACY_WINDOW_RENAMES: Record<string, string> = {
  "OpenCode Go 5h (5h)": "session (5h)",
  "OpenCode Go Weekly (Weekly)": "weekly (7d)",
  "OpenCode Go Monthly (Monthly)": "monthly (1mo)",
};

// ── Database class ──────────────────────────────────────────────────────

export class QuotaDB {
  private db: Database.Database;

  constructor(dbPath?: string) {
    const resolvedPath = dbPath ?? join(homedir(), '.quota-watch', 'data.db');
    const dir = dirname(resolvedPath);
    if (dir && !existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    this.db = new Database(resolvedPath);
    // tighten file perms — local single-user, but no reason to leave it world-readable
    try {
      chmodSync(resolvedPath, 0o600);
    } catch {
      /* best effort */
    }
    this.db.pragma("busy_timeout = 10000");
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    // Fast-path when already on the latest schema: avoids acquiring a write
    // lock (BEGIN IMMEDIATE) on every read-only web API request while a bulk
    // token ingest or daemon poll is committing.
    const currentVersion = this.db.pragma("user_version", { simple: true }) as number;
    if (currentVersion >= 12) return;

    // One write transaction for the whole ladder, the version read included.
    // The daemon and the web server open the same file at the same moment (a
    // reboot starts both), and check-then-ALTER across two processes raced:
    // the second read the old version, found the column still missing, and
    // died on a duplicate. IMMEDIATE takes the write lock up front, so the
    // second opener waits, then reads the version the first one left.
    this.db.transaction(() => {
      const version = this.db.pragma("user_version", { simple: true }) as number;

      if (version < 1) {
        for (const sql of BASE_TABLES) this.db.exec(sql);
        this.db.pragma("user_version = 1");
      }

      if (version < 2) {
        this.migrateToV2();
        this.db.pragma("user_version = 2");
      }

      if (version < 3) {
        this.migrateToV3();
        this.db.pragma("user_version = 3");
      }

      if (version < 4) {
        // last-poll bookkeeping. quota_snapshots is change-only, so its
        // timestamps say when a VALUE moved, not when the provider was last
        // polled — clients need the latter for freshness/staleness calls.
        this.db.exec(`CREATE TABLE IF NOT EXISTS provider_poll_state (
          provider_id TEXT PRIMARY KEY,
          last_poll_at TEXT NOT NULL,
          last_status TEXT NOT NULL,
          last_error TEXT
        )`);
        this.db.pragma("user_version = 4");
      }

      if (version < 5) {
        // Token-usage ledger feature removed (estimates proved too inaccurate to
        // be useful — cache-token extrapolation overstates burn). Drop its tables.
        this.db.exec(`DROP TABLE IF EXISTS token_events`);
        this.db.exec(`DROP TABLE IF EXISTS ingest_state`);
        this.db.pragma("user_version = 5");
      }

      if (version < 6) {
        // Alerting feature removed (rules + fire history + notifiers). Child
        // first: alert_history references alert_rules and foreign_keys is ON.
        this.db.exec(`DROP TABLE IF EXISTS alert_history`);
        this.db.exec(`DROP TABLE IF EXISTS alert_rules`);
        this.db.pragma("user_version = 6");
      }

      if (version < 7) {
        // remaining_pct is derived (used/total) but persisted; over-limit PAYG
        // rows written before the insert-time clamp can hold negatives. Repair
        // them once — dedup compares only used/total/unit/reset_at, so a stale
        // negative row would otherwise survive forever.
        this.db.exec(`UPDATE quota_snapshots
          SET remaining_pct = MIN(100, MAX(0, remaining_pct))
          WHERE remaining_pct < 0 OR remaining_pct > 100`);
        this.db.pragma("user_version = 7");
      }

      if (version < 8) {
        // Subscription tier as reported by the provider's own API (Claude
        // /api/oauth/profile, Codex usage plan_type). Stored per provider so
        // the dashboard shows a live plan label instead of a hand-typed name.
        // Column-existence guard: an ALTER is not idempotent — a crash between
        // the ALTER and the version bump would otherwise fail every boot with
        // "duplicate column name".
        const pollCols = this.db
          .prepare(`PRAGMA table_info(provider_poll_state)`)
          .all() as Array<{ name: string }>;
        if (!pollCols.some((c) => c.name === "plan")) {
          this.db.exec(`ALTER TABLE provider_poll_state ADD COLUMN plan TEXT`);
        }
        this.db.pragma("user_version = 8");
      }

      if (version < 9) {
        // Which windows the provider's latest successful poll carried (JSON
        // array) — the display set. Until this existed a window the upstream
        // retired stayed on every surface for the day MISSING_WINDOW_TTL waits
        // before pruning its history: Codex Plus → Pro left a dead 5-hour
        // window showing "100% used" for 24 hours (2026-12-07). Same
        // column-existence guard as v8 — an ALTER is not idempotent.
        const pollCols = this.db
          .prepare(`PRAGMA table_info(provider_poll_state)`)
          .all() as Array<{ name: string }>;
        if (!pollCols.some((c) => c.name === "live_windows")) {
          this.db.exec(`ALTER TABLE provider_poll_state ADD COLUMN live_windows TEXT`);
        }
        this.db.pragma("user_version = 9");
      }

      if (version < 10) {
        // When the channel last polled SUCCESSFULLY. last_poll_at moves on
        // every attempt, throttled ones included, so it cannot date a
        // reading, and the dispatcher fell back to the newest snapshot row —
        // which, writes being change-only, is when the VALUE last moved. A
        // channel sitting at 100% for ten hours and throttled once read as
        // ten hours stale and left the ranking on the spot.
        const pollCols = this.db
          .prepare(`PRAGMA table_info(provider_poll_state)`)
          .all() as Array<{ name: string }>;
        if (!pollCols.some((c) => c.name === "last_ok_at")) {
          this.db.exec(`ALTER TABLE provider_poll_state ADD COLUMN last_ok_at TEXT`);
        }
        // a channel that is ok right now was last ok at its last poll
        this.db.exec(`UPDATE provider_poll_state
          SET last_ok_at = last_poll_at
          WHERE last_status = 'ok' AND last_ok_at IS NULL`);
        this.db.pragma("user_version = 10");
      }

      if (version < 11) {
        // v11: multi-host LLM token consumption ledger (actual per-turn tokens
        // from local CLI/agent session logs + remote host pushes). Unlike the
        // retired v3 experiment, this stores exact input/output/cache/reasoning
        // counts without speculative budget extrapolation.
        this.db.exec(`CREATE TABLE IF NOT EXISTS token_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id TEXT NOT NULL UNIQUE,
          host TEXT NOT NULL DEFAULT 'local',
          provider TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          model TEXT,
          project TEXT,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          reasoning_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL
        )`);
        this.db.exec(`CREATE INDEX IF NOT EXISTS idx_token_events_ts ON token_events(timestamp)`);
        this.db.exec(`CREATE INDEX IF NOT EXISTS idx_token_events_provider_ts ON token_events(provider, timestamp)`);
        this.db.exec(`CREATE INDEX IF NOT EXISTS idx_token_events_host_ts ON token_events(host, timestamp)`);
        this.db.exec(`CREATE TABLE IF NOT EXISTS token_ingest_state (
          file_path TEXT PRIMARY KEY,
          offset INTEGER NOT NULL,
          mtime_ms REAL NOT NULL DEFAULT 0,
          file_size INTEGER NOT NULL DEFAULT 0,
          meta_json TEXT,
          updated_at TEXT NOT NULL
        )`);
        this.db.pragma("user_version = 11");
      }

      if (version < 12) {
        // v12: Codex source_id switched from relative subdir path
        // (`<host>:codex:2026/12/29/rollout-...`) to canonical rollout basename
        // (`<host>:codex:rollout-...jsonl`) so moving a session into
        // ~/.codex/archived_sessions/ or compressing to .jsonl.zst never
        // double-counts. Migrate existing rows in-place so remote hosts'
        // already-pushed history (whose bookmarks live on those hosts) is
        // never lost.
        const legacyRows = this.db
          .prepare(
            `SELECT id, source_id, total_tokens, output_tokens
             FROM token_events
             WHERE provider = 'codex' AND (
               source_id LIKE '%/%' OR source_id LIKE '%\\%' OR source_id LIKE '%.zst:%'
             )`,
          )
          .all() as Array<{
            id: number;
            source_id: string;
            total_tokens: number;
            output_tokens: number;
          }>;
        const findBySourceId = this.db.prepare(
          `SELECT id, total_tokens, output_tokens FROM token_events WHERE source_id = ?`,
        );
        const updateSourceId = this.db.prepare(
          `UPDATE token_events SET source_id = ? WHERE id = ?`,
        );
        const deleteById = this.db.prepare(`DELETE FROM token_events WHERE id = ?`);

        for (const row of legacyRows) {
          const canonical = normalizeCodexSourceId(row.source_id);
          if (canonical === row.source_id) continue;
          const existing = findBySourceId.get(canonical) as
            | { id: number; total_tokens: number; output_tokens: number }
            | undefined;
          if (!existing) {
            updateSourceId.run(canonical, row.id);
          } else if (existing.id !== row.id) {
            const legacyIsRicher =
              row.total_tokens > existing.total_tokens ||
              (row.total_tokens === existing.total_tokens &&
                row.output_tokens > existing.output_tokens);
            if (legacyIsRicher) {
              deleteById.run(existing.id);
              updateSourceId.run(canonical, row.id);
            } else {
              deleteById.run(row.id);
            }
          }
        }
        this.db.pragma("user_version = 12");
      }
    }).immediate();
  }

  /** v3: token-usage ledger fed by CLI session logs (token monitoring). */
  private migrateToV3(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS token_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id TEXT NOT NULL UNIQUE,
      provider TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL
    )`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_token_events_provider_ts ON token_events(provider, timestamp)`);
    // Incremental-scan bookmarks: session files are append-only, so a byte
    // offset per file is enough; source_id uniqueness is the crash guard.
    this.db.exec(`CREATE TABLE IF NOT EXISTS ingest_state (
      file_path TEXT PRIMARY KEY,
      offset INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )`);
  }

  /** v2: window_kind column + legacy name normalization + kind backfill. */
  private migrateToV2(): void {
    const columns = this.db.pragma("table_info(quota_snapshots)") as Array<{ name: string }>;
    if (!columns.some((c) => c.name === "window_kind")) {
      this.db.exec(`ALTER TABLE quota_snapshots ADD COLUMN window_kind TEXT`);
    }

    const renameSnap = this.db.prepare(
      `UPDATE quota_snapshots SET window_name = ? WHERE window_name = ?`,
    );
    for (const [legacy, canonical] of Object.entries(LEGACY_WINDOW_RENAMES)) {
      renameSnap.run(canonical, legacy);
    }

    const names = this.db
      .prepare(`SELECT DISTINCT window_name FROM quota_snapshots WHERE window_kind IS NULL`)
      .all() as Array<{ window_name: string }>;
    const backfill = this.db.prepare(
      `UPDATE quota_snapshots SET window_kind = ? WHERE window_name = ? AND window_kind IS NULL`,
    );
    for (const { window_name } of names) {
      backfill.run(classifyWindowKind(window_name), window_name);
    }
  }

  /**
   * Delete snapshots older than the given number of days, except the last one
   * of every provider×window before that day: writes are change-only, so it is
   * the value the kept days begin with. It may also be the ONLY row of a quiet
   * channel, which would vanish from the UI right after a successful poll.
   */
  cleanupOldData(daysToKeep: number = 30): number {
    const cutoff = new Date(Date.now() - daysToKeep * 86_400_000).toISOString();
    const result = this.db
      .prepare(`DELETE FROM quota_snapshots
                WHERE timestamp < ?
                  AND id NOT IN (
                    SELECT MAX(id) FROM quota_snapshots
                    WHERE timestamp < ? GROUP BY provider_id, window_name
                  )`)
      .run(cutoff, cutoff);
    return result.changes;
  }

  /**
   * Hourly housekeeping: prune snapshots, then checkpoint the
   * WAL. Note: `incremental_vacuum` is intentionally NOT called — it's a no-op
   * unless `auto_vacuum=INCREMENTAL` was set before table creation, which this
   * DB never did; space is reclaimed by the one-off `vacuum()` at startup.
   */
  performMaintenance(daysToKeepSnapshots: number = 30): void {
    this.cleanupOldData(daysToKeepSnapshots);
    this.db.pragma('wal_checkpoint(TRUNCATE)');
  }

  /** Flush the WAL into the main db file (pre-rename / backup hygiene). */
  checkpointWal(): void {
    this.db.pragma('wal_checkpoint(TRUNCATE)');
  }

  /**
   * One-off full VACUUM (startup after a migration / long-unpruned DB).
   * Blocks the writer — only called from the daemon bootstrap, not the
   * maintenance loop.
   *
   * In WAL mode VACUUM's whole rewrite lands in the WAL first; without a
   * trailing checkpoint the shrunk pages stay stranded there (main file stays
   * big and a crash loses the vacuum's transaction). So: checkpoint →
   * VACUUM → checkpoint again.
   */
  vacuum(): void {
    this.db.pragma('wal_checkpoint(TRUNCATE)');
    this.db.exec('VACUUM');
    this.db.pragma('wal_checkpoint(TRUNCATE)');
  }

  close(): void {
    this.db.close();
  }

  // ── Provider CRUD ──────────────────────────────────────────────────

  upsertProvider(config: ProviderConfig): void {
    const stmt = this.db.prepare(`
      INSERT INTO providers (id, provider, display_name, credentials, enabled, created_at, updated_at)
      VALUES (@id, @provider, @displayName, @credentials, @enabled, @createdAt, @updatedAt)
      ON CONFLICT(id) DO UPDATE SET
        provider = @provider,
        display_name = @displayName,
        credentials = @credentials,
        enabled = @enabled,
        updated_at = @updatedAt
    `);
    stmt.run({
      id: config.id,
      provider: config.provider,
      displayName: config.displayName,
      credentials: JSON.stringify(config.credentials),
      enabled: config.enabled ? 1 : 0,
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
    });
  }

  getProvider(id: string): ProviderConfig | null {
    const row = this.db
      .prepare("SELECT * FROM providers WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToProvider(row) : null;
  }

  /** Look up a provider by its slug (e.g. "codex", "claude") */
  getProviderBySlug(slug: string): ProviderConfig | null {
    const row = this.db
      .prepare("SELECT * FROM providers WHERE provider = ?")
      .get(slug) as Record<string, unknown> | undefined;
    return row ? this.rowToProvider(row) : null;
  }

  listProviders(): ProviderConfig[] {
    const rows = this.db
      .prepare("SELECT * FROM providers")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.rowToProvider(r));
  }

  deleteProvider(id: string): void {
    // FK children must go first (foreign_keys = ON, no ON DELETE CASCADE):
    // quota_snapshots, plus the un-FK'd provider_poll_state.
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM quota_snapshots WHERE provider_id = ?").run(id);
      this.db.prepare("DELETE FROM provider_poll_state WHERE provider_id = ?").run(id);
      this.db.prepare("DELETE FROM providers WHERE id = ?").run(id);
    })();
  }

  private rowToProvider(row: Record<string, unknown>): ProviderConfig {
    return {
      id: row.id as string,
      provider: row.provider as string,
      displayName: row.display_name as string,
      credentials: JSON.parse(row.credentials as string) as Record<string, string>,
      enabled: row.enabled === 1,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
  }

  // ── Snapshot CRUD ──────────────────────────────────────────────────

  /**
   * Write a snapshot — but only when it actually changed. Quota windows mostly
   * tick once per session/usage burst; at a 10-min poll cadence a no-change
   * write would inflate the table by ~26k rows/day with zero information.
   * Returns `true` when a row was written, `false` when the latest row for this
   * provider×window already matches (used/total/unit/reset_at).
   */
  insertSnapshot(snap: UsageSnapshot, providerId: string): boolean {
    // Clamp: over-limit PAYG accounts (usage > credits) would otherwise persist
    // a negative remaining_pct that renders as "-$2.00".
    const remainingPct =
      typeof snap.remainingPct === "number" && Number.isFinite(snap.remainingPct)
        ? Math.min(100, Math.max(0, snap.remainingPct))
        : snap.total > 0
          ? Math.min(100, Math.max(0, ((snap.total - snap.used) / snap.total) * 100))
          : 0;

    const latest = this.db
      .prepare(
        `SELECT used, total, unit, window_kind, remaining_pct, reset_at FROM quota_snapshots
         WHERE provider_id = ? AND window_name = ?
         ORDER BY id DESC LIMIT 1`
      )
      .get(providerId, snap.windowName) as { used: number; total: number; unit: string; window_kind: string | null; remaining_pct: number; reset_at: string | null } | undefined;

    // reset_at compares at MINUTE granularity: some adapters can only parse
    // human text ("1 hour 56 minutes") floored to minutes, so their computed
    // reset instant drifts up to 59s between polls — exact comparison would
    // defeat change-only writes and write a row per poll per window.
    const resetMinute = (iso: string | null | undefined) => (iso ? iso.slice(0, 16) : null);
    const snapKind = snap.windowKind ?? classifyWindowKind(snap.windowName);
    if (latest && latest.used === snap.used && latest.total === snap.total
        && latest.unit === snap.unit && latest.remaining_pct === remainingPct
        && (latest.window_kind ?? null) === snapKind
        && resetMinute(latest.reset_at) === resetMinute(snap.resetAt ?? null)) {
      return false;
    }

    this.db
      .prepare(
        `INSERT INTO quota_snapshots (timestamp, provider_id, window_name, window_kind, used, total, unit, remaining_pct, reset_at)
         VALUES (@timestamp, @providerId, @windowName, @windowKind, @used, @total, @unit, @remainingPct, @resetAt)`
      )
      .run({
        timestamp: snap.timestamp,
        providerId,
        windowName: snap.windowName,
        windowKind: snap.windowKind ?? classifyWindowKind(snap.windowName),
        used: snap.used,
        total: snap.total,
        unit: snap.unit,
        remainingPct,
        resetAt: snap.resetAt,
      });
    return true;
  }

  /**
   * Delete snapshot rows for the named windows only. The scheduler calls this
   * after a window has been missing from consecutive successful polls (renamed
   * or retired upstream) — a blanket "delete everything not in the current
   * set" would erase history during transient adapter fallbacks.
   */
  pruneWindows(providerId: string, windowNames: string[]): void {
    if (windowNames.length === 0) return;
    const placeholders = windowNames.map(() => '?').join(',');
    this.db
      .prepare(
        `DELETE FROM quota_snapshots
         WHERE provider_id = ? AND window_name IN (${placeholders})`,
      )
      .run(providerId, ...windowNames);
  }

  /**
   * Record a poll attempt — the freshness signal. On success `plan` carries
   * the provider-reported subscription tier (null when this provider doesn't
   * report one; that CLEARS a stale label rather than keeping it). Errors
   * leave the previous plan untouched.
   */
  /** 'rate_limited' is a wait, not a failure: the upstream is throttling the
   *  account, the last reading stands, `error` says when we ask again.
   *  'auth_expired' is the login: the channel is fine, signing in again is
   *  the fix — kept apart from 'error' so a surface can say so. */
  recordPoll(
    providerId: string,
    status: PollStatus,
    error?: string,
    plan?: string | null,
  ): void {
    if (status === "ok") {
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO provider_poll_state (provider_id, last_poll_at, last_status, last_error, plan, last_ok_at)
           VALUES (?, ?, ?, NULL, ?, ?)
           ON CONFLICT(provider_id) DO UPDATE SET
             last_poll_at = excluded.last_poll_at,
             last_status = excluded.last_status,
             last_error = NULL,
             plan = excluded.plan,
             last_ok_at = excluded.last_ok_at`,
        )
        .run(providerId, now, status, plan ?? null, now);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO provider_poll_state (provider_id, last_poll_at, last_status, last_error, plan)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(provider_id) DO UPDATE SET
           last_poll_at = excluded.last_poll_at,
           last_status = excluded.last_status,
           last_error = excluded.last_error`,
      )
      .run(providerId, new Date().toISOString(), status, error ?? null);
  }

  getPollState(providerId: string): PollState | null {
    const row = this.db
      .prepare(`SELECT last_poll_at AS lastPollAt, last_status AS lastStatus, last_error AS lastError, plan, last_ok_at AS lastOkAt
                FROM provider_poll_state WHERE provider_id = ?`)
      .get(providerId) as PollState | undefined;
    return row ?? null;
  }

  /**
   * Provider ids hidden by the OpenCode Go → Command Code GOAT fallback rule
   * (enabled pair only; other providers never hidden here).
   */
  hiddenFallbackProviderIds(snapshots: LatestSnapshot[] = this.getLatestSnapshots()): Set<string> {
    const windowsByProvider = new Map<string, Array<{ windowKind: string; used: number; total: number; unit: string; remainingPct: number }>>();
    for (const w of snapshots) {
      const list = windowsByProvider.get(w.providerId) ?? [];
      list.push({ windowKind: w.windowKind, used: w.used, total: w.total, unit: w.unit, remainingPct: w.remainingPct });
      windowsByProvider.set(w.providerId, list);
    }
    return hiddenFallbackProviderIds(
      this.listProviders().map((p) => {
        const poll = this.getPollState(p.id);
        return {
          id: p.id,
          providerType: p.provider,
          enabled: p.enabled,
          lastStatus: poll?.lastStatus ?? null,
          lastPollAt: poll?.lastPollAt ?? null,
          windows: windowsByProvider.get(p.id) ?? [],
        };
      }),
    );
  }

  /**
   * Record which windows the provider's latest SUCCESSFUL poll carried — the
   * set every surface may show (see getLatestSnapshots). Written only on
   * success, so a failing channel keeps the windows of its last good reading.
   * Upserts: the scheduler calls it just before the poll's own 'ok' is
   * recorded, and on a channel's first success that row does not exist yet.
   */
  setLiveWindows(providerId: string, windowNames: string[]): void {
    this.db
      .prepare(
        `INSERT INTO provider_poll_state (provider_id, last_poll_at, last_status, live_windows, last_ok_at)
         VALUES (?, ?, 'ok', ?, ?)
         ON CONFLICT(provider_id) DO UPDATE SET live_windows = excluded.live_windows`,
      )
      .run(providerId, new Date().toISOString(), JSON.stringify(windowNames), new Date().toISOString());
  }

  getSnapshots(providerId: string, windowName: string, since: string): UsageSnapshot[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM quota_snapshots
         WHERE provider_id = ? AND window_name = ? AND timestamp >= ?
         ORDER BY timestamp ASC`
      )
      .all(providerId, windowName, since) as Record<string, unknown>[];
    return rows.map((r) => ({
      timestamp: r.timestamp as string,
      provider: r.provider_id as string,
      account: "",
      windowName: r.window_name as string,
      windowKind: this.rowKind(r),
      used: r.used as number,
      total: r.total as number,
      unit: r.unit as string,
      resetAt: (r.reset_at as string) ?? null,
    }));
  }

  /**
   * Latest snapshot row per provider+window — what every surface shows.
   *
   * A window the provider's latest successful poll no longer carried is left
   * out the moment that poll lands: a plan change that removes a limit (Codex
   * Plus → Pro retires the 5-hour window) must take it off screen, not leave
   * it at its last reading — which for a day was "100% used". Its rows are
   * NOT deleted here: they stay until the scheduler's MISSING_WINDOW_TTL
   * prunes them, because a transient adapter fallback must not erase history.
   * `includeMissing` reaches those rows (the scheduler's prune tracking);
   * a provider with no successful poll recorded yet is returned whole.
   */
  getLatestSnapshots(
    providerId?: string,
    opts: { includeMissing?: boolean } = {},
  ): LatestSnapshot[] {
    // One statement, so the rows and the live-window record are read from the
    // same snapshot of the database: as two queries, a poll committing in
    // between showed a channel's new window set against its old rows — a
    // channel with none in common came back empty for one read.
    const sql = `
      SELECT s.provider_id, p.display_name, p.provider as provider_type,
             s.window_name, s.window_kind, s.used, s.total, s.unit, s.remaining_pct, s.reset_at, s.timestamp,
             ps.live_windows
      FROM quota_snapshots s
      JOIN providers p ON s.provider_id = p.id
      LEFT JOIN provider_poll_state ps ON ps.provider_id = s.provider_id
      WHERE s.id IN (
        SELECT MAX(id) FROM quota_snapshots
        ${providerId ? 'WHERE provider_id = ?' : ''}
        GROUP BY provider_id, window_name
      )
      ORDER BY p.display_name, s.window_name
    `;
    const params: unknown[] = providerId ? [providerId] : [];
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return sortSnapshotsForDisplay(
      rows
        .filter((r) => {
          if (opts.includeMissing) return true;
          const carried = liveWindowNames(r.live_windows);
          return carried === null || carried.has(r.window_name as string);
        })
        .map((r) => ({
          providerId: r.provider_id as string,
          displayName: r.display_name as string,
          providerType: r.provider_type as string,
          windowName: r.window_name as string,
          windowKind: this.rowKind(r),
          used: r.used as number,
          total: r.total as number,
          unit: r.unit as string,
          remainingPct: r.remaining_pct as number,
          resetAt: (r.reset_at as string) ?? null,
          timestamp: r.timestamp as string,
        })),
    );
  }

  /** Same visibility rules as the live quota feed, in one read transaction. */
  getQuotaHistory(id: string, hidden?: HiddenWindows): QuotaHistory | null {
    return this.db.transaction(() => {
      if (!this.getProvider(id)?.enabled) return null;
      const all = this.getLatestSnapshots();
      if (this.hiddenFallbackProviderIds(all).has(id)) return null;
      const visible = withoutHiddenWindows(all.filter((w) => w.providerId === id), hidden);
      return readHistory(this.db, id, visible, this.getPollState(id)?.lastOkAt ?? null);
    })();
  }

  /** The history of windows the caller has already read, without reading all accounts again. */
  readWindowHistory(
    providerId: string,
    windows: Pick<LatestSnapshot, "windowName" | "windowKind" | "unit">[],
    lastOkAt: string | null,
    days?: number,
  ): QuotaHistory {
    return readHistory(this.db, providerId, windows, lastOkAt, days);
  }

  private rowKind(r: Record<string, unknown>): WindowKind {
    return typeof r.window_kind === "string" && r.window_kind
      ? (r.window_kind as WindowKind)
      : classifyWindowKind(r.window_name as string);
  }

  // ── Token usage ledger (v11) ─────────────────────────────────────────

  getTokenIngestState(filePath: string): TokenIngestState | null {
    const row = this.db
      .prepare(
        `SELECT file_path, offset, mtime_ms, file_size, meta_json
         FROM token_ingest_state WHERE file_path = ?`,
      )
      .get(filePath) as
      | {
          file_path: string;
          offset: number;
          mtime_ms: number;
          file_size: number;
          meta_json: string | null;
        }
      | undefined;
    if (!row) return null;
    let meta: Record<string, string> = {};
    if (row.meta_json) {
      try {
        const parsed = JSON.parse(row.meta_json);
        if (parsed && typeof parsed === "object") meta = parsed as Record<string, string>;
      } catch {
        meta = {};
      }
    }
    return {
      filePath: row.file_path,
      offset: row.offset,
      mtimeMs: row.mtime_ms,
      fileSize: row.file_size,
      meta,
    };
  }

  setTokenIngestState(state: TokenIngestState): void {
    this.db
      .prepare(
        `INSERT INTO token_ingest_state (file_path, offset, mtime_ms, file_size, meta_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(file_path) DO UPDATE SET
           offset = excluded.offset,
           mtime_ms = excluded.mtime_ms,
           file_size = excluded.file_size,
           meta_json = excluded.meta_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        state.filePath,
        state.offset,
        state.mtimeMs,
        state.fileSize,
        Object.keys(state.meta).length > 0 ? JSON.stringify(state.meta) : null,
        new Date().toISOString(),
      );
  }

  /**
   * Idempotently upsert token events in one transaction.
   * When a streaming turn is rewritten with the same source_id (e.g. Claude
   * Code rewriting an assistant message as output tokens finish), the larger
   * final count replaces the partial stub while duplicates stay no-ops.
   */
  upsertTokenEvents(events: TokenEvent[]): { inserted: number; updated: number } {
    if (events.length === 0) return { inserted: 0, updated: 0 };
    const existingStmt = this.db.prepare(
      `SELECT total_tokens, output_tokens, cache_read_tokens, model, project FROM token_events WHERE source_id = ?`,
    );
    const insertStmt = this.db.prepare(
      `INSERT INTO token_events (
         source_id, host, provider, timestamp, model, project,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
         reasoning_tokens, total_tokens
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const updateStmt = this.db.prepare(
      `UPDATE token_events SET
         host = ?, provider = ?, timestamp = ?, model = COALESCE(?, model),
         project = COALESCE(?, project),
         input_tokens = ?, output_tokens = ?, cache_read_tokens = ?,
         cache_write_tokens = ?, reasoning_tokens = ?, total_tokens = ?
       WHERE source_id = ?`,
    );
    const metaOnlyStmt = this.db.prepare(
      `UPDATE token_events SET
         model = COALESCE(model, ?),
         project = COALESCE(project, ?)
       WHERE source_id = ?`,
    );

    let inserted = 0;
    let updated = 0;
    const run = this.db.transaction((batch: TokenEvent[]) => {
      for (const e of batch) {
        const cur = existingStmt.get(e.sourceId) as
          | {
              total_tokens: number;
              output_tokens: number;
              cache_read_tokens: number;
              model: string | null;
              project: string | null;
            }
          | undefined;
        if (!cur) {
          insertStmt.run(
            e.sourceId,
            e.host,
            e.provider,
            e.timestamp,
            e.model,
            e.project,
            e.inputTokens,
            e.outputTokens,
            e.cacheReadTokens,
            e.cacheWriteTokens,
            e.reasoningTokens,
            e.totalTokens,
          );
          inserted += 1;
        } else if (
          (e.totalTokens > cur.total_tokens &&
            (e.outputTokens >= cur.output_tokens || e.totalTokens > cur.total_tokens / 0.9)) ||
          (e.outputTokens > cur.output_tokens && e.totalTokens >= cur.total_tokens * 0.9) ||
          (e.totalTokens === cur.total_tokens &&
            e.outputTokens === cur.output_tokens &&
            e.cacheReadTokens > cur.cache_read_tokens)
        ) {
          updateStmt.run(
            e.host,
            e.provider,
            e.timestamp,
            e.model,
            e.project,
            e.inputTokens,
            e.outputTokens,
            e.cacheReadTokens,
            e.cacheWriteTokens,
            e.reasoningTokens,
            e.totalTokens,
            e.sourceId,
          );
          updated += 1;
        } else if ((!cur.model && e.model) || (!cur.project && e.project)) {
          metaOnlyStmt.run(e.model, e.project, e.sourceId);
          updated += 1;
        }
      }
    });
    run.immediate(events);
    return { inserted, updated };
  }

  /** Aggregate token usage for Web dashboard, CLI `tokens`, and MCP `get_token_usage`. */
  queryTokenSummary(opts: TokenQueryOptions = {}): TokenUsageSummary {
    const range = opts.range ?? "7d";
    const { since, until, tzOffsetMin } = resolveRangeWindow(range, opts.tzOffsetMin, opts.nowMs);
    const tzMod = `${tzOffsetMin >= 0 ? "+" : ""}${tzOffsetMin} minutes`;

    const where: string[] = [];
    const params: unknown[] = [];
    if (since) {
      where.push("timestamp >= ?");
      params.push(since);
    }
    if (range !== "all" || opts.nowMs !== undefined) {
      where.push("timestamp <= ?");
      params.push(until);
    }
    if (opts.provider?.trim()) {
      where.push("provider = ?");
      params.push(opts.provider.trim().toLowerCase());
    }
    if (opts.host?.trim()) {
      where.push("LOWER(host) = ?");
      params.push(opts.host.trim().toLowerCase());
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    const sumCols = `
      COALESCE(SUM(input_tokens), 0) AS inputTokens,
      COALESCE(SUM(output_tokens), 0) AS outputTokens,
      COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
      COALESCE(SUM(cache_write_tokens), 0) AS cacheWriteTokens,
      COALESCE(SUM(reasoning_tokens), 0) AS reasoningTokens,
      COALESCE(SUM(total_tokens), 0) AS totalTokens,
      COUNT(*) AS calls
    `;

    // Execute all aggregation inside a single deferred read transaction with ONE
    // grouped table scan so totals, byProvider, byModel, byDay, byProject, and
    // byHost share a single WAL snapshot with zero redundant temp B-trees.
    // Model-level grouping computes exact public API-equivalent USD cost and
    // cost-normalized equivalent tokens ($1/M eq. tok) without scanning raw rows
    // in JS; independent bucket rounding stays within ±N/2 eq. tokens of totals.
    type RawCounts = {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      reasoningTokens: number;
      totalTokens: number;
      calls: number;
    };
    const roundUsd = (usd: number) => Math.round(usd * 10000) / 10000;
    const emptyRaw = (): RawCounts => ({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      calls: 0,
    });
    const addRaw = (acc: RawCounts, r: RawCounts) => {
      acc.inputTokens += r.inputTokens;
      acc.outputTokens += r.outputTokens;
      acc.cacheReadTokens += r.cacheReadTokens;
      acc.cacheWriteTokens += r.cacheWriteTokens;
      acc.reasoningTokens += r.reasoningTokens;
      acc.totalTokens += r.totalTokens;
      acc.calls += r.calls;
    };
    const finalize = (raw: RawCounts, costUsd: number): TokenTotals => ({
      ...raw,
      estimatedCostUsd: roundUsd(costUsd),
      equivalentTokens: costToEquivalentTokens(costUsd),
    });

    // Retain the union of top-N by raw totalTokens AND top-N by equivalentTokens
    // so high-cost / lower-raw models or projects (e.g. Claude Opus) are never
    // silently dropped when a client switches to equivalent-cost sorting.
    const keepTopUnion = <T extends TokenTotals>(
      items: T[],
      limit: number,
      cmpRaw: (a: T, b: T) => number,
      cmpEq: (a: T, b: T) => number,
    ): T[] => {
      if (items.length <= limit) return [...items].sort(cmpRaw);
      const byRaw = [...items].sort(cmpRaw).slice(0, limit);
      const byEq = [...items].sort(cmpEq).slice(0, limit);
      const kept = new Set<T>(byRaw);
      for (const item of byEq) kept.add(item);
      return Array.from(kept).sort(cmpRaw);
    };

    return this.db.transaction(() => {
      let slot: ReturnType<typeof slotGrid> | undefined;
      if (opts.slots) {
        // "all" has no bounds: a host whose clock is ahead has events after now.
        const { first, last } = this.db
          .prepare(`SELECT MIN(timestamp) AS first, MAX(timestamp) AS last FROM token_events ${whereSql}`)
          .get(...params) as { first: string | null; last: string | null };
        slot = slotGrid(
          Date.parse(since ?? first ?? until),
          Math.max(Date.parse(until), Date.parse(last ?? until)),
          tzOffsetMin,
        );
      }
      const slotSql = slot
        ? `(CAST(strftime('%s', timestamp) AS INTEGER) - ${slot.start / 1000}) / ${slot.ms / 1000}`
        : "";
      const groupedRows = this.db
        .prepare(
          `SELECT strftime('%Y-%m-%d', datetime(timestamp, ?)) AS day,
                  host,
                  COALESCE(project, '(unknown)') AS project,
                  provider,
                  COALESCE(model, 'unknown') AS model,
                  ${slot ? `${slotSql} AS slot,` : ""}
                  MAX(timestamp) AS lastEventAt,
                  ${sumCols}
           FROM token_events ${whereSql}
           GROUP BY 1, 2, 3, 4, 5${slot ? ", 6" : ""}`,
        )
        .all(tzMod, ...params) as Array<
        RawCounts & {
          day: string | null;
          host: string;
          project: string;
          provider: string;
          model: string;
          slot?: number;
          lastEventAt: string | null;
        }
      >;

      const totalRaw = emptyRaw();
      let totalUsd = 0;
      const provMap = new Map<string, { raw: RawCounts; usd: number }>();
      const modelMap = new Map<string, { provider: string; model: string; raw: RawCounts; usd: number }>();
      const dayMap = new Map<
        string,
        {
          raw: RawCounts;
          usd: number;
          byProvider: Record<string, number>;
          byProviderUsd: Record<string, number>;
        }
      >();
      const projMap = new Map<string, { raw: RawCounts; usd: number; providers: Set<string> }>();
      const hostMap = new Map<string, { raw: RawCounts; usd: number; lastEventAt: string | null }>();

      const slotList: Array<Omit<TokenSlot, "equivalent"> & { usd: Record<string, number> }> = [];
      if (slot) {
        for (let i = 0; i < slot.count; i++)
          slotList.push({
            at: new Date(slot.start + i * slot.ms).toISOString(),
            tokens: {},
            usd: {},
            calls: {},
          });
      }

      for (const r of groupedRows) {
        const usd = estimateTokenCostUsd(r.provider, r.model, r);
        const part = r.slot === undefined ? undefined : slotList[r.slot];
        if (part) {
          part.tokens[r.provider] = (part.tokens[r.provider] ?? 0) + r.totalTokens;
          part.usd[r.provider] = (part.usd[r.provider] ?? 0) + usd;
          part.calls[r.provider] = (part.calls[r.provider] ?? 0) + r.calls;
        }
        addRaw(totalRaw, r);
        totalUsd += usd;

        let p = provMap.get(r.provider);
        if (!p) {
          p = { raw: emptyRaw(), usd: 0 };
          provMap.set(r.provider, p);
        }
        addRaw(p.raw, r);
        p.usd += usd;

        const mKey = `${r.provider}\0${r.model}`;
        let m = modelMap.get(mKey);
        if (!m) {
          m = { provider: r.provider, model: r.model, raw: emptyRaw(), usd: 0 };
          modelMap.set(mKey, m);
        }
        addRaw(m.raw, r);
        m.usd += usd;

        if (r.day) {
          let d = dayMap.get(r.day);
          if (!d) {
            d = { raw: emptyRaw(), usd: 0, byProvider: {}, byProviderUsd: {} };
            dayMap.set(r.day, d);
          }
          addRaw(d.raw, r);
          d.usd += usd;
          d.byProvider[r.provider] = (d.byProvider[r.provider] ?? 0) + r.totalTokens;
          d.byProviderUsd[r.provider] = (d.byProviderUsd[r.provider] ?? 0) + usd;
        }

        let pr = projMap.get(r.project);
        if (!pr) {
          pr = { raw: emptyRaw(), usd: 0, providers: new Set() };
          projMap.set(r.project, pr);
        }
        addRaw(pr.raw, r);
        pr.usd += usd;
        pr.providers.add(r.provider);

        let h = hostMap.get(r.host);
        if (!h) {
          h = { raw: emptyRaw(), usd: 0, lastEventAt: r.lastEventAt };
          hostMap.set(r.host, h);
        }
        addRaw(h.raw, r);
        h.usd += usd;
        if (r.lastEventAt && (!h.lastEventAt || r.lastEventAt > h.lastEventAt)) {
          h.lastEventAt = r.lastEventAt;
        }
      }

      const totals = finalize(totalRaw, totalUsd);

      const byProvider = Array.from(provMap.entries())
        .map(([provider, acc]) => ({
          provider,
          displayName: providerDisplayName(provider),
          ...finalize(acc.raw, acc.usd),
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens || a.provider.localeCompare(b.provider));

      const byModelAll = Array.from(modelMap.values()).map((acc) => ({
        provider: acc.provider,
        model: acc.model,
        ...finalize(acc.raw, acc.usd),
      }));
      const byModel = keepTopUnion(
        byModelAll,
        40,
        (a, b) =>
          b.totalTokens - a.totalTokens ||
          a.model.localeCompare(b.model) ||
          a.provider.localeCompare(b.provider),
        (a, b) =>
          b.equivalentTokens - a.equivalentTokens ||
          a.model.localeCompare(b.model) ||
          a.provider.localeCompare(b.provider),
      );

      const byDay = Array.from(dayMap.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([day, acc]) => {
          const byProviderEquivalent: Record<string, number> = {};
          for (const [prov, usd] of Object.entries(acc.byProviderUsd)) {
            byProviderEquivalent[prov] = costToEquivalentTokens(usd);
          }
          return {
            day,
            ...finalize(acc.raw, acc.usd),
            byProvider: acc.byProvider,
            byProviderEquivalent,
          };
        });

      const byProjectAll = Array.from(projMap.entries()).map(([project, acc]) => ({
        project,
        providers: Array.from(acc.providers).sort(),
        ...finalize(acc.raw, acc.usd),
      }));
      const byProject = keepTopUnion(
        byProjectAll,
        25,
        (a, b) => b.totalTokens - a.totalTokens || a.project.localeCompare(b.project),
        (a, b) => b.equivalentTokens - a.equivalentTokens || a.project.localeCompare(b.project),
      );

      const byHost = Array.from(hostMap.entries())
        .map(([host, acc]) => ({
          host,
          lastEventAt: acc.lastEventAt,
          ...finalize(acc.raw, acc.usd),
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens || a.host.localeCompare(b.host));

      const allHostsRows = this.db
        .prepare(`SELECT DISTINCT host FROM token_events ORDER BY host ASC`)
        .all() as Array<{ host: string }>;

      return {
        range,
        since,
        until,
        tzOffsetMin,
        totals,
        byProvider,
        byModel,
        byDay,
        byProject,
        byHost,
        hosts: allHostsRows.map((r) => r.host),
        ...(slot && {
          slots: {
            stepMin: slot.ms / 60_000,
            list: slotList.map(({ at, tokens, usd, calls }) => ({
              at,
              tokens,
              equivalent: Object.fromEntries(
                Object.entries(usd).map(([id, n]) => [id, costToEquivalentTokens(n)]),
              ),
              calls,
            })),
          },
        }),
      };
    })();
  }
}
