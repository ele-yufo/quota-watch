/**
 * suno.ts — Suno Pro/Premier music generation & monthly download credits via
 * the official Suno MCP server (`https://api.suno.com/mcp`).
 *
 * Reuses the official Suno MCP OAuth token stored by Claude Code (in
 * `~/.claude/.credentials.json` or macOS Keychain `Claude Code-credentials`
 * under `mcpOAuth["suno|..."]`) or by Antigravity
 * (`~/.gemini/antigravity-cli/mcp_oauth_tokens.json`,
 * `{"https://api.suno.com/mcp": {token: {access_token, refresh_token, expiry}}}`).
 * The freshest store wins; proactive token refresh runs through `refresh.ts`
 * (writing back to whichever store it refreshed) against
 * `https://studio-api-prod.suno.com/api/v2/external/oauth/token/` with RFC 8707
 * `resource=https://api.suno.com/mcp`.
 *
 * Verified live 2026-12-14: a single stateless JSON-RPC `tools/call` for
 * `account-usage` returns HTTP 200 without requiring an `initialize` session:
 *   {
 *     "suno_account": {
 *       "credits_remaining": 2500,
 *       "download_credits_remaining": 20,
 *       "monthly_limit": 2500,
 *       "monthly_usage": 0,
 *       "plan": { "name": "Pro Plan", "period": "year" },
 *       "renews_on": "2027-12-13T16:24:38Z",
 *       "visuals_credits_remaining": 300
 *     }
 *   }
 */
import type { ProviderAdapter } from './types.js';
import type { ProviderConfig, ProviderQuota, QuotaWindow } from '../types.js';
import { SUNO_PROACTIVE_REFRESH_WINDOW_MS } from '../auth/credential-source.js';
import {
  httpStatusToQuotaStatus,
  quotaError,
  quotaOk,
  quotaRateLimited,
} from './base.js';

const DEFAULT_MCP_URL = 'https://api.suno.com/mcp';
const MCP_PROTOCOL_VERSION = '2025-11-25';
const TIMEOUT_MS = 15_000;

export interface SunoAccountUsage {
  planName: string | null;
  planPeriod: string | null;
  creditsRemaining: number | null;
  monthlyLimit: number | null;
  monthlyUsage: number | null;
  downloadCreditsRemaining: number | null;
  renewsOn: string | null;
}

function nonNegNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function validIso(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Extract the JSON-RPC object from either a plain JSON response or an SSE
 * (`text/event-stream`) stream of `data: {...}` frames.
 */
export function extractMcpRpcEnvelope(body: string): Record<string, unknown> | null {
  const trimmed = body.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  // SSE stream: collect the last JSON `data:` payload that looks like a JSON-RPC reply
  let last: Record<string, unknown> | null = null;
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === 'object') {
        last = parsed as Record<string, unknown>;
      }
    } catch {
      // ignore non-JSON SSE events
    }
  }
  return last;
}

