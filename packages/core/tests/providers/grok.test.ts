import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { grokProvider } from '../../src/providers/grok.js';
import type { ProviderConfig } from '../../src/types.js';

function makeConfig(overrides?: Partial<ProviderConfig>): ProviderConfig {
  return {
    id: 'grok-main',
    provider: 'grok',
    displayName: 'Grok',
    credentials: { token: 'xai-test-token' },
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

// cli-chat-proxy.grok.com /v1/billing?format=credits — real response shape,
// live 2026-09 (unified-credits account, weekly period).
const mockCreditsResponse = {
  config: {
    currentPeriod: {
      type: 'USAGE_PERIOD_TYPE_WEEKLY',
      start: '2026-08-25T19:32:00.160668+00:00',
      end: '2026-09-01T19:32:00.160668+00:00',
    },
    creditUsagePercent: 42.5,
    onDemandCap: { val: 0 },
    onDemandUsed: { val: 0 },
    productUsage: [
      { product: 'GrokBuild', usagePercent: 99.0 },
      { product: 'GrokChat', usagePercent: 1.0 },
    ],
    isUnifiedBillingUser: true,
    prepaidBalance: { val: 0 },
    billingPeriodStart: '2026-08-25T19:32:00.160668+00:00',
    billingPeriodEnd: '2026-09-01T19:32:00.160668+00:00',
  },
};

// Legacy bare-/v1/billing shape.
const mockLegacyResponse = {
  config: {
    monthlyLimit: { val: 500 },
    used: { val: 431 },
    onDemandCap: { val: 0 },
    billingPeriodStart: '2026-08-01T00:00:00+00:00',
    billingPeriodEnd: '2026-09-01T00:00:00+00:00',
    history: [],
  },
};

// Live 2026-09-09: unified-billing accounts no longer get creditUsagePercent
// on ?format=credits — this shape must fall through to the legacy URL.
const mockCreditsNoPercentResponse = {
  config: {
    currentPeriod: {
      type: 'USAGE_PERIOD_TYPE_WEEKLY',
      start: '2026-09-08T19:32:00.160668+00:00',
      end: '2026-09-15T19:32:00.160668+00:00',
    },
    onDemandCap: { val: 0 },
    onDemandUsed: { val: 0 },
    isUnifiedBillingUser: true,
    prepaidBalance: { val: 0 },
    topUpMethod: 'TOP_UP_METHOD_SAVED_PAYMENT_METHOD',
    billingPeriodStart: '2026-09-08T19:32:00.160668+00:00',
    billingPeriodEnd: '2026-09-15T19:32:00.160668+00:00',
  },
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('grokProvider', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  /** Answer per URL: credits view vs bare legacy billing. */
  function mockBillingByUrl(credits: unknown, legacy: unknown): void {
    fetchSpy.mockImplementation(async (url: string) =>
      String(url).includes('format=credits')
        ? jsonResponse(200, credits)
        : jsonResponse(200, legacy),
    );
  }

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps the credits shape: weekly period, used% and reset from currentPeriod', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(200, mockCreditsResponse));
    const quota = await grokProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('ok');
    expect(quota.windows).toHaveLength(1);
    const w = quota.windows[0]!;
    expect(w.name).toBe('weekly (7d)');
    expect(w.kind).toBe('week');
    expect(w.unit).toBe('percent');
    expect(w.used).toBe(42.5);
    expect(w.remainingPct).toBe(57.5);
    expect(w.resetAt).toBe('2026-09-01T19:32:00.160668+00:00');
  });

  it('maps monthly and daily period types to their kinds', async () => {
    for (const [type, kind] of [
      ['USAGE_PERIOD_TYPE_MONTHLY', 'month'],
      ['USAGE_PERIOD_TYPE_DAILY', 'day'],
    ] as const) {
      fetchSpy.mockResolvedValue(
        jsonResponse(200, {
          config: { currentPeriod: { type, end: '2026-09-01T00:00:00+00:00' }, creditUsagePercent: 10 },
        }),
      );
      const quota = await grokProvider.fetchQuota(makeConfig());
      expect(quota.windows[0]!.kind).toBe(kind);
    }
  });

  it('keeps an unknown period type instead of guessing a span', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(200, {
        config: { currentPeriod: { type: 'USAGE_PERIOD_TYPE_UNSPECIFIED' }, creditUsagePercent: 10 },
      }),
    );
    const quota = await grokProvider.fetchQuota(makeConfig());
    const w = quota.windows[0]!;
    expect(w.kind).toBe('unknown');
    expect(w.resetAt).toBeNull();
  });

  it('calls the credits wire format with the bearer token', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(200, mockCreditsResponse));
    await grokProvider.fetchQuota(makeConfig());

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://cli-chat-proxy.grok.com/v1/billing?format=credits');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer xai-test-token');
  });

  it('reads an omitted creditUsagePercent as 0% used (live 2026-10-21 contract)', async () => {
    // live 2026-10-21: the post-reset window carries currentPeriod with NO
    // percent field, while the same field read 67/100 mid-use and 100 while
    // exhausted — omission means 0 used. The 2026-09 "no window" reading is
    // disproven: it froze the dashboard on a stale exhausted row for a whole
    // window cycle.
    fetchSpy.mockResolvedValue(jsonResponse(200, mockCreditsNoPercentResponse));
    const quota = await grokProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('ok');
    expect(quota.windows).toHaveLength(1);
    const w = quota.windows[0]!;
    expect(w).toMatchObject({
      used: 0,
      total: 100,
      unit: 'percent',
      remainingPct: 100,
      resetAt: '2026-09-15T19:32:00.160668+00:00',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('maps an explicit 100% exhausted credits response to a 0%-remaining window', async () => {
    // exhausted state DOES carry the percent field (live 2026-10: 100 read
    // through creditUsagePercent all week until the 10-20 reset).
    fetchSpy.mockResolvedValue(jsonResponse(200, {
      config: {
        ...mockCreditsNoPercentResponse.config,
        creditUsagePercent: 100,
      },
    }));
    const quota = await grokProvider.fetchQuota(makeConfig());
    expect(quota.status).toBe('ok');
    expect(quota.windows[0]).toMatchObject({ used: 100, remainingPct: 0 });
  });

  it('tracks a full window cycle: exhausted 100% → reset with omitted field → fresh 0/100', async () => {
    // Pins the 2026-10 stale-row incident end to end: the omitted-field reset
    // must produce a NEW 0/100 window, not freeze on the previous reading.
    fetchSpy.mockResolvedValue(jsonResponse(200, {
      config: { ...mockCreditsNoPercentResponse.config, creditUsagePercent: 100 },
    }));
    expect((await grokProvider.fetchQuota(makeConfig())).windows[0]!.used).toBe(100);

    fetchSpy.mockResolvedValue(jsonResponse(200, mockCreditsNoPercentResponse));
    const fresh = await grokProvider.fetchQuota(makeConfig());
    expect(fresh.windows[0]).toMatchObject({ used: 0, remainingPct: 100 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('parses the legacy shape straight off the credits response without a second request', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(200, mockLegacyResponse));
    const quota = await grokProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('ok');
    const w = quota.windows[0]!;
    expect(w.kind).toBe('month');
    expect(w.used).toBe(431);
    expect(w.total).toBe(500);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('surfaces a legacy re-fetch network failure instead of a shape mismatch', async () => {
    // credits view without currentPeriod → the legacy URL re-fetch happens
    fetchSpy.mockImplementation(async (url: string) => {
      if (String(url).includes('format=credits')) return jsonResponse(200, { config: {} });
      throw new Error('ETIMEDOUT');
    });
    const quota = await grokProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('error');
    expect(quota.error).toContain('ETIMEDOUT');
  });

  it('legacy fallback: over-limit (blocked) reads 0% remaining, never negative', async () => {
    // live-observed blocked account: monthlyLimit 0, used 431, chat 403s
    mockBillingByUrl({ config: {} }, {
      config: { monthlyLimit: { val: 0 }, used: { val: 431 }, billingPeriodEnd: '2026-09-01T00:00:00+00:00' },
    });
    const quota = await grokProvider.fetchQuota(makeConfig());

    const w = quota.windows[0]!;
    expect(w.total).toBe(431);
    expect(w.remaining).toBe(0);
    expect(w.remainingPct).toBe(0);
  });

  it('returns not_configured without a token', async () => {
    const quota = await grokProvider.fetchQuota(makeConfig({ credentials: {} }));
    expect(quota.status).toBe('not_configured');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('maps 401 to auth_expired so the token manager refreshes', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(401, { error: 'unauthorized' }));
    const quota = await grokProvider.fetchQuota(makeConfig());
    expect(quota.status).toBe('auth_expired');
  });

  it('maps 403 to error, NOT auth_expired — refreshing cannot fix entitlement 403s', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(403, { code: 7, message: 'OAuth2 token users' }));
    const quota = await grokProvider.fetchQuota(makeConfig());
    expect(quota.status).toBe('error');
  });

  it('errors when neither response shape matches', async () => {
    mockBillingByUrl({ config: {} }, { config: {} });
    const quota = await grokProvider.fetchQuota(makeConfig());
    expect(quota.status).toBe('error');
    expect(quota.error).toContain('neither');
  });

  it('maps network failure to error without a status', async () => {
    fetchSpy.mockRejectedValue(new Error('ECONNREFUSED'));
    const quota = await grokProvider.fetchQuota(makeConfig());
    expect(quota.status).toBe('error');
    expect(quota.error).toContain('ECONNREFUSED');
  });
});
