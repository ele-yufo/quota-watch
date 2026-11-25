import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { antigravityProvider } from '../../src/providers/antigravity.js';
import type { ProviderConfig } from '../../src/types.js';

// The adapter reads the running IDE's language server and nothing else: the
// local module is mocked here, and `fetch` is stubbed in every test so any
// request leaving the machine — to Google or anywhere — fails the test.
const localMock = vi.hoisted(() => ({
  fetchLocalUserStatus: vi.fn(),
  fetchLocalQuotaSummary: vi.fn(),
}));
vi.mock('../../src/providers/antigravity-local.js', () => ({
  fetchLocalUserStatus: localMock.fetchLocalUserStatus,
  fetchLocalQuotaSummary: localMock.fetchLocalQuotaSummary,
}));

function makeConfig(credentials: Record<string, string> = {}): ProviderConfig {
  return {
    id: 'antigravity-main',
    provider: 'antigravity',
    displayName: 'Antigravity',
    credentials,
    enabled: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

// What the editor's language server said when it was signed out (live 2026-11).
const SIGNED_OUT =
  'RetrieveUserQuotaSummary failed (HTTP 500: internal: failed to get load code assist response: ' +
  'error getting token source: You are not logged into Antigravity.)';

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  localMock.fetchLocalUserStatus.mockRejectedValue(new Error('Antigravity language server not running'));
  localMock.fetchLocalQuotaSummary.mockRejectedValue(new Error('Antigravity language server not running'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('antigravityProvider — read off the running IDE', () => {
  it('has correct id, displayName and a poll floor', () => {
    expect(antigravityProvider.id).toBe('antigravity');
    expect(antigravityProvider.displayName).toBe('Antigravity');
    expect(antigravityProvider.minPollIntervalMs).toBeGreaterThanOrEqual(15_000);
  });

  it('maps RetrieveUserQuotaSummary buckets to 5h + weekly family windows', async () => {
    localMock.fetchLocalQuotaSummary.mockResolvedValue([
      { group: 'Gemini Models', bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.4, resetTime: '2026-08-28T15:00:00Z' },
      { group: 'Gemini Models', bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9, resetTime: '2026-09-03T15:00:00Z' },
      { group: 'Claude and GPT models', bucketId: '3p-5h', window: '5h', remainingFraction: 0.75, resetTime: '2026-08-28T16:00:00Z' },
      { group: 'Claude and GPT models', bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2026-09-04T16:00:00Z' },
    ]);
    localMock.fetchLocalUserStatus.mockResolvedValue({ email: 'ruby291464@gmail.com', models: [] });

    const result = await antigravityProvider.fetchQuota(makeConfig());

    expect(result.status).toBe('ok');
    expect(result.account).toBe('ruby291464@gmail.com');
    expect(result.windows.map((w) => w.name).sort()).toEqual([
      'Claude+GPT (5h)', 'Claude+GPT (weekly)', 'Gemini (5h)', 'Gemini (weekly)',
    ]);
    expect(result.windows.find((w) => w.name === 'Gemini (5h)')!.used).toBeCloseTo(60);
    expect(result.windows.find((w) => w.name === 'Gemini (5h)')!.kind).toBe('session');
    expect(result.windows.find((w) => w.name === 'Gemini (weekly)')!.used).toBeCloseTo(10);
    expect(result.windows.find((w) => w.name === 'Gemini (weekly)')!.kind).toBe('week');
    expect(result.windows.find((w) => w.name === 'Claude+GPT (5h)')!.used).toBeCloseTo(25);
    // the legacy promptCredits window is gone — its units are garbage
    expect(result.windows.find((w) => w.unit === 'credits')).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still returns quota when the cosmetic GetUserStatus call fails', async () => {
    localMock.fetchLocalQuotaSummary.mockResolvedValue([
      { group: 'Gemini Models', bucketId: 'gemini-5h', window: '5h', remainingFraction: 1 },
    ]);
    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.account).toBe('antigravity-main');
    expect(result.windows).toHaveLength(1);
  });

  // ── No Google traffic, ever ────────────────────────────────────────
  //
  // The cloud fallback (fetchAvailableModels with the antigravity-usage
  // CLI's Google login) is gone: its numbers were a placeholder by
  // 2026-11, and it meant calling Google with the user's login.

  it('a signed-out editor is auth_expired, in the editor’s own words — nothing is sent anywhere', async () => {
    localMock.fetchLocalQuotaSummary.mockRejectedValue(new Error(SIGNED_OUT));
    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('auth_expired');
    expect(result.windows).toEqual([]);
    expect(result.error).toContain('signed out');
    expect(result.error).toContain('You are not logged into Antigravity');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a closed editor is not_configured and says to open it', async () => {
    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('not_configured');
    expect(result.error).toContain('not running');
    expect(result.error).toContain('open it');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('ignores a stored Google login even if one is handed in — no request leaves the machine', async () => {
    localMock.fetchLocalQuotaSummary.mockRejectedValue(new Error(SIGNED_OUT));
    const result = await antigravityProvider.fetchQuota(
      makeConfig({ token: 'a-google-access-token', tokenExpiresAt: String(Date.now() + 3600_000) }),
    );
    expect(result.status).toBe('auth_expired');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('other local failures surface the server’s own reason', async () => {
    // the editor rejected the token (IDE 2.35.1, before the adapter followed)
    localMock.fetchLocalQuotaSummary.mockRejectedValue(
      new Error('CSRF token rejected (HTTP 401: unauthenticated: missing CSRF token)'),
    );
    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toBe('CSRF token rejected (HTTP 401: unauthenticated: missing CSRF token)');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('an empty bucket list is an error, never an empty ok', async () => {
    localMock.fetchLocalQuotaSummary.mockResolvedValue([]);
    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.windows).toEqual([]);
    expect(result.error).toContain('no quota buckets');
  });
});
