import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { libtvProvider } from '../../src/providers/libtv.js';
import type { ProviderConfig, QuotaWindow } from '../../src/types.js';

function makeConfig(
  credentials: Record<string, string> = { token: 'tok-test', webid: 'wid-test' },
): ProviderConfig {
  return {
    id: 'libtv-main',
    provider: 'libtv',
    displayName: 'LibTV',
    credentials,
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const POWER_URL = 'https://api2.liblib.art/api/www/member/memberPower/list';
const ACCOUNT_URL = 'https://api2.liblib.art/api/www/member/account';

// Live-verified shapes (2026-11): a 至尊版VIP membership plus gift credits.
// Timestamps are epoch SECONDS; nextResetTime is 2026-12-17 00:00 Beijing.
const powerList = {
  code: 0,
  msg: '',
  data: {
    list: [
      {
        memberId: 1,
        packageId: 283,
        packageName: '至尊版VIP-92000积分 12个月',
        accountLevel: 7,
        subLevel: null,
        ownerType: 1,
        memberCycle: 2,
        memberStartTime: 1794746972,
        memberEndTime: 1834934399,
        currentPower: {
          powerAccountId: 2,
          total: 92000,
          balance: 92000,
          effectTime: 1794746972,
          expireTime: 1797436799,
          nextResetTime: 1797436800,
          nextPower: 92000,
        },
        nextPowers: [{ resetTime: 1797436800, periodIndex: 1, source: 'CALCULATED' }],
      },
    ],
  },
};
const account = {
  code: 0,
  msg: '',
  data: {
    name: '至尊版VIP-92000积分 12个月',
    accountLevel: 7,
    subLevel: 3,
    accountLevelName: '至尊版VIP',
    startTime: '2026-11-15',
    endTime: '2028-02-23',
    effective: true,
    // usablePower = totalPower - usedPower = every pool: membership 92000 + free 42639
    attr: {
      powerQuotaLimit: null,
      powerQuotaUsed: null,
      usedPower: 24381,
      rechargeUsablePower: 0,
      freeUsablePower: 42639,
      totalPower: 159020,
      libtvTotalPower: 0,
      libtvUsablePower: 0,
      usablePower: 134639,
    },
    expiredDays: 0,
    member: true,
  },
};

const grantOf = (currentPower: Record<string, unknown> | null) =>
  jsonResponse(200, {
    code: 0,
    msg: '',
    data: { list: [{ packageName: '至尊版VIP-92000积分 12个月', currentPower }] },
  });
const accountWith = (data: Record<string, unknown>) =>
  jsonResponse(200, { code: 0, data, msg: '' });
// A dead token never changes the HTTP status — the envelope says 401 instead.
// A factory: a Response body can be read once, and each case needs its own.
const notLoggedIn = () => jsonResponse(200, { code: 401, msg: '未登录', data: null });

describe('libtvProvider', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mockApi(overrides: { power?: Response | Error; account?: Response | Error } = {}) {
    fetchSpy.mockImplementation(async (url: string) => {
      const hit = url === POWER_URL ? overrides.power : url === ACCOUNT_URL ? overrides.account : undefined;
      if (hit instanceof Error) throw hit;
      if (hit) return hit;
      return jsonResponse(200, url === POWER_URL ? powerList : account);
    });
  }

  const fetchWindows = async (
    overrides: Parameters<typeof mockApi>[0] = {},
    config = makeConfig(),
  ): Promise<QuotaWindow[]> => {
    mockApi(overrides);
    const quota = await libtvProvider.fetchQuota(config);
    expect(quota.status).toBe('ok');
    return quota.windows;
  };

  it('has the libtv id and floors polling at 1 min', () => {
    expect(libtvProvider.id).toBe('libtv');
    expect(libtvProvider.displayName).toBe('LibTV');
    expect(libtvProvider.minPollIntervalMs).toBe(60_000);
  });

  it('maps the live shapes into the grant, the gift pool and an account-wide balance', async () => {
    mockApi();
    const quota = await libtvProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('ok');
    expect(quota.plan).toBe('至尊版VIP');
    expect(quota.windows).toEqual([
      {
        name: 'member credits (1mo)',
        kind: 'month',
        used: 0,
        total: 92000,
        unit: 'credits',
        remaining: 92000,
        remainingPct: 100,
        resetAt: '2026-12-16T16:00:00.000Z',
        unlimited: false,
      },
      {
        // everything outside the grant: 159020 − 92000 = 67020, of which 42639 is left
        name: 'gift credits',
        kind: 'unknown',
        used: 24381,
        total: 67020,
        unit: 'credits',
        remaining: 42639,
        remainingPct: (42639 / 67020) * 100,
        resetAt: null,
        unlimited: false,
      },
      {
        name: 'balance (credits)',
        kind: 'balance',
        used: 0,
        total: 134639,
        unit: 'credits',
        remaining: 134639,
        remainingPct: 100,
        resetAt: null,
        unlimited: false,
      },
    ]);
  });

  // ── The pool that actually moves ────────────────────────────────────
  //
  // Live 2026-11-26: 356 credits of generation came out of freeUsablePower
  // and left the grant untouched at 92000. A bar on the grant alone read
  // "0% used" all day while credits were being spent.

  const attrWith = (attr: Record<string, unknown>) => ({
    name: '至尊版VIP-92000积分 12个月',
    accountLevelName: '至尊版VIP',
    effective: true,
    attr,
  });

  it('spending shows on the gift bar while the grant stays untouched', async () => {
    const windows = await fetchWindows({
      account: accountWith(
        attrWith({
          usedPower: 24737,
          rechargeUsablePower: 0,
          freeUsablePower: 42283,
          totalPower: 159020,
          usablePower: 134283,
        }),
      ),
    });
    const byName = Object.fromEntries(windows.map((w) => [w.name, w]));
    expect(byName['member credits (1mo)'].used).toBe(0);
    expect(byName['gift credits'].used).toBe(24737);
    expect(byName['gift credits'].remaining).toBe(42283);
    expect(byName['balance (credits)'].total).toBe(134283);
  });

  it('never shows more gift credits left than the pool holds', async () => {
    const windows = await fetchWindows({
      account: accountWith(attrWith({ totalPower: 159020, freeUsablePower: 70000, rechargeUsablePower: 0 })),
    });
    const gift = windows.find((w) => w.name === 'gift credits')!;
    expect(gift.total).toBe(67020);
    expect(gift.used).toBe(0);
    expect(gift.remainingPct).toBe(100);
  });

  it('drops the gift window rather than guessing when recharge credits are in play', async () => {
    // a recharged pool has no known cap, so "everything outside the grant" is no longer the gift pool
    const windows = await fetchWindows({
      account: accountWith(attrWith({ totalPower: 200000, freeUsablePower: 42283, rechargeUsablePower: 20000, usablePower: 134283 })),
    });
    expect(windows.map((w) => w.name)).toEqual(['member credits (1mo)', 'balance (credits)']);
  });

  it('no gift window when there is nothing outside the grant', async () => {
    const windows = await fetchWindows({
      account: accountWith(attrWith({ totalPower: 92000, freeUsablePower: 0, rechargeUsablePower: 0, usablePower: 92000 })),
    });
    expect(windows.map((w) => w.name)).toEqual(['member credits (1mo)', 'balance (credits)']);
  });

  it('no gift window when the account carries no pool figures to derive it from', async () => {
    // a missing figure must not read as an empty pool, nor as a full one
    const windows = await fetchWindows({ account: accountWith(attrWith({ usablePower: 134639 })) });
    expect(windows.map((w) => w.name)).toEqual(['member credits (1mo)', 'balance (credits)']);
  });

  it('sends the stored login as the token header to both member endpoints', async () => {
    mockApi();
    await libtvProvider.fetchQuota(makeConfig());

    const calls = fetchSpy.mock.calls as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => url).sort()).toEqual([ACCOUNT_URL, POWER_URL].sort());
    for (const [, init] of calls) {
      const headers = init.headers as Record<string, string>;
      expect(headers.token).toBe('tok-test');
      expect(headers.webid).toBe('wid-test');
      expect(headers.Authorization).toBeUndefined();
    }
  });

  it('works without a webid — the token alone is accepted', async () => {
    mockApi();
    const quota = await libtvProvider.fetchQuota(makeConfig({ token: 'tok-test' }));
    expect(quota.status).toBe('ok');
    const headers = (fetchSpy.mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(headers.token).toBe('tok-test');
    expect(headers.webid).toBeUndefined();
  });

  it('reports the spent share of the grant as used', async () => {
    const [w] = await fetchWindows({
      power: grantOf({ total: 92000, balance: 46000, expireTime: 1797436799, nextResetTime: 1797436800 }),
    });
    expect(w!.used).toBe(46000);
    expect(w!.remaining).toBe(46000);
    expect(w!.remainingPct).toBe(50);
  });

  it('reads a dead token from the envelope: 200 + code 401 is auth_expired', async () => {
    mockApi({ power: notLoggedIn(), account: notLoggedIn() });
    const quota = await libtvProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('auth_expired');
    expect(quota.windows).toEqual([]);
    expect(quota.error).toContain('libtv login web');
  });

  it('auth death on one call outranks whatever the other call answered', async () => {
    // the sibling failing for another reason…
    mockApi({ power: notLoggedIn(), account: jsonResponse(200, { code: 500, msg: '服务异常' }) });
    expect((await libtvProvider.fetchQuota(makeConfig())).status).toBe('auth_expired');
    // …and the sibling succeeding: a half reading must not pass as ok
    fetchSpy.mockClear();
    mockApi({ power: notLoggedIn() });
    const quota = await libtvProvider.fetchQuota(makeConfig());
    expect(quota.status).toBe('auth_expired');
    expect(quota.windows).toEqual([]);
  });

  it('maps a business error code to error and keeps the API message', async () => {
    mockApi({ account: jsonResponse(200, { code: 500, msg: '服务异常，请稍后重试', data: null }) });
    const quota = await libtvProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('error');
    expect(quota.error).toContain('500');
    expect(quota.error).toContain('服务异常，请稍后重试');
  });

  it('HTTP 401 → auth_expired; a dropped connection → error', async () => {
    mockApi({ power: jsonResponse(401, { code: 401 }), account: jsonResponse(401, { code: 401 }) });
    expect((await libtvProvider.fetchQuota(makeConfig())).status).toBe('auth_expired');

    const drop = new TypeError('fetch failed');
    mockApi({ power: drop, account: drop });
    // base.fetchJson retries ECONNRESET-class failures only; a bare TypeError is final
    const quota = await libtvProvider.fetchQuota(makeConfig());
    expect(quota.status).toBe('error');
    expect(quota.error).toContain('fetch failed');
  });

  it('fails the whole poll when either call fails — never half a reading', async () => {
    // the period window is intact here, but its account-wide sibling is not
    mockApi({ account: jsonResponse(200, { code: 500, msg: '服务异常，请稍后重试', data: null }) });
    const quota = await libtvProvider.fetchQuota(makeConfig());
    expect(quota.status).toBe('error');
    expect(quota.windows).toEqual([]);

    fetchSpy.mockClear();
    mockApi({ power: jsonResponse(200, { code: 500, msg: 'packageType不能为空', data: null }) });
    expect((await libtvProvider.fetchQuota(makeConfig())).status).toBe('error');
  });

  it('a non-member account: no period window, the usable total as balance', async () => {
    const windows = await fetchWindows({
      power: jsonResponse(200, { code: 0, msg: '', data: { list: [] } }),
      account: accountWith({ accountLevelName: '免费用户', member: false, attr: { usablePower: 0 } }),
    });
    // a reported 0 is a real empty account, not a missing figure
    expect(windows).toEqual([
      {
        name: 'balance (credits)',
        kind: 'balance',
        used: 0,
        total: 0,
        unit: 'credits',
        remaining: 0,
        remainingPct: 0,
        resetAt: null,
        unlimited: false,
      },
    ]);
  });

  it('errors instead of an empty ok when nothing is parseable', async () => {
    mockApi({
      power: jsonResponse(200, { code: 0, msg: '', data: { list: [] } }),
      account: accountWith({ accountLevelName: '免费用户', attr: {} }),
    });
    const quota = await libtvProvider.fetchQuota(makeConfig());
    expect(quota.status).toBe('error');
    expect(quota.windows).toEqual([]);
  });

  it('skips unparseable figures instead of reading them as 0', async () => {
    const windows = await fetchWindows({
      power: jsonResponse(200, {
        code: 0,
        msg: '',
        data: {
          list: [
            // Number(null) === 0 — a missing total must not read as an exhausted grant
            { packageName: 'a', currentPower: { total: null, balance: 92000, nextResetTime: 1797436800 } },
            { packageName: 'b', currentPower: { total: '1000', balance: 0, nextResetTime: 1797436800 } },
            { packageName: 'c', currentPower: { total: 1000, balance: 250, nextResetTime: 1797436800 } },
          ],
        },
      }),
      account: accountWith({ accountLevelName: '至尊版VIP', attr: { usablePower: null } }),
    });
    expect(windows).toEqual([
      {
        name: 'member credits (1mo)',
        kind: 'month',
        used: 750,
        total: 1000,
        unit: 'credits',
        remaining: 250,
        remainingPct: 25,
        resetAt: '2026-12-16T16:00:00.000Z',
        unlimited: false,
      },
    ]);
  });

  it('skips a package without a current grant; active packages get distinct names', async () => {
    const windows = await fetchWindows({
      power: jsonResponse(200, {
        code: 0,
        msg: '',
        data: {
          list: [
            { packageName: 'pending', currentPower: null },
            { packageName: 'first', currentPower: { total: 92000, balance: 92000, nextResetTime: 1797436800 } },
            { packageName: 'second', currentPower: { total: 1000, balance: 400, nextResetTime: 1800115200 } },
          ],
        },
      }),
    });
    // window names key the snapshot history — a collision would interleave two grants
    expect(windows.filter((w) => w.kind === 'month').map((w) => w.name)).toEqual([
      'member credits (1mo)',
      'member credits (1mo) #2',
    ]);
  });

  it('a pool above the grant reads as unused, never negative usage', async () => {
    const [w] = await fetchWindows({
      power: grantOf({ total: 1000, balance: 1500, nextResetTime: 1797436800 }),
    });
    expect(w!.used).toBe(0);
    expect(w!.total).toBe(1500);
    expect(w!.remaining).toBe(1500);
    expect(w!.remainingPct).toBe(100);
  });

  it('resetAt falls back to the period end, then to null', async () => {
    const [endOnly] = await fetchWindows({
      power: grantOf({ total: 1000, balance: 1000, expireTime: 1797436799 }),
    });
    expect(endOnly!.resetAt).toBe('2026-12-16T15:59:59.000Z');

    const [none] = await fetchWindows({ power: grantOf({ total: 1000, balance: 1000 }) });
    expect(none!.resetAt).toBeNull();

    const [garbage] = await fetchWindows({
      power: grantOf({ total: 1000, balance: 1000, nextResetTime: 'soon', expireTime: -1 }),
    });
    expect(garbage!.resetAt).toBeNull();
  });

  it('plan label: tier name, then account name, then package name, then LibTV', async () => {
    const planOf = async (overrides: Parameters<typeof mockApi>[0]): Promise<string | undefined> => {
      mockApi(overrides);
      return (await libtvProvider.fetchQuota(makeConfig())).plan;
    };
    expect(await planOf({})).toBe('至尊版VIP');
    expect(
      await planOf({ account: accountWith({ accountLevelName: '  ', name: '至尊版VIP-92000积分 12个月', attr: {} }) }),
    ).toBe('至尊版VIP-92000积分 12个月');
    expect(await planOf({ account: accountWith({ accountLevelName: null, attr: {} }) })).toBe(
      '至尊版VIP-92000积分 12个月',
    );
    expect(
      await planOf({
        power: jsonResponse(200, { code: 0, data: { list: [{ packageName: '   ' }] } }),
        account: accountWith({ attr: { usablePower: 5 } }),
      }),
    ).toBe('LibTV');
  });

  it('not_configured without a login', async () => {
    mockApi();
    const quota = await libtvProvider.fetchQuota(makeConfig({}));
    expect(quota.status).toBe('not_configured');
    expect(quota.error).toContain('libtv login web');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
