import type { ProviderQuota } from './types.js';
import type { ProviderRegistry } from './providers/index.js';
import type { ProviderAdapter } from './providers/types.js';
import type { QuotaDB } from './db.js';
import { fetchWithRefresh } from './auth/token-manager.js';
import { isNetworkFailure } from './providers/base.js';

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
/**
 * How long a window must be absent from successful polls before its rows go.
 * It leaves the screen on the first poll without it; this only decides how
 * long its history survives a comeback.
 */
const MISSING_WINDOW_TTL_MS = 24 * 3_600_000;
/**
 * How soon a poll that died on the network path is tried again. fetchJson's
 * own retries span ~1s; a proxy node switch is often longer than that, and
 * the next regular tick is up to a minute away (five for Claude) — for that
 * whole time the dashboard showed a channel as failed over a blip that
 * lasted seconds.
 */
const RECOVERY_POLL_DELAY_MS = 10_000;

// ── Per-provider tracking state ────────────────────────────────────────

interface ProviderState {
  timer: ReturnType<typeof setInterval> | null;
  lastActivityValues: string[]; // ring buffer of last 3 per-window activity fingerprints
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
  /** Pending one-shot retry per provider, set by a network-path poll failure. */
  private readonly recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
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
        this.reconcileProviders({ pollAdded: true });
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
    for (const state of this.states.values()) {
      if (state.timer !== null) {
        clearInterval(state.timer);
        state.timer = null;
      }
    }
    this.states.clear();
    // Every pending retry, not only those of scheduled channels: one left by a
    // poll that outlived its channel's removal would fire into the next start().
    for (const timer of this.recoveryTimers.values()) clearTimeout(timer);
    this.recoveryTimers.clear();
  }

  /** Re-sync scheduled polls with the DB: schedule new/enabled, drop removed/disabled. */
  reconcileProviders(opts: { pollAdded?: boolean } = {}): void {
    if (!this.running) return;
    const wanted = new Set(
      this.config.db.listProviders().filter((p) => p.enabled).map((p) => p.id),
    );
    for (const [id, state] of this.states) {
      if (!wanted.has(id)) {
        if (state.timer !== null) clearInterval(state.timer);
        this.clearRecoveryPoll(id);
        this.states.delete(id);
      }
    }
    const added: string[] = [];
    for (const id of wanted) {
      if (!this.states.has(id)) {
        this.scheduleProvider(id);
        added.push(id);
      }
    }
    // Providers newly added or re-enabled out-of-band (CLI, direct DB edit)
    // should fetch a fresh reading right away instead of showing a pre-pause
    // stale snapshot for another full interval (up to 5m for floored adapters).
    if (opts.pollAdded) {
      for (const id of added) {
        void this.pollProvider(id, { forced: true }).then((polled) => {
          if (polled) this.restartInterval(id);
        });
      }
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * Force immediate poll for a specific provider, or all if omitted. A forced
   * poll that actually runs restarts that provider's regular tick, so the tick
   * never lands closer to it than one interval (and so is never dropped for
   * that — see restartInterval).
   */
  async pollNow(providerId?: string): Promise<void> {
    // Sync schedule first so a provider just added/re-enabled in SQLite gets
    // registered in `states` before this poll runs (allowing restartInterval,
    // adaptive cadence, and network-recovery retries to take effect immediately).
    if (this.running) this.reconcileProviders();
    if (providerId) {
      if (await this.pollProvider(providerId, { forced: true })) this.restartInterval(providerId);
      return;
    }
    const providers = this.config.db.listProviders().filter((p) => p.enabled);
    const ran = await Promise.all(
      providers.map(async (p) => [p.id, await this.pollProvider(p.id, { forced: true })] as const),
    );
    for (const [id, polled] of ran) {
      if (polled) this.restartInterval(id);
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
      lastActivityValues: [],
      pollCount: 0,
      currentInterval: interval,
    };
    this.states.set(providerId, state);

    state.timer = setInterval(() => {
      void this.pollProvider(providerId);
    }, interval);
  }

  /**
   * Start the provider's interval over from now.
   *
   * The regular tick used to be measured against the last poll of ANY kind
   * and dropped when that was less than minPollIntervalMs ago. A forced poll
   * just before a tick — the startup poll 20ms after start(), the dashboard's
   * poll on entry — therefore cost the whole next interval: Claude went ten
   * minutes between readings (live 2026-12-08: 75 such gaps in nine days of
   * log, plus a handful of fifteen-minute ones). Restarting the tick here
   * keeps both promises: no request closer than the interval, and none
   * further than the interval either.
   */
  private restartInterval(providerId: string): void {
    const state = this.states.get(providerId);
    if (!state || !this.running) return;
    if (state.timer !== null) clearInterval(state.timer);
    state.timer = setInterval(() => {
      void this.pollProvider(providerId);
    }, state.currentInterval);
  }

  private async pollProvider(
    providerId: string,
    opts: { recovery?: boolean; forced?: boolean } = {},
  ): Promise<boolean> {
    const providerConfig = this.config.db.getProvider(providerId);
    if (!providerConfig || !providerConfig.enabled) return false;

    const adapter = this.config.registry.get(providerConfig.provider);
    if (!adapter) return false;

    // Never two concurrent polls of one provider — see inFlightPolls.
    if (this.inFlightPolls.has(providerId)) return false;

    // Adapter-declared minimum spacing applies to FORCED polls — the
    // dashboard's poll on entry, the manual button — which would otherwise
    // slam rate-limited upstreams like Claude's 5-minute usage endpoint.
    // Skip quietly. A scheduled tick is not checked: its timer is clamped to
    // at least the floor and restarted after every forced poll, so the check
    // could only ever misfire on timer jitter a millisecond short of the
    // floor — and drop a whole interval (see restartInterval).
    // A recovery poll is the other exception: its predecessor never got an
    // answer, and waiting out a 5-minute floor to learn the network is back
    // is exactly the red-for-minutes this retry exists to remove. It is
    // single-shot, so it adds at most one request per outage.
    const minPollMs = adapter.minPollIntervalMs ?? 0;
    const lastStarted = this.lastPollStartedAt.get(providerId);
    if (
      opts.forced &&
      !opts.recovery &&
      minPollMs > 0 &&
      lastStarted !== undefined &&
      Date.now() - lastStarted < minPollMs
    ) {
      return false;
    }
    // A recovery poll must not restart the floor's clock: forced polls are
    // still spaced from the last REGULAR poll, not from this retry.
    if (!opts.recovery) this.lastPollStartedAt.set(providerId, Date.now());
    this.inFlightPolls.add(providerId);
    try {
      await this.runPoll(providerId, providerConfig, adapter, opts.recovery === true);
    } finally {
      this.inFlightPolls.delete(providerId);
    }
    return true;
  }

  private async runPoll(
    providerId: string,
    providerConfig: NonNullable<ReturnType<QuotaDB['getProvider']>>,
    adapter: ProviderAdapter,
    isRecovery: boolean,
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
      this.scheduleRecoveryPoll(providerId, err, isRecovery);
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
    // Any answer that is not a network failure also cancels a pending retry:
    // the upstream has spoken, so there is nothing left to "recover".
    if (quota.status === 'rate_limited') {
      this.clearRecoveryPoll(providerId);
      if (this.config.onRateLimited) this.config.onRateLimited(providerId, quota);
      else this.config.onPollError?.(providerId, new Error(quota.error ?? 'rate limited'));
      return;
    }
    if (quota.status !== 'ok') {
      // The status rides along so a consumer can tell a dead login from a
      // broken poll: on a dashboard, "sign in again" is the thing to say.
      this.config.onPollError?.(
        providerId,
        Object.assign(new Error(quota.error ?? quota.status), { status: quota.status }),
      );
      if (quota.status === 'error') {
        // Only a plain error can be the network: auth_expired and
        // not_configured are answers about the credentials.
        this.scheduleRecoveryPoll(providerId, quota.error ?? quota.status, isRecovery);
      } else {
        this.clearRecoveryPoll(providerId);
      }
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
      this.clearRecoveryPoll(providerId);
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
            remainingPct: window.remainingPct,
            resetAt: window.resetAt,
          },
          providerId,
        );
      }
      // What this poll carried is what every surface may show from now on.
      // A window the upstream retired — a plan change that removes a limit
      // (Codex Plus → Pro drops the 5-hour window) — leaves the screen with
      // this poll, instead of sitting at its last reading ("100% used") for
      // the day its history is still kept. Best-effort: without it the row
      // set simply stays unfiltered.
      try {
        this.config.db.setLiveWindows(providerId, quota.windows.map((w) => w.name));
      } catch {
        // non-fatal
      }
      // A window missing from a successful poll may be transient (adapter
      // fallback, upstream hiccup) — pruning on a short hysteresis erased a
      // week of history when Antigravity fell back to its Google variant for
      // two polls. So give it a full day before deleting its rows. It is off
      // screen the whole time (setLiveWindows above); the day only decides
      // whether its history survives a comeback. Best-effort, never fatal.
      try {
        const keep = new Set(quota.windows.map((w) => w.name));
        const known = new Set(
          this.config.db
            .getLatestSnapshots(undefined, { includeMissing: true })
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
        this.clearRecoveryPoll(providerId);
        return;
      }
      this.config.onPollError?.(providerId, err);
      return;
    }

    // A success answers the question a pending retry was going to ask.
    this.clearRecoveryPoll(providerId);

    // Notify callback
    this.config.onQuotaFetched?.(providerId, quota);

    // Update adaptive interval
    this.updateInterval(providerId, quota);
  }

  /**
   * A poll that died on the network path gets ONE early retry (see
   * RECOVERY_POLL_DELAY_MS). The retry never schedules another: if it fails
   * too the network is really down, and the regular cadence takes over rather
   * than doubling the request rate for the length of an outage.
   */
  private scheduleRecoveryPoll(providerId: string, err: unknown, isRecovery: boolean): void {
    // Only a scheduled (enabled) channel gets a retry: a poll that was in
    // flight while its channel was removed or disabled must not leave one behind.
    if (isRecovery || !this.running || !this.states.has(providerId)) return;
    if (this.recoveryTimers.has(providerId)) return;
    if (!isNetworkFailure(err)) return;
    this.recoveryTimers.set(
      providerId,
      setTimeout(() => {
        this.recoveryTimers.delete(providerId);
        if (this.running) void this.pollProvider(providerId, { recovery: true });
      }, RECOVERY_POLL_DELAY_MS),
    );
  }

  private clearRecoveryPoll(providerId: string): void {
    const timer = this.recoveryTimers.get(providerId);
    if (timer !== undefined) clearTimeout(timer);
    this.recoveryTimers.delete(providerId);
  }

  private updateInterval(providerId: string, quota: ProviderQuota): void {
    const state = this.states.get(providerId);
    if (!state) return;

    state.pollCount++;

    // Per-window fingerprint, not a sum: a gift pool's `used` can rise by
    // exactly what the account balance falls by (LibTV), and an over-limit
    // balance can stay at zero while `used` keeps climbing (OpenRouter).
    // Either way the provider is still active. resetAt is deliberately out:
    // sliding windows move it on every poll and would never look idle.
    const activitySignal = quota.windows
      .map((w) => `${w.name}\u0000${w.used}\u0000${w.total}\u0000${w.remaining}`)
      .sort()
      .join('\u0001');

    state.lastActivityValues.push(activitySignal);
    if (state.lastActivityValues.length > 3) {
      state.lastActivityValues.shift();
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
    const values = state.lastActivityValues;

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
