import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  opencodeGoProvider,
  resolveOpenCodeGoCredentials,
  _internals,
} from '../../src/providers/opencode-go.js';
import type { ProviderConfig } from '../../src/types.js';

const CREDS = { workspaceId: 'wrk_test123', authCookie: 'Fe26.2**testcookie' };

function makeConfig(credentials: Record<string, string> = CREDS): ProviderConfig {
  return {
    id: 'opencode-main',
    provider: 'opencode-go',
    displayName: 'OpenCode Go',
    credentials,
    enabled: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

/** Real-world shaped SolidJS hydration blob (strategy A). */
const HYDRATION_HTML = `
<html><body><script>
window.$R=[];data:{rollingUsage:$R[12]={usagePercent:0,resetInSec:18000,foo:1},
weeklyUsage:$R[13]={usagePercent:37,resetInSec:311132},
monthlyUsage:$R[14]={resetInSec:2364236,usagePercent:18}}
</script></body></html>`;

/** data-slot render format (strategy B). */
const DATA_SLOT_HTML = `
<div data-slot="usage-item">
  <span data-slot="usage-label">Rolling Usage</span>
  <span data-slot="usage-value"> 12%</span>
  <span data-slot="reset-time"><!--$-->Resets in 1 hour 56 minutes<!--/$--></span>
</div>
<div data-slot="usage-item">
  <span data-slot="usage-label">Weekly Usage</span>
  <span data-slot="usage-value"> 37%</span>
  <span data-slot="reset-time">Resets in 3 days 14 hours</span>
</div>
<div data-slot="usage-item">
  <span data-slot="usage-label">Monthly Usage</span>
  <span data-slot="usage-value"> 18%</span>
  <span data-slot="reset-now"></span>
</div>`;

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('resolveOpenCodeGoCredentials', () => {
  it('prefers quota-watch config credentials', () => {
    const creds = resolveOpenCodeGoCredentials(CREDS);
    expect(creds).toEqual({ ...CREDS, source: 'quota-watch config' });
  });

  it('requires both fields from the same source', () => {
    // only one field in config → config source rejected (falls through to env/file;
    // in the test env those may or may not exist, so just assert source ≠ config)
    const creds = resolveOpenCodeGoCredentials({ workspaceId: 'wrk_only' });
    expect(creds?.source === 'quota-watch config').toBe(false);
  });

  it('trims whitespace', () => {
    const creds = resolveOpenCodeGoCredentials({
      workspaceId: '  wrk_x ',
      authCookie: ' Fe26.2**y ',
    });
    expect(creds?.workspaceId).toBe('wrk_x');
    expect(creds?.authCookie).toBe('Fe26.2**y');
  });
});

describe('HTML parsing internals', () => {
  it('parses hydration blob in pct-first order', () => {
    const w = _internals.parseHydrationBlob('weeklyUsage:$R[3]={usagePercent:37,resetInSec:100}', 'weeklyUsage');
    expect(w).toEqual({ usagePercent: 37, resetInSec: 100 });
  });

  it('parses hydration blob in reset-first order', () => {
    const w = _internals.parseHydrationBlob('monthlyUsage:$R[9]={resetInSec:200,usagePercent:18.5}', 'monthlyUsage');
    expect(w).toEqual({ usagePercent: 18.5, resetInSec: 200 });
  });

  it('parses human readable durations', () => {
    expect(_internals.parseHumanReadableTime('1 hour 56 minutes')).toBe(6960);
    expect(_internals.parseHumanReadableTime('26 days 17 hours')).toBe(2307600);
    expect(_internals.parseHumanReadableTime('45 seconds')).toBe(45);
    expect(_internals.parseHumanReadableTime('now')).toBe(0);
  });

  it('parses the data-slot format with reset-now', () => {
    const result = _internals.parseDataSlots(DATA_SLOT_HTML);
    expect(result.rolling).toEqual({ usagePercent: 12, resetInSec: 6960 });
    expect(result.weekly).toEqual({ usagePercent: 37, resetInSec: 3 * 86_400 + 14 * 3_600 });
    expect(result.monthly).toEqual({ usagePercent: 18, resetInSec: 0 });
  });

  it('scrapeWindows prefers strategy A and falls back to B', () => {
    expect(_internals.scrapeWindows(HYDRATION_HTML).rolling).toBeDefined();
    expect(_internals.scrapeWindows(DATA_SLOT_HTML).rolling).toBeDefined();
    expect(_internals.scrapeWindows('<html>login</html>')).toEqual({});
  });
});

describe('opencodeGoProvider (native dashboard scraper)', () => {
  it('has correct id, displayName and a poll floor', () => {
    expect(opencodeGoProvider.id).toBe('opencode-go');
    expect(opencodeGoProvider.minPollIntervalMs).toBeGreaterThanOrEqual(30_000);
  });

  it('GETs the workspace /go page with the auth cookie', async () => {
    fetchSpy.mockResolvedValue(new Response(HYDRATION_HTML, { status: 200 }));
    await opencodeGoProvider.fetchQuota(makeConfig());

    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://opencode.ai/workspace/wrk_test123/go');
    expect(init.headers.Cookie).toBe('auth=Fe26.2**testcookie');
    expect(init.headers.Accept).toBe('text/html');
  });

  it('maps the three windows with canonical names, kinds and computed resetAt', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-02T09:34:28Z'));
    fetchSpy.mockResolvedValue(new Response(HYDRATION_HTML, { status: 200 }));

    const result = await opencodeGoProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.account).toBe('wrk_test123');
    expect(result.windows.map((w) => [w.name, w.kind])).toEqual([
      ['session (5h)', 'session'],
      ['weekly (7d)', 'week'],
      ['monthly (1mo)', 'month'],
    ]);

    const [session, weekly, monthly] = result.windows;
    expect(session!.used).toBe(0);
    expect(session!.resetAt).toBe('2026-07-02T14:34:28.000Z'); // +5h rolling
    expect(weekly!.used).toBe(37);
    expect(monthly!.used).toBe(18);
  });

  it('falls back to data-slot parsing', async () => {
    fetchSpy.mockResolvedValue(new Response(DATA_SLOT_HTML, { status: 200 }));
    const result = await opencodeGoProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.windows).toHaveLength(3);
    expect(result.windows[0]!.used).toBe(12);
  });

  it('returns not_configured when no credentials anywhere', async () => {
    // config empty + env cleared; community file may exist on dev machines, so
    // point XDG_CONFIG_HOME somewhere empty to isolate.
    vi.stubEnv('OPENCODE_GO_WORKSPACE_ID', '');
    vi.stubEnv('OPENCODE_GO_AUTH_COOKIE', '');
    vi.stubEnv('XDG_CONFIG_HOME', '/nonexistent-quota-watch-test');
    vi.stubEnv('HOME', '/nonexistent-quota-watch-test');

    const result = await opencodeGoProvider.fetchQuota(makeConfig({}));
    expect(result.status).toBe('not_configured');
    expect(result.error).toContain('workspaceId');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns auth_expired on 401/403', async () => {
    fetchSpy.mockResolvedValue(new Response('nope', { status: 401 }));
    const result = await opencodeGoProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('auth_expired');
  });

  it('returns auth_expired when a 200 page has no parseable windows (login page)', async () => {
    fetchSpy.mockResolvedValue(new Response('<html>sign in to opencode</html>', { status: 200 }));
    const result = await opencodeGoProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('auth_expired');
    expect(result.error).toContain('cookie');
  });

  it('returns error with truncated body on 5xx', async () => {
    fetchSpy.mockResolvedValue(new Response('server exploded '.repeat(50), { status: 500 }));
    const result = await opencodeGoProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error!.length).toBeLessThan(200);
  });

  it('returns error on network failure', async () => {
    fetchSpy.mockRejectedValue(new Error('ENOTFOUND opencode.ai'));
    const result = await opencodeGoProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toContain('ENOTFOUND');
  });
});

