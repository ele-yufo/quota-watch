/**
 * base.ts — shared building blocks for provider adapters.
 *
 * Every adapter used to hand-roll the same four ProviderQuota envelopes
 * (not_configured / auth_expired / error / ok) plus its own fetch error
 * handling. These helpers are the single source of that shape.
 */
import type { ProviderConfig, ProviderQuota, QuotaWindow } from '../types.js';
import type { WindowKind } from '../windows.js';

/** Error/edge envelope: no windows, explicit status + message. */
export function quotaError(
  provider: string,
  config: ProviderConfig,
  status: 'error' | 'not_configured' | 'auth_expired',
  error: string,
): ProviderQuota {
  return {
    provider,
    account: config.id,
    plan: 'unknown',
    status,
    windows: [],
    fetchedAt: new Date().toISOString(),
    error,
  };
}

/**
 * Throttle envelope: no fresh windows, an explicit retry time. Deliberately
 * NOT quotaError — a wait is not a failure, and the scheduler records it as
 * its own poll state so no dashboard or dispatcher reads "cooling down" as
 * "broken".
 */
export function quotaRateLimited(
  provider: string,
  config: ProviderConfig,
  error: string,
  retryAt: string | null,
): ProviderQuota {
  return {
    provider,
    account: config.id,
    plan: 'unknown',
    status: 'rate_limited',
    windows: [],
    fetchedAt: new Date().toISOString(),
    error,
    retryAt,
  };
}

/** Success envelope. */
export function quotaOk(
  provider: string,
  account: string,
  plan: string,
  windows: QuotaWindow[],
): ProviderQuota {
  return {
    provider,
    account,
    plan,
    status: 'ok',
    windows,
    fetchedAt: new Date().toISOString(),
  };
}

/** Percent-unit window from a used% figure (the common case for coding plans). */
export function percentWindow(
  name: string,
  kind: WindowKind,
  usedPct: number,
  resetAt: string | null,
  opts?: { unlimited?: boolean },
): QuotaWindow {
  const used = Math.max(0, Math.min(100, usedPct));
  return {
    name,
    kind,
    used,
    total: 100,
    unit: 'percent',
    remaining: 100 - used,
    remainingPct: 100 - used,
    resetAt,
    unlimited: opts?.unlimited ?? false,
  };
}

/** 401/403 mean credentials died; everything else is a plain error. */
export function httpStatusToQuotaStatus(status: number): 'auth_expired' | 'error' {
  return status === 401 || status === 403 ? 'auth_expired' : 'error';
}

export type FetchJsonResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number | null; error: string; retryAfterMs?: number };

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Network-level failures worth retrying. Undici pools keep-alive sockets and
 * never retries on its own; when an idle pooled socket is dropped upstream
 * (FlClash keeps idle connections 15s, node switches kill all of them), the
 * next reuse surfaces as ECONNRESET/EPIPE and the whole poll fails. The first
 * failure evicts the dead socket, so an immediate retry gets a fresh
 * connection — that converts proxy jitter from "provider goes red" into noise.
 * HTTP-status failures are NOT retried here: they carry provider semantics
 * (429 Retry-After, 401 auth_expired) that callers act on.
 */
const RETRYABLE_NET_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'EAI_AGAIN',
]);
const RETRY_DELAYS_MS = [300, 800];

function netErrorCode(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  const own = (node: Error) => {
    const code = (node as NodeJS.ErrnoException).code;
    return typeof code === 'string' ? code : null;
  };
  const cause = err.cause as { code?: unknown; errors?: unknown } | undefined;
  if (cause && typeof cause.code === 'string') return cause.code;
  const code = own(err);
  if (code !== null) return code;
  // A dual-stack attempt that fails on both addresses reports an
  // AggregateError: the codes are on its members.
  if (cause && Array.isArray(cause.errors)) {
    for (const member of cause.errors) {
      if (member instanceof Error) {
        const memberCode = own(member);
        if (memberCode !== null) return memberCode;
      }
    }
  }
  return null;
}

/**
 * Failure codes that mean the connection path broke — proxy node switch,
 * DNS, route flap, nothing listening — as opposed to the upstream answering
 * with an error of its own (HTTP status, auth, throttle).
 */
