import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { commandcodeProvider } from '../../src/providers/commandcode.js';
import type { ProviderConfig } from '../../src/types.js';

function makeConfig(overrides?: Partial<ProviderConfig>): ProviderConfig {
  return {
    id: 'commandcode-main',
    provider: 'commandcode',
    displayName: 'Command Code',
    credentials: { apiKey: 'user_test_key' },
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

// Real response shape from https://api.commandcode.ai/alpha/billing/credits
// (GOAT plan: 5h cap 14 credits, weekly cap 35, monthly allowance 70).
// resetAt is epoch milliseconds.
const mockCreditsResponse = {
  credits: { belowThreshold: false, creditThreshold: 0, monthlyCredits: 69.99980435, purchasedCredits: 0, freeCredits: 0 },
  windowLimits: {
    limited: true,
    exceeded: null,
    fiveHour: { used: 0, cap: 14, exceeded: false, resetAt: 0 },
    weekly: { used: 0.00019565, cap: 35, exceeded: false, resetAt: 1791207431388 },
  },
  sandboxAccess: false,
  sandboxMinutes: null,
};

const mockSubscriptionsResponse = {
  success: true,
  data: {
    id: 'sub_test',
    status: 'active',
    planId: 'individual-goat',
    currentPeriodStart: '2026-09-28T13:20:32.000Z',
    currentPeriodEnd: '2026-10-28T13:20:32.000Z',
  },
};

// fetchJson hits credits first, then subscriptions (Promise.all preserves
// the literal argument order, and the adapter fetches them in that order).
function mockFetchSequence(responses: Array<Record<string, unknown> | { __status: number }>) {
  let call = 0;
  return vi.fn(() => {
    const r = responses[Math.min(call++, responses.length - 1)] as Record<string, unknown>;
    if (typeof r.__status === 'number') {
      const { __status } = r as { __status: number };
      return Promise.resolve({
        ok: false,
        status: __status,
        statusText: 'Forbidden',
        headers: { get: () => null },
        json: () => Promise.reject(new Error('no body')),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: () => Promise.resolve(r),
    });
  });
}

describe('commandcodeProvider', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetchSequence([mockCreditsResponse, mockSubscriptionsResponse]));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Basic properties ─────────────────────────────────────────────────

  it('has correct id and displayName', () => {
    expect(commandcodeProvider.id).toBe('commandcode');
    expect(commandcodeProvider.displayName).toBe('Command Code');
  });

  // ── Not configured ───────────────────────────────────────────────────

  it('returns not_configured when no apiKey is set', async () => {
    const result = await commandcodeProvider.fetchQuota(
      makeConfig({ credentials: {} }),
    );
    expect(result.status).toBe('not_configured');
    expect(result.error).toBe('No API key configured');
    expect(result.windows).toEqual([]);
  });

  // ── Successful fetch ─────────────────────────────────────────────────

  it('maps fiveHour + weekly + monthly into 3 credit-unit windows', async () => {
    const result = await commandcodeProvider.fetchQuota(makeConfig());

    expect(result.status).toBe('ok');
    expect(result.plan).toBe('goat');
    expect(result.windows).toHaveLength(3);

    const [session, weekly, monthly] = result.windows;
    expect(session!.name).toBe('session (5h)');
    expect(session!.kind).toBe('session');
    expect(session!.used).toBe(0);
    expect(session!.total).toBe(14);
    expect(session!.unit).toBe('credits');
    // resetAt=0 (live GOAT 5h response when no reset instant applies) → null
    expect(session!.resetAt).toBeNull();

    expect(weekly!.name).toBe('weekly (7d)');
    expect(weekly!.kind).toBe('week');
    expect(weekly!.total).toBe(35);
    expect(weekly!.resetAt).toBe(new Date(1791207431388).toISOString());

    // monthly: used = planCap(70) − monthlyCredits(69.99980435), resets at
    // the billing period end from subscriptions.
    expect(monthly!.name).toBe('monthly (1mo)');
    expect(monthly!.kind).toBe('month');
    expect(monthly!.used).toBeCloseTo(0.00019565, 8);
    expect(monthly!.total).toBe(70);
    expect(monthly!.resetAt).toBe('2026-10-28T13:20:32.000Z');
  });

  it('falls back to a generic plan label and skips monthly when subscriptions fails', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchSequence([mockCreditsResponse, { __status: 500 }]),
    );

    const result = await commandcodeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.plan).toBe('Command Code');
    expect(result.windows).toHaveLength(2);
    expect(result.windows.map((w) => w.name)).toEqual(['session (5h)', 'weekly (7d)']);
  });

  it('skips monthly for an unknown plan id (no cap table entry)', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchSequence([
        mockCreditsResponse,
        { ...mockSubscriptionsResponse, data: { ...mockSubscriptionsResponse.data, planId: 'enterprise-custom' } },
      ]),
    );

    const result = await commandcodeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.plan).toBe('enterprise-custom');
    expect(result.windows.map((w) => w.name)).toEqual(['session (5h)', 'weekly (7d)']);
  });

  it('keeps an explicit zero monthly balance when subscriptions fails', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchSequence([
        {
          ...mockCreditsResponse,
          credits: { ...mockCreditsResponse.credits, monthlyCredits: 0 },
        },
        { __status: 500 },
      ]),
    );

    const result = await commandcodeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.plan).toBe('Command Code');
    const monthly = result.windows.find((w) => w.name === 'monthly (1mo)');
    expect(monthly).toMatchObject({ used: 0, total: 0, remainingPct: 0 });
  });

  it('skips monthly when remaining monthlyCredits is negative', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchSequence([
        {
          ...mockCreditsResponse,
          credits: { ...mockCreditsResponse.credits, monthlyCredits: -1 },
        },
        mockSubscriptionsResponse,
      ]),
    );

    const result = await commandcodeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.windows.map((w) => w.name)).toEqual(['session (5h)', 'weekly (7d)']);
  });

  it('skips monthly when remaining monthlyCredits exceeds the tabled cap (stale table)', async () => {
    // remaining > cap means our plan table no longer matches upstream pricing
    // — a fabricated total would mislead; the window must be dropped.
    vi.stubGlobal(
      'fetch',
      mockFetchSequence([
        {
          ...mockCreditsResponse,
          credits: { ...mockCreditsResponse.credits, monthlyCredits: 90 },
        },
        mockSubscriptionsResponse,
      ]),
    );

    const result = await commandcodeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.windows.map((w) => w.name)).toEqual(['session (5h)', 'weekly (7d)']);
  });

  // ── Auth / upstream failures ─────────────────────────────────────────

  it('maps 401 on credits to auth_expired', async () => {
    vi.stubGlobal('fetch', mockFetchSequence([{ __status: 401 }, { __status: 401 }]));

    const result = await commandcodeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('auth_expired');
    expect(result.windows).toEqual([]);
  });

  // ── No honest windows ────────────────────────────────────────────────

  it('errors when no window caps are parseable', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchSequence([
        { credits: {}, windowLimits: {} },
        mockSubscriptionsResponse,
      ]),
    );

    const result = await commandcodeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toContain('no parseable usage windows');
  });

  it('errors (not empty-ok) on cap-less pay-as-you-go accounts', async () => {
    // limited:false = no rolling caps at all. An empty-ok would mark the
    // provider healthy and let the scheduler prune its history.
    vi.stubGlobal(
      'fetch',
      mockFetchSequence([
        { credits: { monthlyCredits: 0 }, windowLimits: { limited: false } },
        mockSubscriptionsResponse,
      ]),
    );

    const result = await commandcodeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toContain('pay-as-you-go');
  });

  it('errors on pay-as-you-go accounts even when stale window fields are present', async () => {
    // The limited:false flag must short-circuit before parsing — paired with
    // stale fiveHour/weekly payloads it still means "no caps".
    vi.stubGlobal(
      'fetch',
      mockFetchSequence([
        {
          ...mockCreditsResponse,
          windowLimits: { ...mockCreditsResponse.windowLimits, limited: false },
        },
        mockSubscriptionsResponse,
      ]),
    );

    const result = await commandcodeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toContain('pay-as-you-go');
  });

  // ── Missing-field honesty guards (Number(null) === 0) ────────────────

  it('drops a window whose used is null instead of reporting zero usage', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchSequence([
        {
          ...mockCreditsResponse,
          windowLimits: {
            ...mockCreditsResponse.windowLimits,
            fiveHour: { used: null, cap: 14, resetAt: 1790620631388 },
          },
        },
        mockSubscriptionsResponse,
      ]),
    );

    const result = await commandcodeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.windows.map((w) => w.name)).toEqual(['weekly (7d)', 'monthly (1mo)']);
  });

  it('skips monthly when monthlyCredits is null instead of reading it as all-spent', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchSequence([
        {
          ...mockCreditsResponse,
          credits: { ...mockCreditsResponse.credits, monthlyCredits: null },
        },
        mockSubscriptionsResponse,
      ]),
    );

    const result = await commandcodeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.windows.map((w) => w.name)).toEqual(['session (5h)', 'weekly (7d)']);
  });

  it('keeps the window but drops resetAt when the epoch is out of range', async () => {
    // A ns-scale timestamp would make toISOString() throw and fail the poll.
    vi.stubGlobal(
      'fetch',
      mockFetchSequence([
        {
          ...mockCreditsResponse,
          windowLimits: {
            ...mockCreditsResponse.windowLimits,
            fiveHour: { used: 1, cap: 14, resetAt: 1e16 },
          },
        },
        mockSubscriptionsResponse,
      ]),
    );

    const result = await commandcodeProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    const session = result.windows.find((w) => w.name === 'session (5h)');
    expect(session!.resetAt).toBeNull();
    expect(session!.used).toBe(1);
  });
});