/** Parse Suno MCP `account-usage` tool response body into normalized fields. */
export function parseSunoAccountUsage(
  body: string,
): { ok: true; usage: SunoAccountUsage } | { ok: false; authError?: boolean; error: string } {
  const rpc = extractMcpRpcEnvelope(body);
  if (!rpc) return { ok: false, error: 'Invalid JSON-RPC response from Suno MCP' };

  if (rpc.error && typeof rpc.error === 'object') {
    const errObj = rpc.error as { code?: unknown; message?: unknown };
    const msg = typeof errObj.message === 'string' ? errObj.message : 'Suno MCP JSON-RPC error';
    const authError = /unauthori|forbidden|token|expired|401|403/i.test(msg);
    return { ok: false, authError, error: msg };
  }

  const result = rpc.result as {
    isError?: unknown;
    content?: Array<{ type?: unknown; text?: unknown }>;
    structuredContent?: unknown;
  } | undefined;
  if (!result || typeof result !== 'object') {
    return { ok: false, error: 'Missing result in Suno MCP account-usage response' };
  }

  const textBlock = Array.isArray(result.content)
    ? result.content.find((c) => c && typeof c.text === 'string')?.text
    : undefined;

  if (result.isError === true) {
    const msg = typeof textBlock === 'string' && textBlock.trim() ? textBlock.trim() : 'Suno account-usage returned isError';
    const authError = /unauthori|forbidden|token|expired|401|403/i.test(msg);
    return { ok: false, authError, error: msg };
  }

  let data: Record<string, unknown> | null = null;
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    data = result.structuredContent as Record<string, unknown>;
  } else if (typeof textBlock === 'string') {
    const start = textBlock.indexOf('{');
    const end = textBlock.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(textBlock.slice(start, end + 1));
        if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
      } catch {
        data = null;
      }
    }
  }
  if (!data) return { ok: false, error: 'No parseable JSON in Suno account-usage content' };

  const acct = (data.suno_account ?? data) as Record<string, unknown>;
  if (!acct || typeof acct !== 'object') {
    return { ok: false, error: 'Missing suno_account in Suno account-usage payload' };
  }

  const planObj = acct.plan && typeof acct.plan === 'object'
    ? (acct.plan as { name?: unknown; period?: unknown })
    : null;
  const planName = typeof planObj?.name === 'string' && planObj.name.trim()
    ? planObj.name.trim()
    : typeof acct.plan === 'string' && acct.plan.trim()
      ? acct.plan.trim()
      : null;
  const planPeriod = typeof planObj?.period === 'string' && planObj.period.trim()
    ? planObj.period.trim()
    : null;

  return {
    ok: true,
    usage: {
      planName,
      planPeriod,
      creditsRemaining: nonNegNumber(acct.credits_remaining),
      monthlyLimit: nonNegNumber(acct.monthly_limit),
      monthlyUsage: nonNegNumber(acct.monthly_usage),
      downloadCreditsRemaining: nonNegNumber(acct.download_credits_remaining),
      renewsOn: validIso(acct.renews_on),
    },
  };
}

function planLabel(u: SunoAccountUsage): string {
  if (!u.planName) return 'Suno';
  if (u.planPeriod && !u.planName.toLowerCase().includes(u.planPeriod.toLowerCase())) {
    return `${u.planName} (${u.planPeriod})`;
  }
  return u.planName;
}

export function buildSunoWindows(u: SunoAccountUsage): QuotaWindow[] {
  const windows: QuotaWindow[] = [];

  // Monthly generation credits pool (e.g. 2500 / month on Pro Plan).
  // Only attach `renewsOn` as resetAt when billing period is monthly — on
  // annual plans `renews_on` is next year's renewal date, not the monthly
  // credit reset.
  const monthlyResetAt = u.planPeriod?.toLowerCase() === 'month' ? u.renewsOn : null;
  if (u.monthlyLimit !== null && u.monthlyLimit > 0 && u.creditsRemaining !== null) {
    const total = u.monthlyLimit;
    const remaining = Math.min(total, u.creditsRemaining);
    const used = u.monthlyUsage !== null
      ? Math.min(total, u.monthlyUsage)
      : Math.max(0, total - remaining);
    const remainingPct = Math.max(0, Math.min(100, (remaining / total) * 100));
    windows.push({
      name: 'credits (1mo)',
      kind: 'month',
      used,
      total,
      unit: 'credits',
      remaining,
      remainingPct,
      resetAt: monthlyResetAt,
      unlimited: false,
    });
  } else if (u.creditsRemaining !== null) {
    windows.push({
      name: 'credits',
      kind: 'balance',
      used: 0,
      total: u.creditsRemaining,
      unit: 'credits',
      remaining: u.creditsRemaining,
      remainingPct: u.creditsRemaining > 0 ? 100 : 0,
      resetAt: null,
      unlimited: false,
    });
  }

  // Monthly download credits remaining (Pro Plan grants 20/mo; the API only
  // reports the remaining count, so expose it truthfully as a balance window
  // rather than inventing a hardcoded plan cap).
  if (u.downloadCreditsRemaining !== null) {
    const dl = u.downloadCreditsRemaining;
    windows.push({
      name: 'downloads',
      kind: 'balance',
      used: 0,
      total: dl,
      unit: 'credits',
      remaining: dl,
      remainingPct: dl > 0 ? 100 : 0,
      resetAt: null,
      unlimited: false,
    });
  }

  return windows;
}

