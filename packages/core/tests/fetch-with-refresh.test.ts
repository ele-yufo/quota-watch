import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ProviderConfig, ProviderQuota } from '../src/types.js';

// fetchWithRefresh is the only place that refreshes a login, and only on an
// auth_expired envelope. Everything else — a wait, a plain error — must pass
// through without a refresh attempt: quota-watch shares the login with the
// official CLI, so a refresh is a write to something it does not own.
const refreshMock = vi.hoisted(() => ({
  refreshAndPersist: vi.fn(),
  lastRefreshFailure: vi.fn<() => { kind: string; status?: number; message: string; at: number } | null>(() => null),
}));
vi.mock('../src/auth/refresh.js', () => ({
  refreshAndPersist: refreshMock.refreshAndPersist,
  lastRefreshFailure: refreshMock.lastRefreshFailure,
  isTransientRefreshFailure: (f: { kind: string; status?: number } | null | undefined) =>
    Boolean(
      f &&
        (f.kind === 'timeout' ||
          f.kind === 'network' ||
          (f.kind === 'http' && (f.status ?? 0) >= 500)),
    ),
}));
// never touch this machine's real credential stores from a test
vi.mock('../src/auth/credential-source.js', () => ({
  resolveCliTokens: () => null,
  resolveCliTokensAsync: async () => null,
}));

const { fetchWithRefresh } = await import('../src/auth/token-manager.js');

const envelope = (overrides: Partial<ProviderQuota>): ProviderQuota => ({
  provider: 'claude',
  account: 'claude-main',
  plan: 'Claude',
  status: 'ok',
  windows: [],
  fetchedAt: new Date().toISOString(),
  ...overrides,
});

function makeConfig(): ProviderConfig {
  return {
    id: 'claude-main',
    provider: 'claude',
    displayName: 'Claude Code',
    credentials: { token: 'login-0', tokenExpiresAt: String(Date.now() + 3600_000) },
    enabled: true,
    createdAt: '',
    updatedAt: '',
  };
}

