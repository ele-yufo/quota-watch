import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  autodlProvider,
  parseAutoDlBalance,
  formatAutoDlPlan,
} from '../../src/providers/autodl.js';
import type { ProviderConfig } from '../../src/types.js';

function makeConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'autodl-main',
    provider: 'autodl',
    displayName: 'AutoDL',
    credentials: { apiKey: 'raw_autodl_token_123' },
    enabled: true,
    createdAt: '2026-12-14T00:00:00Z',
    updatedAt: '2026-12-14T00:00:00Z',
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('autodl helpers', () => {
  it('converts milli-yuan assets to CNY and never treats id/uid as money', () => {
    const res = parseAutoDlBalance({
      code: 'Success',
      data: {
        assets: 1091260,
        blocked_asset: 0,
        accumulate: 9408740,
        voucher_balance: 0,
        total_recharge_asset: 10500000,
      },
      msg: '',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.windows).toHaveLength(1);
    expect(res.windows[0]).toMatchObject({
      name: 'balance (CNY)',
      kind: 'balance',
      used: 0,
      total: 1091.26,
      unit: 'cny',
      remaining: 1091.26,
      remainingPct: 100,
      resetAt: null,
    });
  });

  it('includes voucher (CNY) only when voucher_balance > 0 and clamps negative assets to 0', () => {
    const withVoucher = parseAutoDlBalance({
      code: 'Success',
      data: { assets: 0, voucher_balance: 50000 },
    });
    expect(withVoucher.ok).toBe(true);
    if (withVoucher.ok) {
      expect(withVoucher.windows).toHaveLength(2);
      expect(withVoucher.windows[0]).toMatchObject({
        name: 'balance (CNY)',
        remaining: 0,
        remainingPct: 0,
      });
      expect(withVoucher.windows[1]).toMatchObject({
        name: 'voucher (CNY)',
        remaining: 50,
        unit: 'cny',
        remainingPct: 100,
      });
    }

    const negative = parseAutoDlBalance({ code: 'Success', data: { assets: -5000 } });
    expect(negative.ok).toBe(true);
    if (negative.ok) {
      expect(negative.windows[0]!.remaining).toBe(0);
      expect(negative.windows[0]!.remainingPct).toBe(0);
    }
  });

  it('classifies AuthorizeFailed (HTTP 200 envelope) as auth_expired', () => {
    const res = parseAutoDlBalance({
      code: 'AuthorizeFailed',
      data: null,
      msg: '登录超时，请重新登录; 登录失败，请重试',
    });
    expect(res).toMatchObject({ ok: false, status: 'auth_expired' });
  });

  it('derives running GPU badge from instance list and ignores shutdown instances', () => {
    expect(formatAutoDlPlan(null)).toBe('PAYG');
    expect(
      formatAutoDlPlan({
        code: 'Success',
        data: { list: [{ status: 'shutdown', payg_price: 1880 }] },
      }),
    ).toBe('PAYG');
    expect(
      formatAutoDlPlan({
        code: 'Success',
        data: {
          list: [
            { status: 'running', payg_price: 1880 },
            { status: 'starting', payg_price: 2500 },
            { status: 'shutdown', payg_price: 9999 },
          ],
        },
      }),
    ).toBe('2× · ¥4.38/hr');
    expect(
      formatAutoDlPlan({
        code: 'Success',
        data: { list: [{ status: 'running' }] },
      }),
    ).toBe('1 active');
  });
});

describe('autodlProvider.fetchQuota', () => {
  it('returns not_configured when token is missing', async () => {
    const res = await autodlProvider.fetchQuota(makeConfig({ credentials: {} }));
    expect(res.status).toBe('not_configured');
    expect(res.windows).toEqual([]);
  });

  it('sends raw Authorization header (no Bearer prefix) and returns balance + active plan badge', async () => {
    const fetchSpy = vi.fn(async (url: string) => {
      if (url.endsWith('/wallet/balance')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers(),
          json: async () => ({
            code: 'Success',
            data: { id: 35540, uid: 35540, assets: 1091260, voucher_balance: 0 },
            msg: '',
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({
          code: 'Success',
          data: { list: [{ status: 'running', payg_price: 1880 }] },
          msg: '',
        }),
      };
    });
    vi.stubGlobal('fetch', fetchSpy);

    const res = await autodlProvider.fetchQuota(makeConfig());
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const [balUrl, balInit] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(balUrl).toBe('https://api.autodl.com/api/v1/dev/wallet/balance');
    expect(balInit.method).toBe('POST');
    expect((balInit.headers as Record<string, string>).Authorization).toBe('raw_autodl_token_123');

    expect(res.status).toBe('ok');
    expect(res.plan).toBe('1× · ¥1.88/hr');
    expect(res.windows).toHaveLength(1);
    expect(res.windows[0]).toMatchObject({
      name: 'balance (CNY)',
      kind: 'balance',
      remaining: 1091.26,
      unit: 'cny',
    });
  });

  it('falls back to PAYG when instance list fails while balance succeeds', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/wallet/balance')) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers(),
            json: async () => ({ code: 'Success', data: { assets: 500000 }, msg: '' }),
          };
        }
        return {
          ok: false,
          status: 500,
          statusText: 'Internal Server Error',
          headers: new Headers(),
          json: async () => ({}),
        };
      }),
    );

    const res = await autodlProvider.fetchQuota(makeConfig());
    expect(res.status).toBe('ok');
    expect(res.plan).toBe('PAYG');
    expect(res.windows[0]!.remaining).toBe(500);
  });

  it('maps HTTP 200 AuthorizeFailed and HTTP 401/403 to auth_expired, HTTP 429 to rate_limited', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => ({ code: 'AuthorizeFailed', data: null, msg: '登录超时' }),
      })),
    );
    expect((await autodlProvider.fetchQuota(makeConfig())).status).toBe('auth_expired');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: new Headers(),
        json: async () => ({}),
      })),
    );
    expect((await autodlProvider.fetchQuota(makeConfig())).status).toBe('auth_expired');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: new Headers({ 'retry-after': '60' }),
        json: async () => ({}),
      })),
    );
    const rl = await autodlProvider.fetchQuota(makeConfig());
    expect(rl.status).toBe('rate_limited');
    expect(rl.retryAt).not.toBeNull();
  });
});