function errorCodeFrom(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  const cause = err.cause as { code?: unknown } | undefined;
  if (cause && typeof cause.code === 'string') return cause.code;
  const own = (err as NodeJS.ErrnoException).code;
  return typeof own === 'string' ? own : null;
}

export const sunoProvider: ProviderAdapter = {
  id: 'suno',
  displayName: 'Suno',

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    const token = config.credentials.token?.trim();
    if (!token) {
      return quotaError(
        'suno',
        config,
        'not_configured',
        'Suno MCP OAuth login not found — sign in via `/mcp` in Claude Code or Antigravity (https://api.suno.com/mcp)',
      );
    }

    // Refresh proactively by the recorded expiry instead of waiting for the
    // MCP endpoint to answer 401. Suno has been observed serving requests
    // with an expired access token for a day+, by which time the refresh
    // token itself has expired and renewal fails with invalid_grant.
    const expiresAtMs = Number(config.credentials.tokenExpiresAt);
    if (
      Number.isFinite(expiresAtMs) &&
      expiresAtMs > 0 &&
      expiresAtMs <= Date.now() + SUNO_PROACTIVE_REFRESH_WINDOW_MS
    ) {
      return quotaError('suno', config, 'auth_expired', 'Suno MCP access token expired');
    }

    const url = config.credentials.serverUrl?.trim() || DEFAULT_MCP_URL;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let res: Response;
    try {
      res = await globalThis.fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'account-usage', arguments: {} },
        }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof DOMException && err.name === 'AbortError') {
        return quotaError('suno', config, 'error', `POST ${url} failed: Request timed out after ${TIMEOUT_MS}ms`);
      }
      const code = errorCodeFrom(err);
      const msg = err instanceof Error ? err.message : String(err);
      return quotaError('suno', config, 'error', `POST ${url} failed: ${msg}${code ? ` (${code})` : ''}`);
    }

    let body: string;
    try {
      body = await res.text();
    } catch (err) {
      clearTimeout(timer);
      const code = errorCodeFrom(err);
      const msg = err instanceof Error ? err.message : String(err);
      return quotaError('suno', config, 'error', `POST ${url} failed: ${msg}${code ? ` (${code})` : ''}`);
    }
    clearTimeout(timer);

    if (res.status === 429) {
      const rawRetry = res.headers?.get?.('retry-after');
      let retryAt: string | null = null;
      if (rawRetry) {
        const sec = Number(rawRetry);
        if (Number.isFinite(sec) && sec > 0) {
          retryAt = new Date(Date.now() + sec * 1000).toISOString();
        } else {
          const parsedAt = Date.parse(rawRetry);
          if (Number.isFinite(parsedAt)) retryAt = new Date(parsedAt).toISOString();
        }
      }
      return quotaRateLimited('suno', config, `Suno MCP rate limited (HTTP 429)`, retryAt);
    }

    if (!res.ok) {
      return quotaError(
        'suno',
        config,
        httpStatusToQuotaStatus(res.status),
        `POST ${url} failed: HTTP ${res.status}: ${res.statusText}`,
      );
    }

    const parsed = parseSunoAccountUsage(body);
    if (!parsed.ok) {
      return quotaError(
        'suno',
        config,
        parsed.authError ? 'auth_expired' : 'error',
        parsed.error,
      );
    }

    const windows = buildSunoWindows(parsed.usage);
    if (windows.length === 0) {
      return quotaError('suno', config, 'error', 'Suno account-usage returned no credit or download fields');
    }

    return quotaOk('suno', config.id, planLabel(parsed.usage), windows);
  },
};
