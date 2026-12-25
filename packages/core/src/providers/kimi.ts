import type { ProviderAdapter } from './types.js';
import type { ProviderQuota, ProviderConfig, QuotaWindow } from '../types.js';
import type { WindowKind } from '../windows.js';
import { fetchJson, httpStatusToQuotaStatus, percentWindow, quotaError, quotaOk } from './base.js';

// Kimi Code (Coding Plan) usage API — NOT the moonshot pay-as-you-go balance.
// Reverse-engineered from MoonshotAI/kimi-cli src/kimi_cli/ui/shell/usage.py.
const API_URL = 'https://api.kimi.com/coding/v1/usages';

interface KimiUsageItem {
  limit?: string;
  used?: string;
  remaining?: string;
  resetTime?: string;
}

interface KimiRatioWindow {
  /** Used share, 0–1 (number or numeric string). */
  used_ratio?: number | string;
  reset_time?: string;
}

interface KimiUsageResponse {
  /** Legacy weekly rolling quota; Kimi removed weekly limits for all plans. */
  usage?: KimiUsageItem;
  /** finer-grained windows; the 5h session is the one with window.duration === 300 (minutes) */
  limits?: Array<{
    window?: { duration?: number; timeUnit?: string };
    detail?: KimiUsageItem;
  }>;
  /** Current quota map: 5h / optional 7d / monthly total and code shares. */
  usages?: {
    limit_5h?: KimiRatioWindow;
    limit_7d?: KimiRatioWindow;
    limit_month_total?: KimiRatioWindow;
    limit_month_code?: KimiRatioWindow;
  };
}

// Kimi reports raw unit counts (limit/used/remaining), not percentages —
// keep the raw totals so the UI can show absolute usage.
// Unparseable/missing numbers must NOT degrade to limit=0 → remainingPct=0
// (a fake "exhausted") or NaN (crashes the NOT NULL insert).
// A window we can't measure honestly is a window we don't report.
function toWindow(name: string, kind: WindowKind, d: KimiUsageItem): QuotaWindow | null {
  const limit = Number(d.limit);
  const used = d.used != null ? Number(d.used) : limit - Number(d.remaining);
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(used)) return null;
  const remaining = Math.max(0, limit - used);
  const remainingPct = (remaining / limit) * 100;
  return {
    name,
    kind,
    used,
    total: limit,
    // Counts (requests), NOT percent — unit:'percent' here made the Drawer
    // print "34% / 120%" beside a bar showing the true 28%.
    unit: 'requests',
    remaining,
    remainingPct,
    resetAt: d.resetTime ?? null,
    unlimited: false,
  };
}

// Identify the 5h session by window.duration CONVERTED via timeUnit — never by
// the raw number: duration=300 means 300 minutes only because timeUnit says so.
// An unknown timeUnit keeps the legacy duration===300 reading (backward compat).
const TIME_UNIT_MINUTES: Record<string, number> = {
  TIME_UNIT_SECOND: 1 / 60,
  TIME_UNIT_MINUTE: 1,
  TIME_UNIT_HOUR: 60,
  TIME_UNIT_DAY: 1440,
};

function windowMinutes(l: { duration?: number; timeUnit?: string }): number | null {
  if (l.duration == null || !Number.isFinite(l.duration)) return null;
  if (l.timeUnit == null) return l.duration; // legacy: absent unit reads as minutes
  const factor = TIME_UNIT_MINUTES[l.timeUnit];
  return factor == null ? null : l.duration * factor; // unknown unit: don't guess
}

// New plans report used_ratio (0–1) + reset_time instead of request counts.
// Keep the ratio honest: out-of-range or missing values drop that window.
function ratioWindow(
  name: string,
  kind: WindowKind,
  d: KimiRatioWindow | undefined,
): QuotaWindow | null {
  if (!d) return null;
  const raw = d.used_ratio;
  const ratio = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim() !== ''
      ? Number(raw)
      : Number.NaN;
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) return null;
  const usedPct = Math.round(ratio * 10000) / 100;
  return percentWindow(name, kind, usedPct, d.reset_time ?? null);
}

export const kimiProvider: ProviderAdapter = {
  id: 'kimi',
  displayName: 'Kimi',

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    const apiKey = config.credentials.apiKey ?? config.credentials.token;
    if (!apiKey) {
      return quotaError('kimi', config, 'not_configured', 'No API key configured');
    }

    const res = await fetchJson<KimiUsageResponse>(API_URL, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });

    if (!res.ok) {
      if (res.status !== null) {
        return quotaError('kimi', config, httpStatusToQuotaStatus(res.status), res.error);
      }
      return quotaError('kimi', config, 'error', res.error);
    }

    const windows: QuotaWindow[] = [];
    const usages = res.data.usages;
    // 5h session: prefer the count window (requests), fall back to the ratio map.
    const session = res.data.limits?.find((l) => windowMinutes(l.window ?? {}) === 300);
    const sessionWindow = (session?.detail
      ? toWindow('session (5h)', 'session', session.detail)
      : null) ?? ratioWindow('session (5h)', 'session', usages?.limit_5h);
    if (sessionWindow) windows.push(sessionWindow);

    if (usages) {
      // Current quota map. Weekly was removed by Kimi; only surface it when
      // the API actually returns a 7d ratio (no top-level placeholder fallback).
      const weekly = ratioWindow('weekly (7d)', 'week', usages.limit_7d);
      if (weekly) windows.push(weekly);
      const monthly = ratioWindow('monthly (1mo)', 'month', usages.limit_month_total)
        ?? ratioWindow('monthly (1mo)', 'month', usages.limit_month_code);
      if (monthly) windows.push(monthly);
    } else if (res.data.usage) {
      // Legacy response shape had only top-level weekly counts + 5h limits.
      const weekly = toWindow('weekly (7d)', 'week', res.data.usage);
      if (weekly) windows.push(weekly);
    }

    if (windows.length === 0) {
      // All entries unparseable — a failed poll, not an empty account (an
      // empty-ok here would mark the provider healthy and prune its history).
      return quotaError('kimi', config, 'error', 'no parseable usage windows in response');
    }

    return quotaOk('kimi', config.id, 'kimi-code', windows);
  },
};
