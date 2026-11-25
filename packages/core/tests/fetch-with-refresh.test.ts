import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ProviderConfig, ProviderQuota } from '../src/types.js';

// fetchWithRefresh is the only place that refreshes a login, and only on an
// auth_expired envelope. Everything else — a wait, a plain error — must pass
// through without a refresh attempt: quota-watch shares the login with the
// official CLI, so a refresh is a write to something it does not own.
const refreshMock = vi.hoisted(() => ({ refreshAndPersist: vi.fn() }));
vi.mock('../src/auth/refresh.js', () => ({ refreshAndPersist: refreshMock.refreshAndPersist }));
// never touch this machine's real credential stores from a test
vi.mock('../src/auth/credential-source.js', () => ({ resolveCliTokens: () => null }));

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
});
