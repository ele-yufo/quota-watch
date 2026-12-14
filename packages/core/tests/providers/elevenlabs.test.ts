import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  elevenlabsProvider,
  buildElevenLabsWindows,
  formatElevenLabsPlan,
  unixSecToIso,
} from '../../src/providers/elevenlabs.js';
import type { ProviderConfig } from '../../src/types.js';

function makeConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'elevenlabs-main',
    provider: 'elevenlabs',
    displayName: 'ElevenLabs',
    credentials: { apiKey: 'sk_test_elevenlabs' },
    enabled: true,
    createdAt: '2026-12-14T00:00:00Z',
    updatedAt: '2026-12-14T00:00:00Z',
    ...overrides,
  };
}

function mockFetchJson(body: unknown, status = 200, headers: Record<string, string> = {}) {
  const fn = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers(headers),
    json: async () => body,
  }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('elevenlabs helpers', () => {
  it('converts Unix seconds (and ms) to ISO-8601 safely', () => {
    expect(unixSecToIso(1799857385)).toBe('2027-01-13T16:23:05.000Z');
    expect(unixSecToIso(1799857385000)).toBe('2027-01-13T16:23:05.000Z');
    expect(unixSecToIso(null)).toBeNull();
    expect(unixSecToIso(0)).toBeNull();
    expect(unixSecToIso(-10)).toBeNull();
    expect(unixSecToIso('1799857385')).toBeNull();
  });

  it('formats tier slugs into clean plan names', () => {
    expect(formatElevenLabsPlan('creator')).toBe('Creator');
    expect(formatElevenLabsPlan('growing_business')).toBe('Growing Business');
    expect(formatElevenLabsPlan('')).toBe('ElevenLabs');
    expect(formatElevenLabsPlan(undefined)).toBe('ElevenLabs');
  });

  it('clamps overage usage cleanly and handles zero limit or annual refresh', () => {
    const over = buildElevenLabsWindows({
      character_count: 150000,
      character_limit: 131000,
      next_character_count_reset_unix: 1799857385,
      character_refresh_period: 'monthly_period',
    });
    expect(over).toHaveLength(2);
    expect(over![0]).toMatchObject({
      name: 'credits (1mo)',
      kind: 'month',
      used: 150000,
      total: 131000,
      remaining: 0,
      remainingPct: 0,
      resetAt: '2027-01-13T16:23:05.000Z',
    });
    expect(over![1]).toMatchObject({
      name: 'balance (credits)',
      kind: 'balance',
      remaining: 0,
      remainingPct: 0,
    });

    const annual = buildElevenLabsWindows({
      character_count: 1000,
      character_limit: 100000,
      character_refresh_period: 'annual_period',
    });
    expect(annual![0]).toMatchObject({
      name: 'credits (1yr)',
      kind: 'unknown',
      resetAt: null,
    });

    const zeroCap = buildElevenLabsWindows({
      character_count: 0,
      character_limit: 0,
    });
    expect(zeroCap).toHaveLength(1);
    expect(zeroCap![0]).toMatchObject({
      name: 'balance (credits)',
      kind: 'balance',
      remaining: 0,
      remainingPct: 0,
    });
  });
});

describe('elevenlabsProvider.fetchQuota', () => {
  it('returns not_configured when apiKey is missing', async () => {
    const res = await elevenlabsProvider.fetchQuota(makeConfig({ credentials: {} }));
    expect(res.status).toBe('not_configured');
    expect(res.windows).toEqual([]);
  });

  it('fetches /v1/user/subscription with xi-api-key and parses credits + reset timestamp', async () => {
    const fetchSpy = mockFetchJson({
      tier: 'creator',
      character_count: 14122,
      character_limit: 131000,
      next_character_count_reset_unix: 1799857385,
      billing_period: 'annual_period',
      character_refresh_period: 'monthly_period',
      status: 'active',
    });

    const res = await elevenlabsProvider.fetchQuota(makeConfig());
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.elevenlabs.io/v1/user/subscription');
    expect((init.headers as Record<string, string>)['xi-api-key']).toBe('sk_test_elevenlabs');

    expect(res.status).toBe('ok');
    expect(res.plan).toBe('Creator');
    expect(res.windows).toHaveLength(2);
    expect(res.windows[0]).toMatchObject({
      name: 'credits (1mo)',
      kind: 'month',
      used: 14122,
      total: 131000,
      unit: 'credits',
      remaining: 116878,
      resetAt: '2027-01-13T16:23:05.000Z',
    });
    expect(res.windows[0]!.remainingPct).toBeCloseTo((116878 / 131000) * 100, 4);
    expect(res.windows[1]).toMatchObject({
      name: 'balance (credits)',
      kind: 'balance',
      used: 0,
      total: 116878,
      unit: 'credits',
      remaining: 116878,
      remainingPct: 100,
      resetAt: null,
    });
  });

  it('maps HTTP 401 and 403 to auth_expired', async () => {
    mockFetchJson({ detail: { status: 'invalid_api_key' } }, 401);
    expect((await elevenlabsProvider.fetchQuota(makeConfig())).status).toBe('auth_expired');

    mockFetchJson({ detail: { status: 'missing_permissions' } }, 403);
    expect((await elevenlabsProvider.fetchQuota(makeConfig())).status).toBe('auth_expired');
  });

  it('maps HTTP 429 to rate_limited with retryAt when Retry-After is present', async () => {
    mockFetchJson({ detail: 'too many requests' }, 429, { 'retry-after': '120' });
    const res = await elevenlabsProvider.fetchQuota(makeConfig());
    expect(res.status).toBe('rate_limited');
    expect(res.retryAt).not.toBeNull();
  });

  it('returns error when character_count or character_limit is missing', async () => {
    mockFetchJson({ tier: 'creator' }, 200);
    const res = await elevenlabsProvider.fetchQuota(makeConfig());
    expect(res.status).toBe('error');
    expect(res.error).toContain('character_count');
  });
});
