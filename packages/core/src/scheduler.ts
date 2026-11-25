import type { ProviderQuota } from './types.js';
import type { ProviderRegistry } from './providers/index.js';
import type { ProviderAdapter } from './providers/types.js';
import type { QuotaDB } from './db.js';
import { fetchWithRefresh } from './auth/token-manager.js';

// ── Scheduler config ───────────────────────────────────────────────────

export interface SchedulerConfig {
  registry: ProviderRegistry;
  db: QuotaDB;
  onQuotaFetched?: (providerId: string, quota: ProviderQuota) => void;
  /** Poll threw (auth expired, network down, bad credentials…). Without this
   *  hook failures vanish silently and the UI shows "等待采集" forever. */
  onPollError?: (providerId: string, error: unknown) => void;
  /** The upstream is throttling this account (status 'rate_limited'). A wait,
   *  not a failure — the last reading stands. Without this hook it is
   *  reported through onPollError instead, so it is never silently dropped. */
  onRateLimited?: (providerId: string, quota: ProviderQuota) => void;
  baseIntervalMs?: number;   // default 15_000
  activeIntervalMs?: number; // default 10_000 (usage moving)
  idleIntervalMs?: number;   // default 60_000 (3+ unchanged polls)
}

// Near-realtime defaults: the dashboard should reflect a burst of usage in
// ~10s, not tens of minutes. Providers that can't tolerate this cadence set
// ProviderAdapter.minPollIntervalMs and get clamped per provider.
const DEFAULT_BASE_MS = 15_000;
const DEFAULT_ACTIVE_MS = 10_000;
const DEFAULT_IDLE_MS = 60_000;
const RECONCILE_MS = 30_000;
/** How long a window must be absent from successful polls before its rows go. */
const MISSING_WINDOW_TTL_MS = 24 * 3_600_000;

// ── Per-provider tracking state ────────────────────────────────────────

interface ProviderState {
  timer: ReturnType<typeof setInterval> | null;
  lastUsedValues: number[];   // ring buffer of last 3 `used` values across all windows
  pollCount: number;
  currentInterval: number;
}

// ── QuotaScheduler ─────────────────────────────────────────────────────

export class QuotaScheduler {
  private readonly config: Required<
    Pick<SchedulerConfig, 'baseIntervalMs' | 'activeIntervalMs' | 'idleIntervalMs'>
  > & Omit<SchedulerConfig, 'baseIntervalMs' | 'activeIntervalMs' | 'idleIntervalMs'>;

