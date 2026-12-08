import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { claudeProvider, _resetCooldowns } from '../../src/providers/claude.js';
import type { ProviderConfig } from '../../src/types.js';

// The adapter reports WHY a keychain read came back empty; control that here.
const keychainMock = vi.hoisted(() => ({ claudeKeychainReadError: vi.fn<() => string | null>(() => null) }));
vi.mock('../../src/auth/credential-source.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  claudeKeychainReadError: keychainMock.claudeKeychainReadError,
}));

// ── Helpers ──────────────────────────────────────────────────────────────

function makeConfig(overrides?: Partial<ProviderConfig>): ProviderConfig {
  return {
    id: 'claude-main',
    provider: 'claude',
    displayName: 'Claude Code',
    credentials: { token: 'test-token-abc' },
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

const unauthorized = { ok: false, status: 401, statusText: 'Unauthorized' };
const throttled = { ok: false, status: 429, statusText: 'Too Many Requests' };
const withRetryAfter = (seconds: string, status = 429) => ({
  ok: false,
  status,
  statusText: 'Too Many Requests',
  headers: { get: (h: string) => (h === 'retry-after' ? seconds : null) },
});
const usageOk = () => ({ ok: true, status: 200, json: () => Promise.resolve(mockUsageResponse) });

const mockUsageResponse = {
  five_hour: { utilization: 87, resets_at: '2026-06-30T15:00:00Z' },
  seven_day: { utilization: 45, resets_at: '2026-07-07T00:00:00Z' },
  seven_day_sonnet: { utilization: 30, resets_at: '2026-07-07T00:00:00Z' },
};

describe('claudeProvider', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    _resetCooldowns();
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    keychainMock.claudeKeychainReadError.mockReturnValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _resetCooldowns();
  });

  // ── Basic properties ───────────────────────────────────────────────

  it('has correct id and displayName', () => {
    expect(claudeProvider.id).toBe('claude');
    expect(claudeProvider.displayName).toBe('Claude Code');
  });

  // ── Not configured ─────────────────────────────────────────────────

  it('returns not_configured when no token is set', async () => {
    const result = await claudeProvider.fetchQuota(
      makeConfig({ credentials: {} }),
    );
    expect(result.status).toBe('not_configured');
    expect(result.error).toBe('No OAuth token configured');
    expect(result.windows).toEqual([]);
  });

  it('says when the keychain could not be read, instead of "never logged in"', async () => {
    // live 2026-11-23: one slow keychain read read as a missing login for 34 min
    keychainMock.claudeKeychainReadError.mockReturnValue('security: User interaction is not allowed');
    const result = await claudeProvider.fetchQuota(makeConfig({ credentials: {} }));
    expect(result.status).toBe('not_configured');
    expect(result.error).toContain('keychain read failed');
    expect(result.error).toContain('User interaction is not allowed');
  });

  // ── Successful fetch ───────────────────────────────────────────────

  it('fetches and maps quota windows correctly', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(mockUsageResponse),
    });

    const result = await claudeProvider.fetchQuota(makeConfig());

    expect(result.status).toBe('ok');
    expect(result.provider).toBe('claude');
    expect(result.account).toBe('claude-main');
    expect(result.plan).toBe('Claude'); // profile unreachable in tests → neutral label
    expect(result.windows).toHaveLength(3);

    // session (5h)
    const session = result.windows[0];
    expect(session.name).toBe('session (5h)');
    expect(session.used).toBe(87);
    expect(session.total).toBe(100);
    expect(session.unit).toBe('percent');
    expect(session.remaining).toBe(13);
    expect(session.remainingPct).toBe(13);
    expect(session.resetAt).toBe('2026-06-30T15:00:00Z');
    expect(session.unlimited).toBe(false);

    // weekly (7d)
    const weekly = result.windows[1];
    expect(weekly.name).toBe('weekly (7d)');
    expect(weekly.used).toBe(45);
    expect(weekly.remaining).toBe(55);
    expect(weekly.resetAt).toBe('2026-07-07T00:00:00Z');

    // weekly sonnet (7d)
    const sonnet = result.windows[2];
    expect(sonnet.name).toBe('weekly sonnet (7d)');
    expect(sonnet.used).toBe(30);
    expect(sonnet.remaining).toBe(70);
  });

  describe('scoped weekly limits (Fable-only bucket etc.)', () => {
    // Entry shape mirrors the live API (verified against Paseo's provider
    // tests): percent is USED %, scope carries the label.
    const fableLimit = (overrides: Record<string, unknown> = {}) => ({
      kind: 'weekly_scoped',
      group: 'weekly',
      percent: 12,
      severity: 'normal',
      resets_at: '2026-07-07T00:00:00Z',
      is_active: true,
      scope: { model: { id: null, display_name: 'Fable' }, surface: null },
      ...overrides,
    });

    it('renders a scoped weekly limit as its own window', async () => {
      fetchSpy.mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ...mockUsageResponse, limits: [fableLimit()] }),
      });
      const result = await claudeProvider.fetchQuota(makeConfig());
      expect(result.status).toBe('ok');
      const fable = result.windows.find((w) => w.name === 'weekly fable (7d)');
      expect(fable).toBeDefined();
      expect(fable!.kind).toBe('week');
      expect(fable!.used).toBe(12);
      expect(fable!.remaining).toBe(88);
      expect(fable!.resetAt).toBe('2026-07-07T00:00:00Z');
    });

    it('skips unscoped session/weekly_all duplicates of the top-level windows', async () => {
      fetchSpy.mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          ...mockUsageResponse,
          limits: [
            { kind: 'session', percent: 87, resets_at: '2026-06-30T15:00:00Z', scope: null },
            { kind: 'weekly_all', percent: 45, resets_at: '2026-07-07T00:00:00Z', scope: null },
            fableLimit(),
          ],
        }),
      });
      const result = await claudeProvider.fetchQuota(makeConfig());
      expect(result.windows).toHaveLength(4); // 3 top-level + fable
    });

    it('skips malformed or unlabelled entries without losing the good windows', async () => {
      fetchSpy.mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          ...mockUsageResponse,
          limits: [
            { percent: 'not-a-number' },
            null,
            { kind: 'weekly_scoped', percent: 5, scope: { model: { display_name: 42 } } },
            fableLimit({ scope: { model: { id: null, display_name: null }, surface: null } }),
            fableLimit({ scope: { model: null, surface: { id: 'code', display_name: 'Code' } } }),
          ],
        }),
      });
      const result = await claudeProvider.fetchQuota(makeConfig());
      expect(result.status).toBe('ok');
      expect(result.windows.map((w) => w.name)).toContain('weekly code (7d)');
      expect(result.windows).toHaveLength(4);
    });
  });

  it('asks the profile endpoint once per login, not on every poll', async () => {
    // both endpoints draw on the same per-account read budget; a tier label
    // barely moves, so paying a request for it every 5 min was pure cost
    fetchSpy.mockImplementation(async (url: string) =>
      url.endsWith('/profile')
        ? { ok: true, status: 200, json: () => Promise.resolve({ organization: { organization_type: 'claude_max' } }) }
        : usageOk(),
    );
    const first = await claudeProvider.fetchQuota(makeConfig());
    const second = await claudeProvider.fetchQuota(makeConfig());
    expect([first.plan, second.plan]).toEqual(['Max', 'Max']);
    const urls = fetchSpy.mock.calls.map(([url]) => String(url));
    expect(urls.filter((u) => u.endsWith('/usage'))).toHaveLength(2);
    expect(urls.filter((u) => u.endsWith('/profile'))).toHaveLength(1);
  });

  it('a missed profile read keeps the tier already known', async () => {
    // One throttled or timed-out read used to blank the label for an hour:
    // the dashboard showed the provider's name where "Ultra" had been.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const profileOf = (organizationType: string, rateLimitTier?: string) => ({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({ organization: { organization_type: organizationType, rate_limit_tier: rateLimitTier } }),
      });
      const throttledProfile = { ok: false, status: 429, statusText: 'Too Many Requests' };
      let profileAnswer: () => object = () => profileOf('claude_max', 'default_claude_max_20x');
      fetchSpy.mockImplementation(async (url: string) => (url.endsWith('/profile') ? profileAnswer() : usageOk()));

      expect((await claudeProvider.fetchQuota(makeConfig())).plan).toBe('Ultra');

      // half a day on the label has lapsed, and the read that was to renew it is throttled
      vi.setSystemTime(Date.now() + 12 * 3600_000 + 1000);
      profileAnswer = () => throttledProfile;
      expect((await claudeProvider.fetchQuota(makeConfig())).plan).toBe('Ultra');
      // …and is not asked again for an hour
      await claudeProvider.fetchQuota(makeConfig());
      expect(fetchSpy.mock.calls.filter(([url]) => String(url).endsWith('/profile'))).toHaveLength(2);

      // when the read does come back, the answer wins
      vi.setSystemTime(Date.now() + 3600_000 + 1000);
      profileAnswer = () => profileOf('claude_pro');
      expect((await claudeProvider.fetchQuota(makeConfig())).plan).toBe('Pro');
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends correct headers', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(mockUsageResponse),
    });

    await claudeProvider.fetchQuota(makeConfig());

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://api.anthropic.com/api/oauth/usage',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: `Bearer test-token-abc`,
          'anthropic-beta': 'oauth-2025-04-20',
        }),
      }),
    );
  });

  // ── Throttle waits (429 / 403) ──────────────────────────────────────
  //
  // Mirrors the official client's discipline for this endpoint: a throttle
  // answer is a wait with a known end, never a failure and never something
  // to poll through.

  it('a 429 is a wait, not a failure: rate_limited with a retry time, and no request until then', async () => {
    fetchSpy.mockResolvedValue(throttled);

    const result = await claudeProvider.fetchQuota(makeConfig());

    expect(result.status).toBe('rate_limited');
    expect(result.error).toBe('Anthropic is rate-limiting usage reads (HTTP 429)');
    expect(result.windows).toEqual([]);
    const waitMs = Date.parse(result.retryAt!) - Date.now();
    expect(waitMs).toBeGreaterThan(100_000); // no Retry-After → base streak step
    expect(waitMs).toBeLessThanOrEqual(180_000);

    // every poll inside the wait is answered from memory
    fetchSpy.mockClear();
    const result2 = await claudeProvider.fetchQuota(makeConfig());
    expect(result2.status).toBe('rate_limited');
    expect(result2.error).toBe(result.error);
    expect(result2.retryAt).toBe(result.retryAt);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('waits exactly the Retry-After the endpoint sends (measured live: 300s after a burst)', async () => {
    fetchSpy.mockResolvedValueOnce(withRetryAfter('300'));
    const result = await claudeProvider.fetchQuota(makeConfig({ id: 'claude-ra300' }));
    expect(result.status).toBe('rate_limited');
    const waitMs = Date.parse(result.retryAt!) - Date.now();
    expect(waitMs).toBeGreaterThan(290_000);
    expect(waitMs).toBeLessThanOrEqual(300_000);
  });

  it('a zero Retry-After says nothing: the streak backoff applies, not a 3-minute loop', async () => {
    // "retry-after: 0" is what persistent throttling looks like in the wild
    const { _cooldownRemainingMs } = await import('../../src/providers/claude.js');
    const cfg = makeConfig({ id: 'claude-ra0', credentials: { token: 't' } });

    fetchSpy.mockResolvedValueOnce(withRetryAfter('0'));
    await claudeProvider.fetchQuota(cfg);
    expect(_cooldownRemainingMs('claude-ra0')).toBeLessThanOrEqual(180_000);

    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 181_000); // past the first wait
      fetchSpy.mockResolvedValueOnce(withRetryAfter('0'));
      await claudeProvider.fetchQuota(cfg);
      const second = _cooldownRemainingMs('claude-ra0'); // measured inside fake time
      expect(second).toBeGreaterThan(300_000); // it grew
      expect(second).toBeLessThanOrEqual(360_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats 403 as this endpoint’s other throttle answer, not as a dead login', async () => {
    // Claude Code's own reader remembers 403 exactly like 429
    fetchSpy.mockResolvedValueOnce(withRetryAfter('600', 403));
    const result = await claudeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('rate_limited');
    expect(result.error).toBe('Anthropic is rate-limiting usage reads (HTTP 403)');
    expect(Date.parse(result.retryAt!) - Date.now()).toBeGreaterThan(500_000);
  });

  it('exponential streak caps at 15min and never extends the wait past Retry-After', async () => {
    const { _cooldownRemainingMs } = await import('../../src/providers/claude.js');
    const cfg = makeConfig({ id: 'claude-cap', credentials: { token: 't' } });
    const r429 = { ok: false, status: 429, statusText: 'Too Many Requests' };

    vi.useFakeTimers();
    try {
      // 4 consecutive 429s without Retry-After: 180s → 360s → 720s → 1440s
      // raw, which must cap at MAX_BACKOFF_MS (15min), not keep doubling.
      for (const advanceMs of [0, 181_000, 361_000, 721_000]) {
        if (advanceMs) vi.setSystemTime(Date.now() + advanceMs);
        fetchSpy.mockResolvedValueOnce(r429);
        await claudeProvider.fetchQuota(cfg);
      }
      const fourth = _cooldownRemainingMs('claude-cap');
      expect(fourth).toBeGreaterThan(800_000); // a real backoff, not the base
      expect(fourth).toBeLessThanOrEqual(900_000); // …but capped at 15min (raw: 24min)

      // A long streak (backoff at the 15min cap) must NOT push the cooldown
      // past what the server asked: Retry-After 600s → wait ~600s, not 900s.
      vi.setSystemTime(Date.now() + 901_000);
      fetchSpy.mockResolvedValueOnce({
        ok: false, status: 429, statusText: 'Too Many Requests',
        headers: { get: (h: string) => (h === 'retry-after' ? '600' : null) },
      });
      await claudeProvider.fetchQuota(cfg);
      const fifth = _cooldownRemainingMs('claude-cap');
      expect(fifth).toBeGreaterThan(500_000);
      expect(fifth).toBeLessThanOrEqual(600_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('backoff grows exponentially on consecutive 429s, Retry-After can only lengthen it, success resets', async () => {
    const { _cooldownRemainingMs } = await import('../../src/providers/claude.js');
    const cfg = makeConfig({ id: 'claude-bo', credentials: { token: 't' } });
    const r429 = { ok: false, status: 429, statusText: 'Too Many Requests' };

    // 1st 429 → ~180s base
    fetchSpy.mockResolvedValueOnce(r429);
    await claudeProvider.fetchQuota(cfg);
    const first = _cooldownRemainingMs('claude-bo');
    expect(first).toBeGreaterThan(100_000);
    expect(first).toBeLessThanOrEqual(180_000);

    // 2nd consecutive 429 on the SAME id (after the first cooldown lapses) → ~360s
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 181_000);
    fetchSpy.mockResolvedValueOnce(r429);
    await claudeProvider.fetchQuota(cfg);
    const second = _cooldownRemainingMs('claude-bo'); // measure inside fake time
    expect(second).toBeGreaterThan(300_000);
    expect(second).toBeLessThanOrEqual(360_000);
    vi.useRealTimers();

    // Retry-After SHORTER than backoff must not shorten the wait (no 1s poll loop)
    fetchSpy.mockResolvedValueOnce({
      ok: false, status: 429, statusText: 'Too Many Requests',
      headers: { get: (h: string) => (h === 'retry-after' ? '1' : null) },
    });
    await claudeProvider.fetchQuota(makeConfig({ id: 'claude-ra1', credentials: { token: 't' } }));
    expect(_cooldownRemainingMs('claude-ra1')).toBeGreaterThan(100_000);

    // Retry-After LONGER than backoff wins
    fetchSpy.mockResolvedValueOnce({
      ok: false, status: 429, statusText: 'Too Many Requests',
      headers: { get: (h: string) => (h === 'retry-after' ? '900' : null) },
    });
    await claudeProvider.fetchQuota(makeConfig({ id: 'claude-ra2', credentials: { token: 't' } }));
    expect(_cooldownRemainingMs('claude-ra2')).toBeGreaterThan(800_000);

    // HTTP-date Retry-After is understood too
    fetchSpy.mockResolvedValueOnce({
      ok: false, status: 429, statusText: 'Too Many Requests',
      headers: { get: (h: string) => (h === 'retry-after' ? new Date(Date.now() + 900_000).toUTCString() : null) },
    });
    await claudeProvider.fetchQuota(makeConfig({ id: 'claude-ra3', credentials: { token: 't' } }));
    expect(_cooldownRemainingMs('claude-ra3')).toBeGreaterThan(800_000);

    // success after a real 429 clears the streak on that id
    _resetCooldowns();
    fetchSpy.mockResolvedValueOnce(r429);
    await claudeProvider.fetchQuota(cfg);
    expect(_cooldownRemainingMs('claude-bo')).toBeGreaterThan(0);
    _resetCooldowns(); // drop the cooldown so the success fetch can run
    fetchSpy.mockResolvedValueOnce({
      ok: true, status: 200, json: () => Promise.resolve(mockUsageResponse),
    });
    const ok = await claudeProvider.fetchQuota(cfg);
    expect(ok.status).toBe('ok');
    expect(_cooldownRemainingMs('claude-bo')).toBe(0);

    // …and a fresh 429 on that id starts back at the base (~180s), proving the streak reset
    fetchSpy.mockResolvedValueOnce(r429);
    await claudeProvider.fetchQuota(cfg);
    expect(_cooldownRemainingMs('claude-bo')).toBeLessThanOrEqual(180_000);
  });

  it('different provider instances have independent cooldowns', async () => {
    fetchSpy.mockResolvedValue({
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
    });

    // cooldown is keyed by provider config id (so token rotation doesn't bypass
    // a cooldown set on the previous token); two distinct instances are independent.
    const config1 = makeConfig({ id: 'claude-a', credentials: { token: 'token-a' } });
    const config2 = makeConfig({ id: 'claude-b', credentials: { token: 'token-b' } });

    await claudeProvider.fetchQuota(config1);

    // claude-a is in cooldown, claude-b is not
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(mockUsageResponse),
    });

    const result2 = await claudeProvider.fetchQuota(config2);
    expect(result2.status).toBe('ok');
    expect(fetchSpy).toHaveBeenCalled();
  });

  // ── Rejected logins (401) ──────────────────────────────────────────
  //
  // The login's own recorded expiry tells a dead login from an endpoint that
  // is refusing a good one — and a good login is never refreshed.

  it('a 401 on a still-valid login is the endpoint refusing: wait an hour, ask nothing', async () => {
    // live 2026-11-25: 401 for 10–25 min after every throttle wait, with the
    // login unexpired and Claude Code idle. Refreshing the shared login here
    // would be a needless write, once per episode.
    const cfg = makeConfig({
      id: 'claude-valid',
      credentials: { token: 'login-a', tokenExpiresAt: String(Date.now() + 3600_000) },
    });
    fetchSpy.mockResolvedValue(unauthorized);

    const result = await claudeProvider.fetchQuota(cfg);
    expect(result.status).toBe('rate_limited');
    expect(result.error).toContain('still-valid login');
    expect(Date.parse(result.retryAt!) - Date.now()).toBeGreaterThan(3_500_000);

    fetchSpy.mockClear();
    expect((await claudeProvider.fetchQuota(cfg)).status).toBe('rate_limited');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a 401 on a login expired by its record is handed to the refresh path', async () => {
    // ~8h with nobody using it: the one case where quota-watch refreshes
    const cfg = makeConfig({
      id: 'claude-expired',
      credentials: { token: 'login-old', tokenExpiresAt: String(Date.now() - 1000) },
    });
    fetchSpy.mockResolvedValue(unauthorized);

    expect((await claudeProvider.fetchQuota(cfg)).status).toBe('auth_expired');
  });

  it('a login with no recorded expiry is auth_expired first — the refresh path gets its chance', async () => {
    fetchSpy.mockResolvedValue(unauthorized);

    const result = await claudeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('auth_expired');
    expect(result.error).toBe('HTTP 401: Unauthorized');
  });

  it('a dead login refused again and again, with no refresh possible, gets the hour — and says it is dead', async () => {
    const cfg = makeConfig({ id: 'claude-stuck', credentials: { token: 'stuck-login' } });
    fetchSpy.mockResolvedValue(unauthorized);

    // Four refusals hand the login to the refresh path each time (its own
    // backoff paces the attempts)…
    for (let i = 0; i < 4; i++) {
      expect((await claudeProvider.fetchQuota(cfg)).status).toBe('auth_expired');
    }
    // …the fifth starts the hour of quiet.
    const fifth = await claudeProvider.fetchQuota(cfg);
    // A dead login is a dead login. Reported as a throttle it read as
    // "上游限流" on the dashboard, stayed rankable for dispatch, and — only
    // auth_expired triggers a refresh — froze out the refresh that could save it.
    expect(fifth.status).toBe('auth_expired');
    expect(fifth.error).toContain('×5');
    expect(fifth.error).toContain('claude` to log in');
    expect(Date.parse(fifth.retryAt!) - Date.now()).toBeGreaterThan(3_500_000);
    expect(fetchSpy).toHaveBeenCalledTimes(5);

    // Through the hour: nothing is asked, and it is still reported as what it is.
    fetchSpy.mockClear();
    const held = await claudeProvider.fetchQuota(cfg);
    expect(held.status).toBe('auth_expired');
    expect(held.retryAt).toBe(fifth.retryAt);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('the cut-off sits where the refresh path has had two real attempts, not where its first retry becomes due', async () => {
    // The refresh path backs off ten minutes after a failed attempt. At a
    // five-minute cadence that makes the 1st and the 3rd refusal its
    // attempts; with the cut-off on the 3rd, one transient failure of the
    // token endpoint was all it took to silence a refreshable login for an hour.
    const cfg = makeConfig({ id: 'claude-blip', credentials: { token: 'login-x' } });
    fetchSpy.mockResolvedValue(unauthorized);

    for (let i = 0; i < 4; i++) {
      const quota = await claudeProvider.fetchQuota(cfg);
      expect(quota.status).toBe('auth_expired');
      expect(quota.retryAt).toBeUndefined(); // nothing grounds the refresh path yet
    }
  });

  it('a new login ends the dead login’s hour at once', async () => {
    const usageCalls = () => fetchSpy.mock.calls.filter(([url]) => String(url).endsWith('/usage'));
    const cfg = makeConfig({ id: 'claude-relogin', credentials: { token: 'stuck-login' } });
    fetchSpy.mockResolvedValue(unauthorized);
    for (let i = 0; i < 5; i++) await claudeProvider.fetchQuota(cfg);
    expect((await claudeProvider.fetchQuota(cfg)).retryAt).toBeDefined(); // held, nothing asked
    expect(fetchSpy).toHaveBeenCalledTimes(5);

    // the user ran `claude` and logged in again: not the login that was refused
    cfg.credentials.token = 'fresh-login';
    fetchSpy.mockResolvedValueOnce(usageOk());
    expect((await claudeProvider.fetchQuota(cfg)).status).toBe('ok');
    expect(usageCalls()).toHaveLength(6); // five refusals, nothing while held, one with the new login
  });

  it('a throttle wait outlives a new token — the budget is the account’s, not the login’s', async () => {
    const cfg = makeConfig({ id: 'claude-throttled', credentials: { token: 'login-a' } });
    fetchSpy.mockResolvedValue(withRetryAfter('600'));
    expect((await claudeProvider.fetchQuota(cfg)).status).toBe('rate_limited');

    cfg.credentials.token = 'login-b';
    fetchSpy.mockClear();
    expect((await claudeProvider.fetchQuota(cfg)).status).toBe('rate_limited');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a success in between forgets the earlier rejection', async () => {
    const cfg = makeConfig({ id: 'claude-once', credentials: { token: 'login-a' } });
    fetchSpy.mockResolvedValueOnce(unauthorized);
    await claudeProvider.fetchQuota(cfg);
    fetchSpy.mockResolvedValueOnce(usageOk());
    expect((await claudeProvider.fetchQuota(cfg)).status).toBe('ok');

    // a different login refused for the first time is still just a 401
    cfg.credentials.token = 'login-b';
    fetchSpy.mockResolvedValueOnce(unauthorized);
    expect((await claudeProvider.fetchQuota(cfg)).status).toBe('auth_expired');
  });

  // ── Generic HTTP errors ────────────────────────────────────────────

  it('returns error for other non-ok statuses', async () => {
    fetchSpy.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
    });

    const result = await claudeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toBe('HTTP 500: Internal Server Error');
  });

  // ── Network errors ─────────────────────────────────────────────────

  it('returns error on network failure', async () => {
    fetchSpy.mockRejectedValue(new Error('Network failure'));

    const result = await claudeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toBe('Network failure');
  });

  // ── Zero utilization ───────────────────────────────────────────────

  it('handles 0% utilization correctly', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        five_hour: { utilization: 0, resets_at: '2026-06-30T15:00:00Z' },
        seven_day: { utilization: 0, resets_at: '2026-07-07T00:00:00Z' },
        seven_day_sonnet: { utilization: 0, resets_at: '2026-07-07T00:00:00Z' },
      }),
    });

    const result = await claudeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.windows[0].remaining).toBe(100);
    expect(result.windows[0].remainingPct).toBe(100);
  });

  // ── 100% utilization ──────────────────────────────────────────────

  it('handles 100% utilization correctly', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        five_hour: { utilization: 100, resets_at: '2026-06-30T15:00:00Z' },
        seven_day: { utilization: 100, resets_at: '2026-07-07T00:00:00Z' },
        seven_day_sonnet: { utilization: 100, resets_at: '2026-07-07T00:00:00Z' },
      }),
    });

    const result = await claudeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.windows[0].remaining).toBe(0);
    expect(result.windows[0].remainingPct).toBe(0);
    expect(result.windows[0].used).toBe(100);
  });
  // ── 2026-10 tier rename & 5h removal (Max 20X) ────────────────────

  it('maps five_hour null to weekly-only windows (Max 20X dropped the 5h limit)', async () => {
    // live 2026-10-31: Max 20X usage response carries five_hour: null — the
    // old behavior would have surfaced a stale session row; mapWindows must
    // skip it and keep only the weekly window.
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        five_hour: null,
        seven_day: { utilization: 23, resets_at: '2026-11-07T11:00:00Z' },
        seven_day_sonnet: null,
      }),
    });
    const result = await claudeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.windows).toHaveLength(1);
    expect(result.windows[0]).toMatchObject({
      name: 'weekly (7d)',
      used: 23,
      unit: 'percent',
    });
  });

  it('maps the renamed Max 20X tier to Ultra, and claude_ultra stays Ultra', async () => {
    // profile org type keeps the claude_ prefix through the 2026-10 rename;
    // rate_limit_tier carries the variant ("default_claude_max_20x") — the
    // backend lags the marketing rename (Max 20X is now sold as Ultra,
    // user-confirmed 2026-10-31), so the known pair maps to "Ultra".
    fetchSpy
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: () => Promise.resolve({
          five_hour: null,
          seven_day: { utilization: 5, resets_at: '2026-11-07T11:00:00Z' },
        }),
      })
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: () => Promise.resolve({
          organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' },
        }),
      });
    const max20 = await claudeProvider.fetchQuota(makeConfig());
    expect(max20.plan).toBe('Ultra');

    _resetCooldowns(); // drop the cached label so the second profile is read
    fetchSpy
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: () => Promise.resolve({ seven_day: { utilization: 1, resets_at: '2026-11-07T11:00:00Z' } }),
      })
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: () => Promise.resolve({ organization: { organization_type: 'claude_ultra' } }),
      });
    const ultra = await claudeProvider.fetchQuota(makeConfig());
    expect(ultra.plan).toBe('Ultra');
  });
});
