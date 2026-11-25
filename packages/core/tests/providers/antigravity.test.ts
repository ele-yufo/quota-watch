import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { antigravityProvider, isPlaceholderQuota } from '../../src/providers/antigravity.js';
import type { ProviderConfig } from '../../src/types.js';

// The provider now tries the local IDE Connect-RPC path first; these tests
// target the Google-API fallback, so local is mocked to "not running" by
// default (the LOCAL describe below overrides with real payloads).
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

function model(displayName: string, remainingFraction: number, resetTime = '2026-07-02T14:48:48Z') {
  return { displayName, quotaInfo: { remainingFraction, resetTime, isExhausted: remainingFraction === 0 } };
}

function okResponse(models: Record<string, unknown>) {
  return new Response(JSON.stringify({ models }), { status: 200 });
}

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  localMock.fetchLocalUserStatus.mockRejectedValue(new Error('local IDE not running'));
  localMock.fetchLocalQuotaSummary.mockRejectedValue(new Error('local IDE not running'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('antigravityProvider (native Cloud Code API)', () => {
  it('has correct id, displayName and a poll floor', () => {
    expect(antigravityProvider.id).toBe('antigravity');
    expect(antigravityProvider.displayName).toBe('Antigravity');
    expect(antigravityProvider.minPollIntervalMs).toBeGreaterThanOrEqual(15_000);
  });

  it('returns not_configured without a token', async () => {
    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('not_configured');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('POSTs to fetchAvailableModels with Bearer token, project id and spoofed UA', async () => {
    fetchSpy.mockResolvedValue(okResponse({ 'gemini-3-flash': model('Gemini 3 Flash', 1) }));
    await antigravityProvider.fetchQuota(
      makeConfig({ token: 'tok-1', projectId: 'proj-9', email: 'a@b.c' }),
    );

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok-1');
    expect(init.headers['User-Agent']).toBe('antigravity');
    expect(JSON.parse(init.body)).toEqual({ project: 'proj-9' });
  });

  it('sends empty body when projectId is unknown', async () => {
    fetchSpy.mockResolvedValue(okResponse({ 'gemini-3-flash': model('Gemini 3 Flash', 1) }));
    await antigravityProvider.fetchQuota(makeConfig({ token: 'tok-1' }));
    expect(JSON.parse(fetchSpy.mock.calls[0]![1].body)).toEqual({});
  });

  it('aggregates models by family into 2 session windows (worst model wins)', async () => {
    fetchSpy.mockResolvedValue(
      okResponse({
        'gemini-3-flash': model('Gemini 3 Flash', 0.8),
        'gemini-pro': model('Gemini 3.1 Pro (High)', 0.5, '2026-07-02T15:00:00Z'),
        'claude-opus': model('Claude Opus 4.6 (Thinking)', 0.25, '2026-07-02T16:00:00Z'),
        'gpt-oss': model('GPT-OSS 120B (Medium)', 0.9),
      }),
    );

    const result = await antigravityProvider.fetchQuota(
      makeConfig({ token: 'tok-1', email: 'a@b.c' }),
    );

    expect(result.status).toBe('ok');
    expect(result.account).toBe('a@b.c');
    expect(result.windows).toHaveLength(2);

    const geminiWin = result.windows.find((w) => w.name === 'Gemini (5h)')!;
    expect(geminiWin.kind).toBe('session');
    expect(geminiWin.remainingPct).toBeCloseTo(50); // worst gemini = 0.5
    expect(geminiWin.resetAt).toBe('2026-07-02T15:00:00Z');

    const claudeWin = result.windows.find((w) => w.name === 'Claude+GPT (5h)')!;
    expect(claudeWin.kind).toBe('session');
    expect(claudeWin.remainingPct).toBeCloseTo(25); // worst non-gemini = 0.25
  });

  it('classifies family by displayName/label/modelId fallback chain', async () => {
    fetchSpy.mockResolvedValue(
      okResponse({
        'gemini-mystery': { quotaInfo: { remainingFraction: 0.7, resetTime: '2026-07-02T15:00:00Z' } },
        'other-model': { label: 'Some GPT', quotaInfo: { remainingFraction: 0.6, resetTime: '2026-07-02T15:00:00Z' } },
      }),
    );
    const result = await antigravityProvider.fetchQuota(makeConfig({ token: 'tok-1' }));
    // 'gemini-mystery' has no displayName/label → modelId used → gemini family
    expect(result.windows.map((w) => w.name).sort()).toEqual(['Claude+GPT (5h)', 'Gemini (5h)']);
  });

  it('clamps remainingFraction into [0,1]', async () => {
    fetchSpy.mockResolvedValue(
      okResponse({
        'gemini-a': model('Gemini A', -0.5),
        'claude-b': model('Claude B', 1.5),
      }),
    );
    const result = await antigravityProvider.fetchQuota(makeConfig({ token: 'tok-1' }));
    const gemini = result.windows.find((w) => w.name === 'Gemini (5h)')!;
    const claude = result.windows.find((w) => w.name === 'Claude+GPT (5h)')!;
    expect(gemini.remainingPct).toBe(0);
    expect(claude.remainingPct).toBe(100);
  });

  it('skips models without quotaInfo when picking pools', async () => {
    fetchSpy.mockResolvedValue(
      okResponse({
        'gemini-a': { displayName: 'Gemini A' }, // no quotaInfo
        'claude-b': model('Claude B', 0.4),
      }),
    );
    const result = await antigravityProvider.fetchQuota(makeConfig({ token: 'tok-1' }));
    expect(result.windows).toHaveLength(1);
    expect(result.windows[0]!.name).toBe('Claude+GPT (5h)');
  });

  it('returns error when API returns no models', async () => {
    fetchSpy.mockResolvedValue(okResponse({}));
    const result = await antigravityProvider.fetchQuota(makeConfig({ token: 'tok-1' }));
    expect(result.status).toBe('error');
    expect(result.error).toContain('no models');
  });

  it('returns auth_expired on 401 so token-manager can refresh + retry', async () => {
    fetchSpy.mockResolvedValue(new Response('unauthorized', { status: 401 }));
    const result = await antigravityProvider.fetchQuota(makeConfig({ token: 'dead' }));
    expect(result.status).toBe('auth_expired');
  });

  it('returns error on network failure', async () => {
    fetchSpy.mockRejectedValue(new Error('ECONNRESET'));
    const result = await antigravityProvider.fetchQuota(makeConfig({ token: 'tok-1' }));
    expect(result.status).toBe('error');
    expect(result.error).toContain('ECONNRESET');
  });

  it('falls back to config.id when email absent', async () => {
    fetchSpy.mockResolvedValue(okResponse({ 'claude-b': model('Claude B', 1) }));
    const result = await antigravityProvider.fetchQuota(makeConfig({ token: 'tok-1' }));
    expect(result.account).toBe('antigravity-main');
  });

  // Live 2026-11-25: the IDE had signed out, so its local server answered
  // "You are not logged into Antigravity" — and the channel showed only the
  // fallback's long-expired-token 401 for a day.
  it('when both paths fail, leads with the IDE path’s reason', async () => {
    localMock.fetchLocalQuotaSummary.mockRejectedValueOnce(
      new Error(
        'RetrieveUserQuotaSummary failed (HTTP 500: internal: failed to get load code assist response: ' +
          'error getting token source: You are not logged into Antigravity.)',
      ),
    );
    fetchSpy.mockResolvedValue(new Response('unauthorized', { status: 401 }));

    const result = await antigravityProvider.fetchQuota(makeConfig({ token: 'dead' }));

    // the fallback still decides the status — token-manager's refresh path is unchanged
    expect(result.status).toBe('auth_expired');
    expect(result.windows).toEqual([]);
    expect(result.error).toBe(
      'IDE: RetrieveUserQuotaSummary failed (HTTP 500: internal: failed to get load code assist response: ' +
        'error getting token source: You are not logged into Antigravity.); cloud fallback: HTTP 401',
    );
  });

  it('not_configured names why the IDE path failed too', async () => {
    localMock.fetchLocalQuotaSummary.mockRejectedValueOnce(
      new Error('no port answered like a Connect endpoint'),
    );
    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('not_configured');
    expect(result.error).toBe(
      'IDE: no port answered like a Connect endpoint; cloud fallback: no token on disk — open the IDE, or run `antigravity-usage login` once',
    );
  });

  // ── The cloud fallback's placeholder ───────────────────────────────
  //
  // Live 2026-11-25: the cloud API answered every model "100% remaining,
  // resets now + 5h" while the IDE's own buckets read Gemini 5h 74.8% and
  // Claude+GPT weekly 52.5%. The old per-model quotaInfo no longer tracks the
  // real limits — showing it would report a half-spent plan as full.

  it('isPlaceholderQuota: only the every-model-full, resets-now+5h shape', () => {
    const now = Date.UTC(2026, 10, 25, 15, 9, 54);
    const reading = (remainingFraction: number, resetInMs = 5 * 3600_000) => ({
      remainingFraction,
      resetTime: new Date(now + resetInMs).toISOString(),
    });
    expect(isPlaceholderQuota([reading(1), reading(1), reading(1)], now)).toBe(true);
    expect(isPlaceholderQuota([reading(1), reading(0.748)], now)).toBe(false); // a real reading
    expect(isPlaceholderQuota([reading(1, 4 * 3600_000)], now)).toBe(false); // a real reset time
    expect(isPlaceholderQuota([], now)).toBe(false);
    expect(isPlaceholderQuota([{ remainingFraction: 1 }], now)).toBe(false);
  });

  it('refuses the cloud API’s placeholder limits instead of showing a full plan', async () => {
    const now = Date.now();
    const placeholder = Object.fromEntries(
      ['claude-opus-4-6-thinking', 'claude-sonnet-4-6', 'gemini-3-flash'].map((id) => [
        id,
        { displayName: id, quotaInfo: { remainingFraction: 1, resetTime: new Date(now + 5 * 3600_000).toISOString() } },
      ]),
    );
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      fetchSpy.mockResolvedValue(okResponse(placeholder));
      const result = await antigravityProvider.fetchQuota(makeConfig({ token: 'tok-1' }));
      expect(result.status).toBe('error');
      expect(result.windows).toEqual([]);
      expect(result.error).toBe(
        'IDE: local IDE not running; cloud fallback: cloud API answered with placeholder limits ' +
          '(every model 100% remaining, resetting now + 5h) — not real quota',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not send a stored login that already expired — says so, and leaves the refresh path open', async () => {
    // while the IDE is down this would otherwise be one doomed 401 per poll
    const expiresAt = Date.now() - 1000;
    const result = await antigravityProvider.fetchQuota(
      makeConfig({ token: 'stale', tokenExpiresAt: String(expiresAt) }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.status).toBe('auth_expired');
    expect(result.error).toBe(
      `IDE: local IDE not running; cloud fallback: stored antigravity-usage login expired at ` +
        `${new Date(expiresAt).toISOString()} — run \`antigravity-usage login\``,
    );
  });

  it('names the IDE’s own reason when it rejects the token (IDE 2.35.1 before the fix)', async () => {
    localMock.fetchLocalQuotaSummary.mockRejectedValueOnce(
      new Error('CSRF token rejected (HTTP 401: unauthenticated: missing CSRF token)'),
    );
    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('not_configured');
    expect(result.error).toBe(
      'IDE: CSRF token rejected (HTTP 401: unauthenticated: missing CSRF token); ' +
        'cloud fallback: no token on disk — open the IDE, or run `antigravity-usage login` once',
    );
  });
});

describe('antigravityProvider (LOCAL mode)', () => {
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
    expect(fetchSpy).not.toHaveBeenCalled();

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
  });

  it('still returns quota when the cosmetic GetUserStatus call fails', async () => {
    localMock.fetchLocalQuotaSummary.mockResolvedValue([
      { group: 'Gemini Models', bucketId: 'gemini-5h', window: '5h', remainingFraction: 1 },
    ]);
    // fetchLocalUserStatus stays rejected from beforeEach
    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.account).toBe('antigravity-main');
    expect(result.windows).toHaveLength(1);
  });

  it('falls back to the Google API when local fails', async () => {
    // beforeEach already rejects local; a working Google response should win
    fetchSpy.mockResolvedValue(okResponse({ 'gemini-3-flash': model('Gemini 3 Flash', 0.5) }));
    const result = await antigravityProvider.fetchQuota(makeConfig({ token: 'tok-1' }));
    expect(result.status).toBe('ok');
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('surfaces an error envelope when local returns no quota data', async () => {
    localMock.fetchLocalQuotaSummary.mockResolvedValue([]);
    fetchSpy.mockResolvedValue(okResponse({ 'gemini-3-flash': model('Gemini 3 Flash', 1) }));
    const result = await antigravityProvider.fetchQuota(makeConfig({ token: 'tok-1' }));
    // empty local payload throws inside fetchLocal → fallback used
    expect(result.status).toBe('ok');
    expect(fetchSpy).toHaveBeenCalledOnce();
  });
});