  private readonly states = new Map<string, ProviderState>();
  /** Last poll START per provider (any path) — enforces adapter floors for forced polls. */
  private readonly lastPollStartedAt = new Map<string, number>();
  /** Providers with a poll currently in flight. The minPollIntervalMs floor
   *  only exists for adapters that declare one — a scheduled tick and a
   *  forced pollNow (dashboard auto-refresh) landing in the same instant
   *  otherwise hit the upstream twice per cycle (observed live: codex/kimi
   *  logging every window twice, 6ms apart, while the dashboard's 60s
   *  force-poll ran in lockstep with the 60s idle tick). */
  private readonly inFlightPolls = new Set<string>();
  /** Windows missing from the last successful poll, per provider — prune hysteresis. */
  private readonly missingWindows = new Map<string, Map<string, number>>();
  private running = false;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: SchedulerConfig) {
    this.config = {
      registry: config.registry,
      db: config.db,
      onQuotaFetched: config.onQuotaFetched,
      onPollError: config.onPollError,
      onRateLimited: config.onRateLimited,
      baseIntervalMs: config.baseIntervalMs ?? DEFAULT_BASE_MS,
      activeIntervalMs: config.activeIntervalMs ?? DEFAULT_ACTIVE_MS,
      idleIntervalMs: config.idleIntervalMs ?? DEFAULT_IDLE_MS,
    };
  }

  // ── Public API ─────────────────────────────────────────────────────

  start(): void {
    if (this.running) return;
    this.running = true;

    this.reconcileProviders();

    // Providers can be added/removed/disabled by the web UI or CLI while the
    // daemon runs — re-sync the schedule with the DB so those changes take
    // effect without a daemon restart (a removed provider otherwise keeps
    // being polled: FK errors on snapshot insert, orphan poll state, and
    // wasted calls against rate-limited upstreams).
    this.reconcileTimer = setInterval(() => {
      try {
        this.reconcileProviders();
      } catch {
        /* DB hiccup — retry next tick */
      }
    }, RECONCILE_MS);
  }

  stop(): void {
    this.running = false;
    if (this.reconcileTimer !== null) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    for (const [, state] of this.states) {
      if (state.timer !== null) {
        clearInterval(state.timer);
        state.timer = null;
      }
    }
    this.states.clear();
  }

  /** Re-sync scheduled polls with the DB: schedule new/enabled, drop removed/disabled. */
  reconcileProviders(): void {
    if (!this.running) return;
    const wanted = new Set(
      this.config.db.listProviders().filter((p) => p.enabled).map((p) => p.id),
    );
    for (const [id, state] of this.states) {
      if (!wanted.has(id)) {
        if (state.timer !== null) clearInterval(state.timer);
        this.states.delete(id);
      }
    }
    for (const id of wanted) this.scheduleProvider(id);
  }

  isRunning(): boolean {
    return this.running;
  }

  /** Force immediate poll for a specific provider, or all if omitted. */
  async pollNow(providerId?: string): Promise<void> {
    if (providerId) {
      await this.pollProvider(providerId);
    } else {
      const providers = this.config.db.listProviders().filter((p) => p.enabled);
      await Promise.all(providers.map((p) => this.pollProvider(p.id)));
    }
  }

  /** Get the current adaptive interval for a provider. */
  getIntervalMs(providerId: string): number {
    const state = this.states.get(providerId);
    return state?.currentInterval ?? this.config.baseIntervalMs;
  }

  // ── Internal scheduling ────────────────────────────────────────────

  /** Clamp an interval to the adapter's declared floor (heavy/rate-limited upstreams). */
  private clampInterval(providerId: string, intervalMs: number): number {
    const providerConfig = this.config.db.getProvider(providerId);
    const adapter = providerConfig
      ? this.config.registry.get(providerConfig.provider)
      : undefined;
    return Math.max(intervalMs, adapter?.minPollIntervalMs ?? 0);
  }

  private scheduleProvider(providerId: string): void {
    if (this.states.has(providerId)) return;

    const interval = this.clampInterval(providerId, this.config.baseIntervalMs);
    const state: ProviderState = {
      timer: null,
      lastUsedValues: [],
      pollCount: 0,
      currentInterval: interval,
    };
    this.states.set(providerId, state);

    state.timer = setInterval(() => {
      void this.pollProvider(providerId);
    }, interval);
  }

  private async pollProvider(providerId: string): Promise<void> {
    const providerConfig = this.config.db.getProvider(providerId);
    if (!providerConfig || !providerConfig.enabled) return;

    const adapter = this.config.registry.get(providerConfig.provider);
    if (!adapter) return;

    // Never two concurrent polls of one provider — see inFlightPolls.
    if (this.inFlightPolls.has(providerId)) return;

    // Adapter-declared minimum spacing applies to EVERY entry path — the
    // scheduled tick already respects it via clampInterval, but forced polls
    // (dashboard auto-refresh every 60s, manual button) would otherwise slam
    // rate-limited upstreams like Claude's 5-minute usage endpoint. Skip
    // quietly: the scheduled tick owns the cadence.
    const minPollMs = adapter.minPollIntervalMs ?? 0;
    const lastStarted = this.lastPollStartedAt.get(providerId);
    if (minPollMs > 0 && lastStarted !== undefined && Date.now() - lastStarted < minPollMs) {
      return;
    }
    this.lastPollStartedAt.set(providerId, Date.now());
    this.inFlightPolls.add(providerId);
    try {
      await this.runPoll(providerId, providerConfig, adapter);
    } finally {
      this.inFlightPolls.delete(providerId);
    }
  }

  private async runPoll(
    providerId: string,
    providerConfig: NonNullable<ReturnType<QuotaDB['getProvider']>>,
    adapter: ProviderAdapter,
  ): Promise<void> {

    // Sibling instances of the same provider type with their own hand-set keys
    // — the env-var override in resolveCredentials stands down when these
    // differ, so a multi-account setup isn't silently collapsed onto one key.
    // DISABLED siblings count too: their stored key still marks that account
    // as occupied, otherwise disabling the env-key sibling lets the override
    // clobber the remaining account's hand-set key.
    const siblingApiKeys = this.config.db
      .listProviders()
      .filter((p) => p.provider === providerConfig.provider && p.id !== providerId)
      .map((p) => p.credentials.apiKey)
      .filter((k): k is string => k !== undefined);

    // Keep-alive: resolve freshest token from the official CLI file; on
    // auth_expired, proactively refresh via the provider's token endpoint and retry.
    let quota: ProviderQuota;
    try {
      quota = await fetchWithRefresh(providerConfig, adapter, { siblingApiKeys });
    } catch (err) {
      // On fetch error, don't update tracking state — but DO surface it,
      // otherwise a broken credential reads as "等待采集" indefinitely.
      this.config.onPollError?.(providerId, err);
      return;
    }

    // Providers report failures as an envelope (status + error), not a throw —
    // surface those too, otherwise "token=test" reads as "等待采集" forever.
    //
    // Throttling is a wait rather than a failure: the adapter says when it
    // will ask again and the last reading stands, so it gets its own poll
    // state (recorded through onRateLimited) instead of "error" — which the
    // dashboard showed as 采集失败 and the MCP dispatcher treated as a dead
    // channel for as long as the upstream kept throttling.
    if (quota.status === 'rate_limited') {
      if (this.config.onRateLimited) this.config.onRateLimited(providerId, quota);
      else this.config.onPollError?.(providerId, new Error(quota.error ?? 'rate limited'));
      return;
    }
    if (quota.status !== 'ok') {
      this.config.onPollError?.(providerId, new Error(quota.error ?? quota.status));
      return;
    }

    // An ok envelope with ZERO windows is upstream shape drift, not health —
    // grok's 2026-10 zero-omission drift sailed through here as "ok" for a
    // whole window cycle while the dashboard froze on the previous reading
    // (change-only writes never fired). Every healthy response carries ≥1
    // window (progress bars or balance), so this is always a failure. Surface
    // it: poll_state goes error, the dashboard flags 采集失败, and the last
    // good numbers stay visible with stale markers instead of silently rotting.
    if (quota.windows.length === 0) {
      this.config.onPollError?.(
        providerId,
        new Error('ok response carried no windows — upstream shape drifted'),
      );
      return;
    }

    // Store snapshots in DB — change-only writes since the data-governance
    // pass (a row is only written when used/total/unit/reset_at moved). The
    // return value isn't used here: the activity buffer below tracks the raw
    // used values on EVERY poll, so idle detection still works when a window
    // holds constant (change-only writes must not starve it).
    try {
      for (const window of quota.windows) {
        this.config.db.insertSnapshot(
          {
            timestamp: quota.fetchedAt,
            provider: quota.provider,
            account: quota.account,
            windowName: window.name,
            windowKind: window.kind,
            used: window.used,
            total: window.total,
            unit: window.unit,
            resetAt: window.resetAt,
          },
          providerId,
        );
      }
      // A window missing from a successful poll may be transient (adapter
      // fallback, upstream hiccup) — pruning on a short hysteresis erased a
      // week of history when Antigravity fell back to its Google variant for
      // two polls. Give it a full day before treating the rename/removal as
      // real; the ghost row shows a stale value for that day, which is the
      // honest trade against destroying data. Best-effort, never fatal.
      try {
        const keep = new Set(quota.windows.map((w) => w.name));
        const known = new Set(
          this.config.db
            .getLatestSnapshots()
            .filter((s) => s.providerId === providerId)
            .map((s) => s.windowName),
        );
        const now = Date.now();
        const tracking = this.missingWindows.get(providerId) ?? new Map<string, number>();
        for (const name of known) {
          if (keep.has(name)) tracking.delete(name);
          else if (!tracking.has(name)) tracking.set(name, now);
        }
        for (const [name, since] of tracking) {
          if (keep.has(name)) {
            tracking.delete(name);
          } else if (now - since >= MISSING_WINDOW_TTL_MS) {
            this.config.db.pruneWindows(providerId, [name]);
            tracking.delete(name);
          }
        }
        this.missingWindows.set(providerId, tracking);
      } catch {
        // non-fatal
      }
    } catch (err) {
      // Provider deleted from the DB while this poll was in flight (FK
      // constraint on insert) — unschedule quietly; anything else is real.
      if (!this.config.db.getProvider(providerId)) {
        const state = this.states.get(providerId);
        if (state?.timer) clearInterval(state.timer);
        this.states.delete(providerId);
        return;
      }
      this.config.onPollError?.(providerId, err);
      return;
    }

    // Notify callback
    this.config.onQuotaFetched?.(providerId, quota);

    // Update adaptive interval
    this.updateInterval(providerId, quota);
  }

  private updateInterval(providerId: string, quota: ProviderQuota): void {
    const state = this.states.get(providerId);
    if (!state) return;

    state.pollCount++;

    // Compute a single "used" signal from all windows (sum of used values)
    const totalUsed = quota.windows.reduce((sum, w) => sum + w.used, 0);

    // Track last 3 used values
    state.lastUsedValues.push(totalUsed);
    if (state.lastUsedValues.length > 3) {
      state.lastUsedValues.shift();
    }

    // Determine new interval based on adaptive logic
    const newInterval = this.clampInterval(
      providerId,
      this.computeInterval(state),
    );

    // Only reschedule if interval changed
    if (newInterval !== state.currentInterval) {
      state.currentInterval = newInterval;
      if (state.timer !== null) {
        clearInterval(state.timer);
      }
      state.timer = setInterval(() => {
        void this.pollProvider(providerId);
      }, newInterval);
    }
  }

  private computeInterval(state: ProviderState): number {
    const values = state.lastUsedValues;

    // Need at least 2 data points to detect change
    if (values.length < 2) {
      return this.config.baseIntervalMs;
    }

    // Priority 1: Active — usage changed since last poll
    const lastVal = values[values.length - 1]!;
    const prevVal = values[values.length - 2]!;
    if (lastVal !== prevVal) {
      return this.config.activeIntervalMs;
    }

    // Priority 2: Idle — no change for 3 consecutive polls
    if (
      values.length >= 3 &&
      values[values.length - 1] === values[values.length - 2] &&
      values[values.length - 2] === values[values.length - 3]
    ) {
      return this.config.idleIntervalMs;
    }

    // Default
    return this.config.baseIntervalMs;
  }
}
