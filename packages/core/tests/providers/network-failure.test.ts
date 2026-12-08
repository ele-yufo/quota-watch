import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchJson, isNetworkFailure } from '../../src/providers/base.js';

// How a network failure shows up in an error object, beyond the one shape the
// classifier first knew (a cause with a code). Reviewed 2026-12-08.

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isNetworkFailure — where the code can hide', () => {
  it('finds it inside the AggregateError of a dual-stack attempt, and names it in fetchJson’s text', async () => {
    // one failure per address family; the codes sit on the members
    const attempt = new AggregateError([
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('connect ENETUNREACH ::1:443'), { code: 'ENETUNREACH' }),
    ]);
    const err = new TypeError('fetch failed', { cause: attempt });

    expect(isNetworkFailure(err)).toBe(true);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(err));
    // the text adapters wrap — what the scheduler and the dashboard classify by
    expect(await fetchJson('https://x.test/api')).toEqual({
      ok: false,
      status: null,
      error: 'fetch failed (ECONNREFUSED)',
    });
  });

  it('a code that is not a network code is not the network', () => {
    // the upstream's TLS or the request itself being wrong is a different repair
    const expired = Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' });
    expect(isNetworkFailure(new TypeError('fetch failed', { cause: expired }))).toBe(false);
    expect(isNetworkFailure(new TypeError('fetch failed', { cause: { code: 'ERR_INVALID_URL' } }))).toBe(false);
    expect(isNetworkFailure('GET /x failed: fetch failed (CERT_HAS_EXPIRED)')).toBe(false);
  });

  it("reads the local proxy's refusal to open a tunnel as the network path", () => {
    // undici's ProxyAgent reports a dead upstream node in words, with no code
    const tunnel = 'Proxy response (502) !== 200 when HTTP Tunneling';
    expect(isNetworkFailure(new Error(tunnel))).toBe(true);
    expect(isNetworkFailure(`GET /api/x failed: ${tunnel}`)).toBe(true);
  });

  it('an aggregate of non-network failures is not the network', () => {
    const attempt = new AggregateError([
      Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }),
    ]);
    expect(isNetworkFailure(new TypeError('fetch failed', { cause: attempt }))).toBe(false);
  });
});
