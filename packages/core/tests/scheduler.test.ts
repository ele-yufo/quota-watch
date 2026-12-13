import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QuotaScheduler } from '../src/scheduler.js';
import type { ProviderAdapter } from '../src/providers/types.js';
import type { ProviderRegistry } from '../src/providers/index.js';
import type { QuotaDB } from '../src/db.js';
import type { ProviderConfig, ProviderQuota } from '../src/types.js';

// ── Helpers ────────────────────────────────────────────────────────────

function makeProviderConfig(overrides?: Partial<ProviderConfig>): ProviderConfig {
  return {
    id: 'test-provider',
    provider: 'test',
    displayName: 'Test Provider',
    credentials: { apiKey: 'test' },
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeQuota(used: number, total = 100): ProviderQuota {
  return {
    provider: 'test',
    account: 'test',
    plan: 'free',
    status: 'ok',
    windows: [
      {
        name: 'daily',
        kind: 'day',
        used,
        total,
        unit: 'tokens',
        remaining: total - used,
        remainingPct: total > 0 ? ((total - used) / total) * 100 : 0,
        resetAt: null,
        unlimited: false,
      },
    ],
    fetchedAt: new Date().toISOString(),
  };
}

function makeBalanceQuota(remaining: number): ProviderQuota {
  return {
    provider: 'test',
    account: 'test',
    plan: 'free',
    status: 'ok',
    windows: [
      {
        name: 'balance (CU)',
        kind: 'balance',
        used: 0,
        total: remaining,
        unit: 'cu',
        remaining,
        remainingPct: remaining > 0 ? 100 : 0,
        resetAt: null,
        unlimited: false,
      },
    ],
    fetchedAt: new Date().toISOString(),
  };
}

function makeMockAdapter(quotaValues: ProviderQuota[]): ProviderAdapter {
  let callIndex = 0;
  return {
    id: 'test',
    displayName: 'Test',
    async fetchQuota(_config: ProviderConfig): Promise<ProviderQuota> {
      const quota = quotaValues[callIndex] ?? quotaValues[quotaValues.length - 1]!;
      callIndex++;
      return quota;
    },
  };
}

function makeMockRegistry(adapter: ProviderAdapter): ProviderRegistry {
  return {
    register() {},
    get(_id: string) { return adapter; },
    list() { return [adapter.id]; },
    has(_id: string) { return true; },
  } as unknown as ProviderRegistry;
}

function makeMockDb(
  providers: ProviderConfig[] = [],
): QuotaDB & { snapshots: Array<{ snap: unknown; providerId: string }> } {
  const db = {
    snapshots: [] as Array<{ snap: unknown; providerId: string }>,
    listProviders() { return providers; },
    getProvider(id: string) { return providers.find((p) => p.id === id) ?? null; },
    insertSnapshot(snap: unknown, providerId: string) {
      db.snapshots.push({ snap, providerId });
      return true; // change-only writes: mock always "changed"
    },
    pruneStaleWindows(_providerId: string, _keepNames: string[]) {},
  } as unknown as QuotaDB & { snapshots: Array<{ snap: unknown; providerId: string }> };
  return db;
}

// ── Tests ──────────────────────────────────────────────────────────────

describe('QuotaScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ── Basic lifecycle ───────────────────────────────────────────────

  it('starts and stops cleanly', () => {
    const adapter = makeMockAdapter([makeQuota(50)]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);

    const scheduler = new QuotaScheduler({ registry, db });
    expect(scheduler.isRunning()).toBe(false);

    scheduler.start();
    expect(scheduler.isRunning()).toBe(true);

    scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
  });

  it('is idempotent — calling start() twice does nothing', () => {
    const adapter = makeMockAdapter([makeQuota(50)]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);

    const scheduler = new QuotaScheduler({ registry, db });
    scheduler.start();
    scheduler.start(); // should be a no-op
    expect(scheduler.isRunning()).toBe(true);
    scheduler.stop();
  });

  it('stop() when not running is safe', () => {
    const adapter = makeMockAdapter([makeQuota(50)]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb();

    const scheduler = new QuotaScheduler({ registry, db });
    scheduler.stop(); // no-op
    expect(scheduler.isRunning()).toBe(false);
  });

  // ── pollNow ───────────────────────────────────────────────────────

  it('pollNow() triggers immediate fetch', async () => {
    const quota = makeQuota(50);
    const adapter = makeMockAdapter([quota]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);
    const onQuotaFetched = vi.fn();

    const scheduler = new QuotaScheduler({ registry, db, onQuotaFetched });
    await scheduler.pollNow('test-provider');

    expect(onQuotaFetched).toHaveBeenCalledWith('test-provider', expect.objectContaining({ provider: 'test' }));
    expect(db.snapshots).toHaveLength(1);
  });

  it('pollNow() without argument polls all enabled providers', async () => {
    const adapter = makeMockAdapter([makeQuota(50)]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([
      makeProviderConfig({ id: 'p1' }),
      makeProviderConfig({ id: 'p2', displayName: 'P2' }),
    ]);
    const onQuotaFetched = vi.fn();

    const scheduler = new QuotaScheduler({ registry, db, onQuotaFetched });
    await scheduler.pollNow();

    expect(onQuotaFetched).toHaveBeenCalledTimes(2);
  });

  // ── Periodic polling ──────────────────────────────────────────────

  it('polls providers on interval', async () => {
    const quota = makeQuota(50);
    const adapter = makeMockAdapter([quota, quota, quota]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);
    const onQuotaFetched = vi.fn();

    const scheduler = new QuotaScheduler({
      registry,
      db,
      onQuotaFetched,
      baseIntervalMs: 1000,
    });
    scheduler.start();

    // After first interval
    await vi.advanceTimersByTimeAsync(1000);
    expect(onQuotaFetched).toHaveBeenCalledTimes(1);

    // After second interval
    await vi.advanceTimersByTimeAsync(1000);
    expect(onQuotaFetched).toHaveBeenCalledTimes(2);

    scheduler.stop();
  });

  // ── Adaptive interval: active ────────────────────────────────────

  it('switches to activeIntervalMs when usage changes', async () => {
    const quota1 = makeQuota(50);
    const quota2 = makeQuota(60); // changed usage
    const quota3 = makeQuota(70); // changed again

    const adapter = makeMockAdapter([quota1, quota2, quota3]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);

    const scheduler = new QuotaScheduler({
      registry,
      db,
      baseIntervalMs: 1000,
      activeIntervalMs: 500,
      idleIntervalMs: 3000,
    });
    scheduler.start();

    // First poll (at baseInterval)
    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(1000); // only 1 data point, stays at base

    // Second poll — usage changed → activeInterval
    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(500);

    // Third poll fires at activeInterval (500ms)
    await vi.advanceTimersByTimeAsync(500);
    // usage changed again → stays active
    expect(scheduler.getIntervalMs('test-provider')).toBe(500);

    scheduler.stop();
  });

  it('keeps a balance-only provider active while its balance drains', async () => {
    // Colab/PAYG balance windows always report used=0; the remaining balance
    // is the activity signal. Without it, a running GPU would look idle.
    const adapter = makeMockAdapter([
      makeBalanceQuota(1000),
      makeBalanceQuota(990),
      makeBalanceQuota(980),
    ]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);

    const scheduler = new QuotaScheduler({
      registry,
      db,
      baseIntervalMs: 1000,
      activeIntervalMs: 500,
      idleIntervalMs: 3000,
    });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(1000); // one data point

    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(500); // balance dropped

    await vi.advanceTimersByTimeAsync(500);
    expect(scheduler.getIntervalMs('test-provider')).toBe(500); // still draining

    scheduler.stop();
  });

  it('does not let a falling balance cancel out a rising used pool', async () => {
    // LibTV: the gift pool's used rises by exactly what the account balance
    // falls by, so a summed signal would look flat while credits are spent.
    const libtvLike = (spent: number): ProviderQuota => ({
      provider: 'test',
      account: 'test',
      plan: 'free',
      status: 'ok',
      windows: [
        {
          name: 'gift credits',
          kind: 'unknown',
          used: spent,
          total: 1000,
          unit: 'credits',
          remaining: 1000 - spent,
          remainingPct: ((1000 - spent) / 1000) * 100,
          resetAt: null,
          unlimited: false,
        },
        {
          name: 'balance (credits)',
          kind: 'balance',
          used: 0,
          total: 1000 - spent,
          unit: 'credits',
          remaining: 1000 - spent,
          remainingPct: 100,
          resetAt: null,
          unlimited: false,
        },
      ],
      fetchedAt: new Date().toISOString(),
    });

    const adapter = makeMockAdapter([libtvLike(100), libtvLike(110), libtvLike(120)]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);

    const scheduler = new QuotaScheduler({
      registry,
      db,
      baseIntervalMs: 1000,
      activeIntervalMs: 500,
      idleIntervalMs: 3000,
    });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(1000);

    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(500);

    await vi.advanceTimersByTimeAsync(500);
    expect(scheduler.getIntervalMs('test-provider')).toBe(500);

    scheduler.stop();
  });

  it('treats a zero balance with rising used as active', async () => {
    // OpenRouter over-limit: the balance stays at zero, but cumulative used
    // keeps climbing — the account is still spending.
    const overLimit = (used: number): ProviderQuota => ({
      provider: 'test',
      account: 'test',
      plan: 'free',
      status: 'ok',
      windows: [
        {
          name: 'credits',
          kind: 'balance',
          used,
          total: 0,
          unit: 'usd',
          remaining: 0,
          remainingPct: 0,
          resetAt: null,
          unlimited: false,
        },
      ],
      fetchedAt: new Date().toISOString(),
    });

    const adapter = makeMockAdapter([overLimit(12), overLimit(13), overLimit(14)]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);

    const scheduler = new QuotaScheduler({
      registry,
      db,
      baseIntervalMs: 1000,
      activeIntervalMs: 500,
      idleIntervalMs: 3000,
    });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(1000);

    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(500);

    await vi.advanceTimersByTimeAsync(500);
    expect(scheduler.getIntervalMs('test-provider')).toBe(500);

    scheduler.stop();
  });

  // ── Adaptive interval: idle ──────────────────────────────────────

  it('switches to idleIntervalMs after 3 unchanged polls', async () => {
    const quota = makeQuota(50);
    // Provide enough quota objects: 4 polls total (first 3 at base, then check idle)
    const adapter = makeMockAdapter([quota, quota, quota, quota]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);

    const scheduler = new QuotaScheduler({
      registry,
      db,
      baseIntervalMs: 1000,
      activeIntervalMs: 500,
      idleIntervalMs: 3000,
    });
    scheduler.start();

    // Poll 1 (base)
    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(1000);

    // Poll 2 — same usage, not enough for idle yet → base
    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(1000);

    // Poll 3 — same usage, 3 consecutive same values → idle
    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(3000);

    scheduler.stop();
  });

  // ── onQuotaFetched callback ──────────────────────────────────────

  it('calls onQuotaFetched for each successful poll', async () => {
    const quota = makeQuota(50);
    const adapter = makeMockAdapter([quota, quota]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);
    const onQuotaFetched = vi.fn();

    const scheduler = new QuotaScheduler({
      registry,
      db,
      onQuotaFetched,
      baseIntervalMs: 1000,
    });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(1000);
    expect(onQuotaFetched).toHaveBeenCalledTimes(1);
    expect(onQuotaFetched).toHaveBeenCalledWith(
      'test-provider',
      expect.objectContaining({ provider: 'test', status: 'ok' }),
    );

    scheduler.stop();
  });

  it('does not call onQuotaFetched when adapter throws', async () => {
    const adapter: ProviderAdapter = {
      id: 'test',
      displayName: 'Test',
      async fetchQuota() { throw new Error('network down'); },
    };
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);
    const onQuotaFetched = vi.fn();

    const scheduler = new QuotaScheduler({
      registry,
      db,
      onQuotaFetched,
      baseIntervalMs: 1000,
    });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(1000);
    expect(onQuotaFetched).not.toHaveBeenCalled();
    expect(db.snapshots).toHaveLength(0);

    scheduler.stop();
  });

  // ── Disabled providers are skipped ───────────────────────────────

  it('does not schedule disabled providers', () => {
    const adapter = makeMockAdapter([makeQuota(50)]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig({ enabled: false })]);
    const onQuotaFetched = vi.fn();

    const scheduler = new QuotaScheduler({
      registry,
      db,
      onQuotaFetched,
      baseIntervalMs: 1000,
    });
    scheduler.start();

    // advance past base interval — no poll should happen
    void vi.advanceTimersByTimeAsync(1000);
    expect(onQuotaFetched).not.toHaveBeenCalled();

    scheduler.stop();
  });

  // ── pollNow skips unknown/disabled providers ─────────────────────

  it('pollNow for unknown provider does nothing', async () => {
    const adapter = makeMockAdapter([makeQuota(50)]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([]); // no providers registered
    const onQuotaFetched = vi.fn();

    const scheduler = new QuotaScheduler({ registry, db, onQuotaFetched });
    await scheduler.pollNow('nonexistent');

    expect(onQuotaFetched).not.toHaveBeenCalled();
  });

  // ── getIntervalMs returns base when not started ──────────────────

  it('getIntervalMs returns baseIntervalMs before start', () => {
    const adapter = makeMockAdapter([makeQuota(50)]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb();

    const scheduler = new QuotaScheduler({ registry, db, baseIntervalMs: 1234 });
    expect(scheduler.getIntervalMs('any-id')).toBe(1234);
  });

  // ── Interval transition from active → idle ───────────────────────

  it('transitions from active to idle when usage stabilizes', async () => {
    const quota1 = makeQuota(50);
    const quota2 = makeQuota(60); // change → active
    const quota3 = makeQuota(60); // same → need one more
    const quota4 = makeQuota(60); // same → 3 consecutive same → idle

    const adapter = makeMockAdapter([quota1, quota2, quota3, quota4]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);

    const scheduler = new QuotaScheduler({
      registry,
      db,
      baseIntervalMs: 1000,
      activeIntervalMs: 500,
      idleIntervalMs: 3000,
    });
    scheduler.start();

    // Poll 1 (base) — 50
    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(1000);

    // Poll 2 — 60 (changed from 50) → active
    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(500);

    // Poll 3 — 60 (same) → only 2 consecutive same → back to base
    await vi.advanceTimersByTimeAsync(500);
    expect(scheduler.getIntervalMs('test-provider')).toBe(1000);

    // Poll 4 — 60 (same) → 3 consecutive same → idle
    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.getIntervalMs('test-provider')).toBe(3000);

    scheduler.stop();
  });

  // ── Stores snapshots in DB ───────────────────────────────────────

  it('forced polls respect the adapter minPollIntervalMs floor', async () => {
    const quota = makeQuota(50);
    const fetchSpy = vi.fn(async () => quota);
    const adapter: ProviderAdapter = {
      id: 'test',
      displayName: 'Test',
      minPollIntervalMs: 300_000, // claude-style rate-limited upstream
      fetchQuota: fetchSpy as unknown as ProviderAdapter['fetchQuota'],
    };
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);
    const scheduler = new QuotaScheduler({ registry, db });

    // Scheduled tick starts the clock, then back-to-back forced polls inside
    // the window are dropped — the dashboard's 60s auto-refresh must not
    // hammer a 5-minute-floor upstream.
    await scheduler.pollNow();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await scheduler.pollNow();
    await scheduler.pollNow();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Once the floor elapses, polling resumes.
    vi.advanceTimersByTime(300_001);
    await scheduler.pollNow();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it('treats an ok envelope with zero windows as a poll error, never as health', async () => {
    // The grok 2026-10 incident: upstream shape drift emptied the windows but
    // the poll still read "ok" — change-only writes kept the dashboard frozen
    // on the previous reading for a whole window cycle. Zero windows from a
    // healthy provider is impossible, so this is always a failure.
    const emptyOk: ProviderQuota = { ...makeQuota(50), windows: [] };
    const onQuotaFetched = vi.fn();
    const onPollError = vi.fn();
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(makeMockAdapter([emptyOk])),
      db: makeMockDb([makeProviderConfig()]),
      onQuotaFetched,
      onPollError,
    });

    await scheduler.pollNow('test-provider');

    expect(onPollError).toHaveBeenCalledTimes(1);
    expect(onPollError.mock.calls[0]![1] as Error).toMatchObject({
      message: expect.stringContaining('no windows'),
    });
    expect(onQuotaFetched).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it('a rate_limited envelope is a wait, not a failure: its own hook, no snapshot, no error', async () => {
    // Claude's usage endpoint throttles for up to an hour at a time. Recorded
    // as "error" that read as a dead channel on the dashboard and to the MCP
    // dispatcher, though the last reading stood the whole time.
    const waiting: ProviderQuota = {
      ...makeQuota(50),
      status: 'rate_limited',
      windows: [],
      error: 'Anthropic is rate-limiting usage reads (HTTP 429)',
      retryAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const onQuotaFetched = vi.fn();
    const onPollError = vi.fn();
    const onRateLimited = vi.fn();
    const db = makeMockDb([makeProviderConfig()]);
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(makeMockAdapter([waiting])),
      db,
      onQuotaFetched,
      onPollError,
      onRateLimited,
    });

    await scheduler.pollNow('test-provider');

    expect(onRateLimited).toHaveBeenCalledTimes(1);
    expect(onRateLimited.mock.calls[0]![1]).toMatchObject({
      status: 'rate_limited',
      error: expect.stringContaining('rate-limiting'),
      retryAt: waiting.retryAt,
    });
    // nothing is written and nothing is called a failure
    expect(onPollError).not.toHaveBeenCalled();
    expect(onQuotaFetched).not.toHaveBeenCalled();
    expect(db.snapshots).toHaveLength(0);
    scheduler.stop();
  });

  it('without onRateLimited the wait still surfaces, through onPollError', async () => {
    const waiting: ProviderQuota = { ...makeQuota(50), status: 'rate_limited', windows: [], error: 'cooling down' };
    const onPollError = vi.fn();
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(makeMockAdapter([waiting])),
      db: makeMockDb([makeProviderConfig()]),
      onPollError,
    });

    await scheduler.pollNow('test-provider');

    expect(onPollError).toHaveBeenCalledTimes(1);
    expect((onPollError.mock.calls[0]![1] as Error).message).toContain('cooling down');
    scheduler.stop();
  });

  it('dedupes concurrent polls of one provider even without a minPollIntervalMs floor', async () => {
    // A scheduled tick and a forced pollNow can land in the same instant.
    // Providers that declare no floor (codex, kimi…) used to run BOTH calls
    // concurrently — every window logged twice, 6ms apart.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchSpy = vi.fn(async () => {
      await gate; // hold the first poll in flight
      return makeQuota(50);
    });
    const adapter: ProviderAdapter = {
      id: 'test',
      displayName: 'Test',
      fetchQuota: fetchSpy as unknown as ProviderAdapter['fetchQuota'],
    };
    const onQuotaFetched = vi.fn();
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);
    const scheduler = new QuotaScheduler({ registry, db, onQuotaFetched });

    const first = scheduler.pollNow('test-provider');
    const second = scheduler.pollNow('test-provider');
    release();
    await Promise.all([first, second]);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(onQuotaFetched).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('stores snapshots in DB for each window', async () => {
    const quota: ProviderQuota = {
      provider: 'test',
      account: 'main',
      plan: 'pro',
      status: 'ok',
      windows: [
        { name: 'daily', kind: 'day', used: 50, total: 100, unit: 'tokens', remaining: 50, remainingPct: 50, resetAt: null, unlimited: false },
        { name: 'monthly', kind: 'month', used: 1000, total: 5000, unit: 'tokens', remaining: 4000, remainingPct: 80, resetAt: null, unlimited: false },
      ],
      fetchedAt: '2026-06-30T12:00:00.000Z',
    };
    const adapter = makeMockAdapter([quota]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);

    const scheduler = new QuotaScheduler({ registry, db });
    await scheduler.pollNow('test-provider');

    expect(db.snapshots).toHaveLength(2);
    expect((db.snapshots[0]!.snap as { windowName: string }).windowName).toBe('daily');
    expect((db.snapshots[1]!.snap as { windowName: string }).windowName).toBe('monthly');
  });

  // ── stop() clears timers so no more polls fire ───────────────────

  it('stop() prevents further polls', async () => {
    const quota = makeQuota(50);
    const adapter = makeMockAdapter([quota, quota, quota, quota]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([makeProviderConfig()]);
    const onQuotaFetched = vi.fn();

    const scheduler = new QuotaScheduler({
      registry,
      db,
      onQuotaFetched,
      baseIntervalMs: 1000,
    });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(1000);
    expect(onQuotaFetched).toHaveBeenCalledTimes(1);

    scheduler.stop();

    // Advance a lot — no more polls
    await vi.advanceTimersByTimeAsync(10000);
    expect(onQuotaFetched).toHaveBeenCalledTimes(1);
  });

  // ── Multiple providers are scheduled independently ───────────────

  it('schedules multiple providers independently', async () => {
    const adapter = makeMockAdapter([makeQuota(50)]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb([
      makeProviderConfig({ id: 'p1' }),
      makeProviderConfig({ id: 'p2', displayName: 'P2' }),
    ]);
    const onQuotaFetched = vi.fn();

    const scheduler = new QuotaScheduler({
      registry,
      db,
      onQuotaFetched,
      baseIntervalMs: 1000,
    });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(1000);
    expect(onQuotaFetched).toHaveBeenCalledTimes(2);

    scheduler.stop();
  });

  // ── Provider add/remove reconciliation ───────────────────────────

  it('picks up providers added after start without a restart', async () => {
    const providers = [makeProviderConfig({ id: 'p1' })];
    const adapter = makeMockAdapter([makeQuota(50)]);
    const fetchSpy = vi.spyOn(adapter, 'fetchQuota');
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb(providers);

    const scheduler = new QuotaScheduler({ registry, db, baseIntervalMs: 1000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchSpy.mock.calls.every((c) => (c[0] as ProviderConfig).id === 'p1')).toBe(true);

    // web UI adds a provider while the daemon runs
    providers.push(makeProviderConfig({ id: 'p2' }));
    await vi.advanceTimersByTimeAsync(30_000); // reconcile tick
    await vi.advanceTimersByTimeAsync(1000);   // first scheduled poll of p2
    expect(fetchSpy.mock.calls.some((c) => (c[0] as ProviderConfig).id === 'p2')).toBe(true);

    scheduler.stop();
  });

  it('polls a newly re-enabled provider immediately on reconcile instead of waiting another interval', async () => {
    const p1 = makeProviderConfig({ id: 'p1', enabled: true });
    const p2 = makeProviderConfig({ id: 'p2', enabled: false });
    const providers = [p1, p2];
    const adapter = makeMockAdapter([makeQuota(50)]);
    const fetchSpy = vi.spyOn(adapter, 'fetchQuota');
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb(providers);

    const scheduler = new QuotaScheduler({ registry, db, baseIntervalMs: 15_000 });
    scheduler.start();

    // Re-enable p2 out-of-band (e.g. CLI) — reconcile should fetch p2 on the
    // reconcile tick itself instead of waiting an extra 15s (or 5m floor).
    p2.enabled = true;
    await vi.advanceTimersByTimeAsync(30_000);
    const p2CallsAtReconcile = fetchSpy.mock.calls.filter(
      (c) => (c[0] as ProviderConfig).id === 'p2',
    ).length;
    expect(p2CallsAtReconcile).toBe(1);

    scheduler.stop();
  });

  it('pollNow(id) reconciles and schedules a newly re-enabled provider before the 30s tick', async () => {
    const p1 = makeProviderConfig({ id: 'p1', enabled: true });
    const p2 = makeProviderConfig({ id: 'p2', enabled: false });
    const providers = [p1, p2];
    const adapter = makeMockAdapter([makeQuota(50)]);
    const fetchSpy = vi.spyOn(adapter, 'fetchQuota');
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb(providers);

    const scheduler = new QuotaScheduler({ registry, db, baseIntervalMs: 5_000 });
    scheduler.start();

    // Web UI flips enabled=true and immediately hits POST /poll?provider=p2
    p2.enabled = true;
    await scheduler.pollNow('p2');
    expect(
      fetchSpy.mock.calls.filter((c) => (c[0] as ProviderConfig).id === 'p2').length,
    ).toBe(1);

    // Ongoing interval for p2 is already live (no 30s wait for reconcile)
    await vi.advanceTimersByTimeAsync(5_000);
    expect(
      fetchSpy.mock.calls.filter((c) => (c[0] as ProviderConfig).id === 'p2').length,
    ).toBe(2);

    scheduler.stop();
  });

  it('stops polling a provider removed from the DB', async () => {
    const providers = [makeProviderConfig({ id: 'p1' })];
    const adapter = makeMockAdapter([makeQuota(50)]);
    const fetchSpy = vi.spyOn(adapter, 'fetchQuota');
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb(providers);

    const scheduler = new QuotaScheduler({ registry, db, baseIntervalMs: 1000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(1000);
    const before = fetchSpy.mock.calls.length;
    expect(before).toBeGreaterThan(0);

    // user removes the provider via web/CLI
    providers.length = 0;
    await vi.advanceTimersByTimeAsync(30_000); // reconcile drops the timer
    await vi.advanceTimersByTimeAsync(10_000); // any residual timer would fire here
    expect(fetchSpy.mock.calls.length).toBe(before);

    scheduler.stop();
  });

  it('a provider deleted mid-poll unschedules itself instead of crashing the loop', async () => {
    const providers = [makeProviderConfig({ id: 'p1' })];
    const adapter = makeMockAdapter([makeQuota(50)]);
    const registry = makeMockRegistry(adapter);
    const db = makeMockDb(providers);
    const onPollError = vi.fn();
    // simulate FK violation: snapshot insert throws, and the provider is gone
    (db as unknown as { insertSnapshot: () => never }).insertSnapshot = () => {
      providers.length = 0;
      throw new Error('FOREIGN KEY constraint failed');
    };

    const scheduler = new QuotaScheduler({ registry, db, onPollError, baseIntervalMs: 1000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(1000); // poll → insert throws mid-poll
    await vi.advanceTimersByTimeAsync(10_000);
    // not surfaced as a poll error (it isn't one), and no further crash loops
    expect(onPollError).not.toHaveBeenCalled();

    scheduler.stop();
  });

  // ── A network blip gets ONE early retry ───────────────────────────
  //
  // Observed live (2026-11-27): a proxy node switch reset every proxied
  // channel's poll at once. Each blip lasted seconds, but the regular tick is
  // a minute away (five for Claude), so the dashboard showed 采集失败 for far
  // longer than the network was actually down.

  const errorEnvelope = (error: string): ProviderQuota => ({
    provider: 'test',
    account: 'test-provider',
    plan: 'unknown',
    status: 'error',
    windows: [],
    fetchedAt: new Date().toISOString(),
    error,
  });
  const NET_ERROR = 'fetch failed (ECONNRESET)';

  /** An adapter that answers with `results` in order, then repeats the last one. */
  function scriptedAdapter(results: ProviderQuota[], extra: { minPollIntervalMs?: number } = {}) {
    const queue = [...results];
    const fetchSpy = vi.fn(async (): Promise<ProviderQuota> => {
      const next = queue.length > 1 ? queue.shift() : queue[0];
      return next!;
    });
    const adapter: ProviderAdapter = {
      id: 'test',
      displayName: 'Test',
      ...extra,
      fetchQuota: fetchSpy as unknown as ProviderAdapter['fetchQuota'],
    };
    return { adapter, fetchSpy };
  }

  it('retries a network-path failure once, 10s later, without waiting for the regular tick', async () => {
    const { adapter, fetchSpy } = scriptedAdapter([errorEnvelope(NET_ERROR), makeQuota(50)]);
    const onPollError = vi.fn();
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(adapter),
      db: makeMockDb([makeProviderConfig()]),
      onPollError,
      baseIntervalMs: 60_000, // idle cadence: the tick is a minute out
    });
    scheduler.start();

    await scheduler.pollNow(); // regular poll dies on the network
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(onPollError).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(fetchSpy).toHaveBeenCalledTimes(1); // not before the delay
    await vi.advanceTimersByTimeAsync(2);
    expect(fetchSpy).toHaveBeenCalledTimes(2); // the retry
    expect(onPollError).toHaveBeenCalledTimes(1); // and it succeeded

    scheduler.stop();
  });

  it('an adapter-wrapped network error counts too', async () => {
    const { adapter, fetchSpy } = scriptedAdapter([
      errorEnvelope('GET /api/www/member/account failed: fetch failed (UND_ERR_CONNECT_TIMEOUT)'),
      makeQuota(50),
    ]);
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(adapter),
      db: makeMockDb([makeProviderConfig()]),
      baseIntervalMs: 60_000,
    });
    scheduler.start();

    await scheduler.pollNow();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    scheduler.stop();
  });

  it('a thrown network error gets the same retry', async () => {
    const outcomes: Array<ProviderQuota | Error> = [
      new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
      makeQuota(50),
    ];
    const fetchSpy = vi.fn(async (): Promise<ProviderQuota> => {
      const next = outcomes.length > 1 ? outcomes.shift()! : outcomes[0]!;
      if (next instanceof Error) throw next;
      return next;
    });
    const adapter: ProviderAdapter = {
      id: 'test',
      displayName: 'Test',
      fetchQuota: fetchSpy as unknown as ProviderAdapter['fetchQuota'],
    };
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(adapter),
      db: makeMockDb([makeProviderConfig()]),
      baseIntervalMs: 60_000,
    });
    scheduler.start();

    await scheduler.pollNow();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    scheduler.stop();
  });

  it('an upstream answer is not retried early — HTTP errors, auth, throttling', async () => {
    for (const [quota, why] of [
      [errorEnvelope('HTTP 500: Internal Server Error'), 'HTTP status'],
      [errorEnvelope('HTTP 401: '), 'auth'],
      [{ ...errorEnvelope('fetch failed (ECONNRESET)'), status: 'auth_expired' } as ProviderQuota, 'auth envelope carrying network-looking text'],
      [{ ...errorEnvelope('Anthropic is rate-limiting usage reads (HTTP 429)'), status: 'rate_limited' } as ProviderQuota, 'throttle'],
    ] as const) {
      const { adapter, fetchSpy } = scriptedAdapter([quota as ProviderQuota, makeQuota(50)]);
      const scheduler = new QuotaScheduler({
        registry: makeMockRegistry(adapter),
        db: makeMockDb([makeProviderConfig()]),
        onRateLimited: () => {},
        baseIntervalMs: 60_000,
      });
      scheduler.start();

      await scheduler.pollNow();
      await vi.advanceTimersByTimeAsync(10_001);
      expect(fetchSpy, why).toHaveBeenCalledTimes(1);

      scheduler.stop();
      vi.clearAllTimers();
    }
  });

  it('the retry never schedules another: a second failure waits for the regular cadence', async () => {
    const { adapter, fetchSpy } = scriptedAdapter([
      errorEnvelope(NET_ERROR),
      errorEnvelope(NET_ERROR),
      makeQuota(50),
    ]);
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(adapter),
      db: makeMockDb([makeProviderConfig()]),
      baseIntervalMs: 60_000,
    });
    scheduler.start();

    await scheduler.pollNow(); // fails → retry pending
    await vi.advanceTimersByTimeAsync(10_001); // retry fails too
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    // an outage must not double the request rate: nothing until the tick
    await vi.advanceTimersByTimeAsync(49_998);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2); // the 60s tick
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    scheduler.stop();
  });

  it('the retry passes the adapter poll floor, but does not restart its clock', async () => {
    // Claude-style upstream: one request per 5 minutes. The failed request
    // got no answer, so the retry is not a second ask of the upstream — and
    // forced polls stay spaced from the last REGULAR poll, not from the retry.
    const { adapter, fetchSpy } = scriptedAdapter([errorEnvelope(NET_ERROR), makeQuota(50), makeQuota(50)], {
      minPollIntervalMs: 300_000,
    });
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(adapter),
      db: makeMockDb([makeProviderConfig()]),
      baseIntervalMs: 600_000, // keep the scheduled tick out of this test's way
    });
    scheduler.start();

    await scheduler.pollNow(); // regular poll at t=0, dies on the network
    await vi.advanceTimersByTimeAsync(10_001); // retry at t=10s, inside the floor
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    await scheduler.pollNow(); // forced at t=10s: floor says 300s from t=0
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(289_998); // t=299.999s
    await scheduler.pollNow();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2); // t=300.001s — the floor has elapsed
    await scheduler.pollNow();
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    scheduler.stop();
  });

  it('a success before the retry fires cancels it', async () => {
    const { adapter, fetchSpy } = scriptedAdapter([errorEnvelope(NET_ERROR), makeQuota(50)]);
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(adapter),
      db: makeMockDb([makeProviderConfig()]),
      baseIntervalMs: 60_000,
    });
    scheduler.start();

    await scheduler.pollNow(); // network failure → retry pending
    await scheduler.pollNow(); // an immediate forced poll gets through
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(fetchSpy).toHaveBeenCalledTimes(2); // the retry was no longer needed

    scheduler.stop();
  });

  it('stop() cancels a pending retry', async () => {
    const { adapter, fetchSpy } = scriptedAdapter([errorEnvelope(NET_ERROR), makeQuota(50)]);
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(adapter),
      db: makeMockDb([makeProviderConfig()]),
      baseIntervalMs: 60_000,
    });
    scheduler.start();

    await scheduler.pollNow();
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('an answer from the upstream cancels a pending retry', async () => {
    // The retry existed to learn whether the network was back; an auth
    // refusal is that answer. Firing anyway would be one more request — for a
    // floored channel, one that bypasses the floor.
    const deadLogin: ProviderQuota = {
      ...errorEnvelope('Anthropic keeps rejecting this login (HTTP 401)'),
      status: 'auth_expired',
    };
    const { adapter, fetchSpy } = scriptedAdapter([errorEnvelope(NET_ERROR), deadLogin, makeQuota(50)]);
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(adapter),
      db: makeMockDb([makeProviderConfig()]),
      baseIntervalMs: 60_000,
    });
    scheduler.start();

    await scheduler.pollNow(); // network failure → retry pending
    await scheduler.pollNow(); // forced again: the upstream answers
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    scheduler.stop();
  });

  it('the poll status rides along on the error, so a dead login can be told apart', async () => {
    const seen: unknown[] = [];
    const { adapter } = scriptedAdapter([
      { ...errorEnvelope('Anthropic keeps rejecting this login (HTTP 401)'), status: 'auth_expired' },
    ]);
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(adapter),
      db: makeMockDb([makeProviderConfig()]),
      onPollError: (_id, err) => seen.push(err),
    });
    scheduler.start();

    await scheduler.pollNow();
    expect(seen[0]).toMatchObject({ message: 'Anthropic keeps rejecting this login (HTTP 401)', status: 'auth_expired' });

    scheduler.stop();
  });

  // ── The regular tick is never dropped ───────────────────────────────
  //
  // Live 2026-12-08: the tick was measured against the last poll of ANY kind
  // and dropped when that was less than minPollIntervalMs ago. The startup
  // poll lands ~20ms after start(), and timer jitter alone can put a tick a
  // millisecond short of its own interval: 75 ten-minute gaps between Claude
  // readings in nine days of log, plus a few fifteen-minute ones.

  it('the startup poll does not push the first regular tick out by a whole interval', async () => {
    const { adapter, fetchSpy } = scriptedAdapter([makeQuota(50)], { minPollIntervalMs: 60_000 });
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(adapter),
      db: makeMockDb([makeProviderConfig()]),
    });
    scheduler.start();
    vi.advanceTimersByTime(20); // start() and the startup poll are not the same instant
    await scheduler.pollNow();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000); // one interval after the startup poll
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    scheduler.stop();
  });

  it('a tick that lands a few milliseconds short of the floor still polls', async () => {
    const { adapter, fetchSpy } = scriptedAdapter([makeQuota(50)], { minPollIntervalMs: 60_000 });
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(adapter),
      db: makeMockDb([makeProviderConfig()]),
    });
    scheduler.start();
    await scheduler.pollNow();
    await vi.advanceTimersByTimeAsync(60_000); // tick 1 on time
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // the wall clock and the timer drift a few milliseconds apart
    vi.setSystemTime(Date.now() - 5);
    await vi.advanceTimersByTimeAsync(60_000); // tick 2 fires; Date.now() says 59.995s since tick 1
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    scheduler.stop();
  });

  it('a forced poll restarts the tick: nothing closer than the interval, and no gap of two', async () => {
    const { adapter, fetchSpy } = scriptedAdapter([makeQuota(50)], { minPollIntervalMs: 15_000 });
    const scheduler = new QuotaScheduler({
      registry: makeMockRegistry(adapter),
      db: makeMockDb([makeProviderConfig()]),
      baseIntervalMs: 60_000,
    });
    scheduler.start();
    await scheduler.pollNow(); // t=0
    await vi.advanceTimersByTimeAsync(30_000);
    await scheduler.pollNow(); // dashboard entry at t=30s: 30s after the last poll, allowed
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(59_999); // the old tick would have fired at t=60s…
    expect(fetchSpy).toHaveBeenCalledTimes(2); // …and, 30s after the forced poll, been dropped
    await vi.advanceTimersByTimeAsync(2); // t=90.001s: one interval after the forced poll
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    scheduler.stop();
  });
});
