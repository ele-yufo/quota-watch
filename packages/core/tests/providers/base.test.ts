import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  quotaError,
  quotaOk,
  percentWindow,
  httpStatusToQuotaStatus,
  fetchJson,
  isNetworkFailure,
} from '../../src/providers/base.js';
import type { ProviderConfig } from '../../src/types.js';

const CONFIG: ProviderConfig = {
  id: 'cfg-1',
  provider: 'test',
  displayName: 'Test',
  credentials: {},
  enabled: true,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('quotaError', () => {
  it('builds a consistent error envelope', () => {
    const q = quotaError('test', CONFIG, 'auth_expired', 'token dead');
    expect(q.provider).toBe('test');
    expect(q.account).toBe('cfg-1');
    expect(q.plan).toBe('unknown');
    expect(q.status).toBe('auth_expired');
    expect(q.windows).toEqual([]);
    expect(q.error).toBe('token dead');
    expect(Date.parse(q.fetchedAt)).not.toBeNaN();
  });
});

describe('quotaOk', () => {
  it('builds an ok envelope with windows', () => {
    const w = percentWindow('session (5h)', 'session', 42, '2026-07-02T14:00:00Z');
    const q = quotaOk('test', 'acct@x', 'pro', [w]);
    expect(q.status).toBe('ok');
    expect(q.account).toBe('acct@x');
    expect(q.plan).toBe('pro');
    expect(q.windows).toHaveLength(1);
    expect(q.error).toBeUndefined();
  });
});

describe('percentWindow', () => {
  it('fills used/remaining/remainingPct from usedPct', () => {
    const w = percentWindow('weekly (7d)', 'week', 37, '2026-07-06T00:00:00Z');
    expect(w).toEqual({
      name: 'weekly (7d)',
      kind: 'week',
      used: 37,
      total: 100,
      unit: 'percent',
      remaining: 63,
      remainingPct: 63,
      resetAt: '2026-07-06T00:00:00Z',
      unlimited: false,
    });
  });

  it('clamps usedPct into [0,100]', () => {
    expect(percentWindow('w', 'week', -5, null).used).toBe(0);
    expect(percentWindow('w', 'week', 130, null).used).toBe(100);
    expect(percentWindow('w', 'week', 130, null).remainingPct).toBe(0);
  });

  it('supports unlimited windows', () => {
    const w = percentWindow('daily (24h)', 'day', 0, null, { unlimited: true });
    expect(w.unlimited).toBe(true);
  });
});

describe('httpStatusToQuotaStatus', () => {
  it('maps 401/403 to auth_expired, everything else to error', () => {
    expect(httpStatusToQuotaStatus(401)).toBe('auth_expired');
    expect(httpStatusToQuotaStatus(403)).toBe('auth_expired');
    expect(httpStatusToQuotaStatus(429)).toBe('error');
    expect(httpStatusToQuotaStatus(500)).toBe('error');
  });
});

describe('isNetworkFailure', () => {
  it('recognizes the path breaking: thrown codes, undici causes, adapter-wrapped text', () => {
    const thrown = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    expect(isNetworkFailure(thrown)).toBe(true);
    expect(isNetworkFailure(Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }))).toBe(true);
    // what an adapter hands the scheduler: fetchJson's text behind its own prefix
    expect(isNetworkFailure('GET /api/www/member/account failed: fetch failed (UND_ERR_CONNECT_TIMEOUT)')).toBe(true);
    expect(isNetworkFailure('Request timed out after 15000ms')).toBe(true);
  });

  it('does not mistake an upstream answer for a network failure', () => {
    // HTTP statuses, throttles, auth and dead logins are the provider answering
    expect(isNetworkFailure('HTTP 504: ')).toBe(false);
    expect(isNetworkFailure('HTTP 401: ')).toBe(false);
    expect(isNetworkFailure('Rate limited (429), cooling down')).toBe(false);
    // a code that is not a network code, even in the trailing-bracket shape
    expect(isNetworkFailure('LibTV rejected the login (NOT_LOGGED_IN)')).toBe(false);
    expect(isNetworkFailure('dreamina user_credit failed: Command failed: dreamina user_credit')).toBe(false);
    expect(isNetworkFailure(undefined)).toBe(false);
    expect(isNetworkFailure(new Error('plain boom'))).toBe(false);
  });
});

describe('fetchJson', () => {
  it('preserves the network cause code without dumping request details', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })));
    expect(await fetchJson('https://x.test/api')).toEqual({ ok: false, status: null, error: 'fetch failed (ECONNRESET)' });
  });
  it('returns parsed JSON on 200', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ a: 1 }), { status: 200 })),
    );
    const res = await fetchJson<{ a: number }>('https://x.test/api');
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data.a).toBe(1);
  });

  it('returns status on non-2xx without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 403 })));
    const res = await fetchJson('https://x.test/api');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(403);
  });

  it('returns a network error result when fetch rejects', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('ECONNREFUSED'))));
    const res = await fetchJson('https://x.test/api');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBeNull();
      expect(res.error).toContain('ECONNREFUSED');
    }
  });

  it('returns a parse error result on invalid JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 200 })));
    const res = await fetchJson('https://x.test/api');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/JSON/i);
  });

  it('aborts after timeoutMs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          }),
      ),
    );
    const res = await fetchJson('https://x.test/slow', {}, 20);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/timed out/i);
  });

  it('retries a retryable reset once and succeeds on the fresh socket', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ a: 1 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchJson<{ a: number }>('https://x.test/api');
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data.a).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up after exhausting retries on persistent resets', async () => {
    const fetchMock = vi.fn().mockRejectedValue(
      new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchJson('https://x.test/api');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe('fetch failed (ECONNRESET)');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not retry non-idempotent requests', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchJson('https://x.test/api', { method: 'POST' });
    expect(res.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry connection refused — service down is not jitter', async () => {
    const fetchMock = vi.fn().mockRejectedValue(
      new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchJson('https://x.test/api');
    expect(res.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a socket death mid-body instead of masking it as a parse error', async () => {
    const dyingBody = {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: () =>
        Promise.reject(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } })),
    } as unknown as Response;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(dyingBody)
      .mockResolvedValueOnce(new Response(JSON.stringify({ a: 2 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchJson<{ a: number }>('https://x.test/api');
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data.a).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('still reports invalid JSON without retrying', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('<html>', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchJson('https://x.test/api');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/JSON/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