// ── API-key mode (2026-10: the maintained path) ─────────────────────────

// Shapes captured live 2026-10-20 with a real Console API key.
const STATUS_JSON = {
  subscriberUserId: 'acc_01K',
  product: 'go',
  access: {
    startsAt: '2026-10-19T17:07:29.000Z',
    endsAt: '2026-11-19T17:07:29.000Z',
    meters: {
      fiveHour: { startsAt: '2026-10-20T04:03:21.000Z', resetsAt: '2026-10-20T09:03:21.000Z', limitMicroCents: '1200000000', usedMicroCents: '4999809' },
      week: { startsAt: '2026-10-19T00:00:00.000Z', resetsAt: '2026-10-26T00:00:00.000Z', limitMicroCents: '3000000000', usedMicroCents: '9343840' },
      month: { resetsAt: '2026-11-19T17:07:29.000Z', limitMicroCents: '6000000000', usedMicroCents: '9343840' },
    },
  },
};
const USAGE_JSON = {
  usage: {
    rolling: { status: 'ok', percent: 4, resetsAt: '2026-10-20T09:03:21.000Z' },
    weekly: { status: 'ok', percent: 12, resetsAt: '2026-10-26T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 2, resetsAt: '2026-11-19T17:07:29.000Z' },
  },
};

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('opencodeGoProvider (API-key mode)', () => {
  it('prefers the API key over the cookie scrape when both are configured', async () => {
    fetchSpy.mockResolvedValue(jsonRes(STATUS_JSON));
    const result = await opencodeGoProvider.fetchQuota(
      makeConfig({ ...CREDS, apiKey: 'sk-opencode-test' }),
    );
    expect(result.status).toBe('ok');
    const [url] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://opencode.ai/console/api/go/status'); // never the dashboard
  });

  it('maps console meters into dollar windows with Bearer auth', async () => {
    fetchSpy.mockResolvedValue(jsonRes(STATUS_JSON));
    const result = await opencodeGoProvider.fetchQuota(makeConfig({ apiKey: 'sk-opencode-test' }));

    expect(result.status).toBe('ok');
    expect(result.plan).toBe('Go');
    expect(result.account).toBe('opencode-main');
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://opencode.ai/console/api/go/status');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-opencode-test');

    const byName = new Map(result.windows.map((w) => [w.name, w]));
    const fiveHour = byName.get('session (5h)')!;
    // 4999809 / 1200000000 microcents → $0.05 of $12.00
    expect(fiveHour).toMatchObject({ used: 0.05, total: 12, unit: 'usd', resetAt: '2026-10-20T09:03:21.000Z' });
    expect(fiveHour.remainingPct).toBeCloseTo((1 - 4999809 / 1200000000) * 100, 6);
    expect(byName.get('weekly (7d)')).toMatchObject({ used: 0.09, total: 30 });
    expect(byName.get('monthly (1mo)')).toMatchObject({ used: 0.09, total: 60 });
  });

  it('returns auth_expired on a rejected key without calling the fallback', async () => {
    fetchSpy.mockResolvedValue(jsonRes({ error: 'nope' }, 401));
    const result = await opencodeGoProvider.fetchQuota(makeConfig({ apiKey: 'sk-dead' }));
    expect(result.status).toBe('auth_expired');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back to the usage API when status has no meters (shape drift)', async () => {
    fetchSpy
      .mockResolvedValueOnce(jsonRes({ product: 'go' })) // status ok, no meters
      .mockResolvedValueOnce(jsonRes(USAGE_JSON));
    const result = await opencodeGoProvider.fetchQuota(makeConfig({ apiKey: 'sk-opencode-test' }));

    expect(result.status).toBe('ok');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const byName = new Map(result.windows.map((w) => [w.name, w]));
    expect(byName.get('session (5h)')).toMatchObject({ used: 4, total: 100, unit: 'percent' });
    expect(byName.get('monthly (1mo)')).toMatchObject({ used: 2, total: 100 });
  });

  it('falls back to the usage API when status errors server-side', async () => {
    fetchSpy
      .mockResolvedValueOnce(jsonRes({ oops: true }, 500))
      .mockResolvedValueOnce(jsonRes(USAGE_JSON));
    const result = await opencodeGoProvider.fetchQuota(makeConfig({ apiKey: 'sk-opencode-test' }));
    expect(result.status).toBe('ok');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('keeps an explicit zero-cap meter as exhausted instead of falling back to usage', async () => {
    const zero = {
      ...STATUS_JSON,
      access: {
        meters: {
          ...STATUS_JSON.access.meters,
          fiveHour: { ...STATUS_JSON.access.meters.fiveHour, limitMicroCents: '0', usedMicroCents: '0' },
        },
      },
    };
    fetchSpy.mockResolvedValueOnce(jsonRes(zero));
    const result = await opencodeGoProvider.fetchQuota(makeConfig({ apiKey: 'sk-opencode-test' }));
    expect(result.status).toBe('ok');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const fiveHour = result.windows.find((w) => w.name === 'session (5h)')!;
    expect(fiveHour).toMatchObject({ total: 0, used: 0, remainingPct: 0, unit: 'usd' });
  });

  it('falls back when only SOME meters parse (partial shape drift)', async () => {
    const partial = { ...STATUS_JSON, access: { meters: { fiveHour: STATUS_JSON.access.meters.fiveHour } } };
    fetchSpy
      .mockResolvedValueOnce(jsonRes(partial))
      .mockResolvedValueOnce(jsonRes(USAGE_JSON));
    const result = await opencodeGoProvider.fetchQuota(makeConfig({ apiKey: 'sk-opencode-test' }));
    expect(result.status).toBe('ok');
    expect(fetchSpy).toHaveBeenCalledTimes(2); // usage supplied the full set
    expect(result.windows).toHaveLength(3);
    expect(result.windows[0]!.unit).toBe('percent'); // the fallback's windows, not one lonely USD row
  });

  it('falls back when a meter carries non-finite usage instead of publishing NaN', async () => {
    const corrupt = {
      ...STATUS_JSON,
      access: {
        meters: {
          ...STATUS_JSON.access.meters,
          week: { ...STATUS_JSON.access.meters.week, usedMicroCents: 'invalid' },
        },
      },
    };
    fetchSpy
      .mockResolvedValueOnce(jsonRes(corrupt))
      .mockResolvedValueOnce(jsonRes(USAGE_JSON));
    const result = await opencodeGoProvider.fetchQuota(makeConfig({ apiKey: 'sk-opencode-test' }));
    expect(result.status).toBe('ok');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(result.windows.every((w) => Number.isFinite(w.used) && Number.isFinite(w.remainingPct))).toBe(true);
  });

  it('survives a 200-with-null body on either leg (null deref must not skip fallback)', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('null', { status: 200 })) // status: data null
      .mockResolvedValueOnce(jsonRes(USAGE_JSON));
    const result = await opencodeGoProvider.fetchQuota(makeConfig({ apiKey: 'sk-opencode-test' }));
    expect(result.status).toBe('ok');
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    fetchSpy
      .mockResolvedValueOnce(jsonRes({ product: 'go' })) // status ok, no meters
      .mockResolvedValueOnce(new Response('null', { status: 200 })); // usage: data null
    const result2 = await opencodeGoProvider.fetchQuota(makeConfig({ apiKey: 'sk-opencode-test' }));
    expect(result2.status).toBe('error'); // honest error, not a crash
  });

  it('reports both sources when both fail (non-auth)', async () => {
    fetchSpy
      .mockResolvedValueOnce(jsonRes({ oops: true }, 500))
      .mockResolvedValueOnce(jsonRes({ gone: true }, 404));
    const result = await opencodeGoProvider.fetchQuota(makeConfig({ apiKey: 'sk-opencode-test' }));
    expect(result.status).toBe('error');
    expect(result.error).toContain('go/status');
    expect(result.error).toContain('go/usage');
  });
});