describe('fetchWithRefresh — when a login gets refreshed', () => {
  beforeEach(() => {
    refreshMock.refreshAndPersist.mockReset();
    refreshMock.lastRefreshFailure.mockReset();
    refreshMock.lastRefreshFailure.mockReturnValue(null);
  });

  it('passes a throttle wait through untouched — no refresh', async () => {
    const waiting = envelope({ status: 'rate_limited', error: 'waiting' });
    const fetcher = { fetchQuota: vi.fn(async () => waiting) };

    const result = await fetchWithRefresh(makeConfig(), fetcher);

    expect(result).toBe(waiting);
    expect(fetcher.fetchQuota).toHaveBeenCalledOnce();
    expect(refreshMock.refreshAndPersist).not.toHaveBeenCalled();
  });

  it('passes a plain error through untouched — no refresh', async () => {
    const failing = envelope({ status: 'error', error: 'HTTP 500' });
    const fetcher = { fetchQuota: vi.fn(async () => failing) };

    expect(await fetchWithRefresh(makeConfig(), fetcher)).toBe(failing);
    expect(refreshMock.refreshAndPersist).not.toHaveBeenCalled();
  });

  it('refreshes once on auth_expired, and the retry carries the new login and its expiry', async () => {
    const seen: Array<Record<string, string>> = [];
    const fetcher = {
      fetchQuota: vi.fn(async (config: ProviderConfig) => {
        seen.push({ ...config.credentials });
        return config.credentials.token === 'login-1'
          ? envelope({ status: 'ok', plan: 'Ultra' })
          : envelope({ status: 'auth_expired', error: 'HTTP 401' });
      }),
    };
    const expiry = Date.now() + 8 * 3600_000;
    refreshMock.refreshAndPersist.mockResolvedValue({
      accessToken: 'login-1',
      refreshToken: 'rt-1',
      expiresAt: expiry,
    });

    const result = await fetchWithRefresh(makeConfig(), fetcher);

    expect(result.status).toBe('ok');
    expect(refreshMock.refreshAndPersist).toHaveBeenCalledExactlyOnceWith('claude');
    expect(fetcher.fetchQuota).toHaveBeenCalledTimes(2);
    expect(seen[0]!.token).toBe('login-0');
    expect(seen[1]).toMatchObject({ token: 'login-1', tokenExpiresAt: String(expiry) });
  });

  it('a retry that is refused again ends as that refusal — no second refresh', async () => {
    const fetcher = { fetchQuota: vi.fn(async () => envelope({ status: 'rate_limited', error: 'refused again' })) };
    fetcher.fetchQuota.mockResolvedValueOnce(envelope({ status: 'auth_expired', error: 'HTTP 401' }));
    refreshMock.refreshAndPersist.mockResolvedValue({
      accessToken: 'login-1',
      refreshToken: 'rt-1',
      expiresAt: Date.now() + 8 * 3600_000,
    });

    const result = await fetchWithRefresh(makeConfig(), fetcher);

    expect(result.status).toBe('rate_limited');
    expect(refreshMock.refreshAndPersist).toHaveBeenCalledOnce();
  });

  it('backs off for 10 min after a failed refresh instead of retrying it every poll', async () => {
    refreshMock.refreshAndPersist.mockResolvedValue(null);
    const fetcher = { fetchQuota: vi.fn(async () => envelope({ status: 'auth_expired', error: 'HTTP 401' })) };
    const config = makeConfig();

    await fetchWithRefresh(config, fetcher);
    await fetchWithRefresh(config, fetcher);
    await fetchWithRefresh(config, fetcher);

    expect(fetcher.fetchQuota).toHaveBeenCalledTimes(3);
    expect(refreshMock.refreshAndPersist).toHaveBeenCalledOnce();
  });

  it('a dead login grounded until a given time is left alone — no refresh inside that hour', async () => {
    // Claude after repeated refusals keeps the official client's hour of
    // quiet. The ground covers the token endpoint: refreshing is part of the
    // asking. (A new login is read by the credential reader and lifts it.)
    const grounded = envelope({
      status: 'auth_expired',
      error: 'Anthropic keeps rejecting this login (HTTP 401 ×5) and it cannot be refreshed',
      retryAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const fetcher = { fetchQuota: vi.fn(async () => grounded) };

    expect(await fetchWithRefresh(makeConfig(), fetcher)).toBe(grounded);
    expect(fetcher.fetchQuota).toHaveBeenCalledOnce();
    expect(refreshMock.refreshAndPersist).not.toHaveBeenCalled();
  });

  it('one failed refresh does not cost the hour: the first refusal after the backoff retries it', async () => {
    // The live failure (reviewed 2026-12-08): the cut-off to the hour of quiet
    // sat on the 3rd refusal — the poll on which the refresh backoff ends —
    // and the hour was reported as a throttle, which never triggers a
    // refresh. So one unreachable moment of the token endpoint silenced a
    // refreshable login for an hour.
    const { claudeProvider, _resetCooldowns } = await import('../src/providers/claude.js');
    _resetCooldowns();
    vi.useFakeTimers({ toFake: ['Date'] });
    const usage = {
      five_hour: { utilization: 10, resets_at: '2026-12-08T15:00:00Z' },
      seven_day: { utilization: 20, resets_at: '2026-12-13T00:00:00Z' },
    };
    const upstream = vi.fn(async (_url: string, init: RequestInit) => {
      const auth = String((init.headers as Record<string, string>).Authorization);
      if (auth.endsWith('login-1')) {
        return new Response(JSON.stringify(String(_url).endsWith('/profile') ? { organization: { organization_type: 'claude_max' } } : usage), { status: 200 });
      }
      return new Response('{"error":"unauthorized"}', { status: 401, statusText: 'Unauthorized' });
    });
    vi.stubGlobal('fetch', upstream);
    // its own id: the refresh backoff is remembered per channel, and an
    // earlier case left one for claude-main
    const config = { ...makeConfig(), id: 'claude-blip' };
    config.credentials.tokenExpiresAt = String(Date.now() - 1000); // expired by its record

    try {
      // poll 1 (T+0): handed to the refresh path; the token endpoint is unreachable
      refreshMock.refreshAndPersist.mockResolvedValueOnce(null);
      expect((await fetchWithRefresh(config, claudeProvider)).status).toBe('auth_expired');
      expect(refreshMock.refreshAndPersist).toHaveBeenCalledTimes(1);

      // poll 2 (T+5): inside the backoff — handed over, no refresh
      vi.setSystemTime(Date.now() + 5 * 60_000);
      expect((await fetchWithRefresh(config, claudeProvider)).status).toBe('auth_expired');
      expect(refreshMock.refreshAndPersist).toHaveBeenCalledTimes(1);

      // poll 3 (T+11): the backoff is over; the refresh is retried and lands
      vi.setSystemTime(Date.now() + 6 * 60_000);
      refreshMock.refreshAndPersist.mockResolvedValueOnce({
        accessToken: 'login-1',
        refreshToken: 'rt-1',
        expiresAt: Date.now() + 8 * 3600_000,
      });
      const result = await fetchWithRefresh(config, claudeProvider);
      expect(result.status).toBe('ok');
      expect(refreshMock.refreshAndPersist).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      _resetCooldowns();
    }
  });

  it('surfaces refresh failure reason on the failing poll and across the backoff window', async () => {
    refreshMock.refreshAndPersist.mockResolvedValue(null);
    refreshMock.lastRefreshFailure.mockReturnValue({
      kind: 'http',
      message: 'refresh HTTP 400: invalid_grant',
      at: Date.now(),
    });
    const fetcher = {
      fetchQuota: vi.fn(async () => envelope({ status: 'auth_expired', error: 'Suno MCP access token expired' })),
    };
    const config = { ...makeConfig(), id: 'suno-reason', provider: 'suno' };

    const first = await fetchWithRefresh(config, fetcher);
    const second = await fetchWithRefresh(config, fetcher);

    expect(first.error).toBe('Suno MCP access token expired (refresh HTTP 400: invalid_grant)');
    expect(second.error).toBe('Suno MCP access token expired (refresh HTTP 400: invalid_grant)');
    expect(refreshMock.refreshAndPersist).toHaveBeenCalledOnce();
  });

  it('uses a shorter 60s backoff for transient timeout/network refresh failures', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const fetcher = {
      fetchQuota: vi.fn(async (cfg: ProviderConfig) =>
        cfg.credentials.token === 'login-1'
          ? envelope({ status: 'ok' })
          : envelope({ status: 'auth_expired', error: 'Suno MCP access token expired' }),
      ),
    };
    const config = { ...makeConfig(), id: 'suno-timeout-backoff', provider: 'suno' };

    try {
      refreshMock.refreshAndPersist.mockResolvedValueOnce(null);
      refreshMock.lastRefreshFailure.mockReturnValueOnce({
        kind: 'timeout',
        message: 'refresh timed out after 45000ms',
        at: Date.now(),
      });
      const first = await fetchWithRefresh(config, fetcher);
      expect(first.error).toContain('refresh timed out after 45000ms');

      // 30s later: still inside transient 60s backoff
      vi.setSystemTime(Date.now() + 30_000);
      await fetchWithRefresh(config, fetcher);
      expect(refreshMock.refreshAndPersist).toHaveBeenCalledTimes(1);

      // 65s after initial failure: backoff elapsed, retry succeeds
      vi.setSystemTime(Date.now() + 35_000);
      refreshMock.refreshAndPersist.mockResolvedValueOnce({
        accessToken: 'login-1',
        refreshToken: 'rt-1',
        expiresAt: Date.now() + 900_000,
      });
      const recovered = await fetchWithRefresh(config, fetcher);
      expect(recovered.status).toBe('ok');
      expect(refreshMock.refreshAndPersist).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the 60s transient backoff on HTTP 503 from the token endpoint', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const fetcher = {
      fetchQuota: vi.fn(async (cfg: ProviderConfig) =>
        cfg.credentials.token === 'login-1'
          ? envelope({ status: 'ok' })
          : envelope({ status: 'auth_expired', error: 'Suno MCP access token expired' }),
      ),
    };
    const config = { ...makeConfig(), id: 'suno-503-backoff', provider: 'suno' };

    try {
      refreshMock.refreshAndPersist.mockResolvedValueOnce(null);
      refreshMock.lastRefreshFailure.mockReturnValueOnce({
        kind: 'http',
        status: 503,
        message: 'refresh HTTP 503',
        at: Date.now(),
      });
      const first = await fetchWithRefresh(config, fetcher);
      expect(first.error).toContain('refresh HTTP 503');

      vi.setSystemTime(Date.now() + 65_000);
      refreshMock.refreshAndPersist.mockResolvedValueOnce({
        accessToken: 'login-1',
        refreshToken: 'rt-1',
        expiresAt: Date.now() + 900_000,
      });
      const recovered = await fetchWithRefresh(config, fetcher);
      expect(recovered.status).toBe('ok');
      expect(refreshMock.refreshAndPersist).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