const NETWORK_ERROR_CODES = new Set([
  ...RETRYABLE_NET_CODES,
  'ENOTFOUND',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * Did this failure come from the network path rather than the upstream?
 * Takes the thrown error (code, or undici's cause.code) or the text an
 * adapter wrapped it in — fetchJson ends those with the code in brackets:
 * `GET /x failed: fetch failed (ECONNRESET)`.
 */
export function isNetworkFailure(err: unknown): boolean {
  const text = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
  const code = netErrorCode(err) ?? /\(([A-Z][A-Z0-9_]+)\)\s*$/.exec(text)?.[1] ?? null;
  return (
    (code !== null && NETWORK_ERROR_CODES.has(code)) ||
    // "Request timed out after 15000ms" (fetchJson) and "… timed out after
    // 20000ms" (a CLI killed for hanging): the path was too slow to answer.
    /timed out after \d+ms/i.test(text) ||
    // The local proxy answering a tunnel request with anything but 200 —
    // its upstream node is down (undici's ProxyAgent reports it in words,
    // with no code).
    /Proxy response \(\d+\) !== 200 when HTTP Tunneling/.test(text)
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * fetch + JSON parse with timeout, never throws.
 * status is null for network-level failures (DNS, refused, timeout).
 * Idempotent (GET/HEAD) requests get up to 2 quick retries on retryable
 * network errors; timeouts and HTTP statuses are returned as-is.
 */
export async function fetchJson<T>(
  url: string,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<FetchJsonResult<T>> {
  const method = (init.method ?? 'GET').toUpperCase();
  const idempotent = method === 'GET' || method === 'HEAD';

  let attempt = 0;
  for (;;) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: FetchJsonResult<T>;
    try {
      res = await attemptFetchJson<T>(url, init, controller);
    } catch (err) {
      // Clear this attempt's timer before any backoff sleep so a stale
      // timeout can't fire mid-retry (review P3).
      clearTimeout(timer);
      const code = netErrorCode(err);
      if (
        idempotent &&
        attempt < RETRY_DELAYS_MS.length &&
        code !== null &&
        RETRYABLE_NET_CODES.has(code)
      ) {
        await sleep(RETRY_DELAYS_MS[attempt++]);
        continue;
      }
      if (err instanceof DOMException && err.name === 'AbortError') {
        return { ok: false, status: null, error: `Request timed out after ${timeoutMs}ms` };
      }
      return {
        ok: false,
        status: null,
        error: (err instanceof Error ? err.message : String(err)) + (code ? ` (${code})` : ''),
      };
    }
    clearTimeout(timer);
    return res;
  }
}

/**
 * One attempt: fetch + status/Retry-After handling + JSON parse. Network-level
 * errors (including aborts) propagate as exceptions so the retry loop in
 * fetchJson can classify and optionally re-attempt them.
 */
async function attemptFetchJson<T>(
  url: string,
  init: RequestInit,
  controller: AbortController,
): Promise<FetchJsonResult<T>> {
  const res = await globalThis.fetch(url, { ...init, signal: controller.signal });
  if (!res.ok) {
    // Retry-After may be delta-seconds or an HTTP date — support both.
    const raw = res.headers?.get?.('retry-after');
    let retryAfterMs: number | undefined;
    if (raw) {
      const sec = Number(raw);
      if (Number.isFinite(sec)) retryAfterMs = sec * 1000;
      else {
        const at = Date.parse(raw);
        if (Number.isFinite(at)) retryAfterMs = Math.max(0, at - Date.now());
      }
    }
    return {
      ok: false,
      status: res.status,
      error: `HTTP ${res.status}: ${res.statusText}`,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  try {
    return { ok: true, status: res.status, data: (await res.json()) as T };
  } catch (err) {
    // A body read fails two ways: the payload isn't JSON (parse error for the
    // caller) or the socket died mid-body (network error — rethrow so the
    // retry loop can re-attempt instead of masking it as a parse error).
    if (err instanceof SyntaxError) {
      return { ok: false, status: res.status, error: 'Invalid JSON in response body' };
    }
    throw err;
  }
}
