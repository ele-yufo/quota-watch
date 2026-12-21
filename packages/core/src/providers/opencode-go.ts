import type { ProviderAdapter } from './types.js';
import type { ProviderConfig, ProviderQuota, QuotaWindow } from '../types.js';
import { fetchJson, percentWindow, quotaError, quotaOk } from './base.js';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

/**
 * OpenCode Go quota — two paths, tried in order:
 *
 * 1. API KEY (primary, 2026-10): the Go subscription's own API endpoints with
 *    a Console API key (`Authorization: Bearer`). Primary source is
 *    /console/api/go/status — its access.meters carry exact USD limits/usage
 *    per window; /zen/go/v1/usage (the shipped Go API, PR #16513) is the
 *    fallback with rounded percentages. No browser session involved.
 * 2. COOKIE SCRAPE (fallback for cookie-only setups): the opencode.ai
 *    dashboard needs no JSON API but breaks whenever the session cookie
 *    expires — kept for anyone with only a cookie configured.
 *
 * Window semantics (server-computed):
 *   rolling  — true 5h rolling window
 *   weekly   — resets at the ISO-week boundary (Monday 00:00 UTC)
 *   monthly  — anchored to the subscription's billing-cycle timestamp
 */

const DASHBOARD_URL = (workspaceId: string): string =>
  `https://opencode.ai/workspace/${encodeURIComponent(workspaceId)}/go`;
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Gecko/20100101 Firefox/148.0';
const SCRAPE_TIMEOUT_MS = 10_000;

// ── Credentials ────────────────────────────────────────────────────────

export interface OpenCodeGoCredentials {
  workspaceId: string;
  authCookie: string;
  /** for UI display: quota-watch config, env, or the community config file path */
  source: string;
}

/** Candidate community config files (@slkiser/opencode-quota compatible). */
function communityConfigPaths(): string[] {
  const xdgConfig = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  const paths = [join(xdgConfig, 'opencode', 'opencode-quota', 'opencode-go.json')];
  if (platform() === 'darwin') {
    paths.push(
      join(homedir(), 'Library', 'Application Support', 'opencode', 'opencode-quota', 'opencode-go.json'),
    );
  }
  return paths;
}

/**
 * Resolution order: quota-watch's own credential store → env vars
 * (OPENCODE_GO_WORKSPACE_ID / OPENCODE_GO_AUTH_COOKIE) → the community
 * CLI's config file. Both values must come from the same source.
 */
export function resolveOpenCodeGoCredentials(
  credentials: Record<string, string>,
): OpenCodeGoCredentials | null {
  if (credentials.workspaceId?.trim() && credentials.authCookie?.trim()) {
    return {
      workspaceId: credentials.workspaceId.trim(),
      authCookie: credentials.authCookie.trim(),
      source: 'quota-watch config',
    };
  }

  const envWorkspace = process.env.OPENCODE_GO_WORKSPACE_ID?.trim();
  const envCookie = process.env.OPENCODE_GO_AUTH_COOKIE?.trim();
  if (envWorkspace && envCookie) {
    return { workspaceId: envWorkspace, authCookie: envCookie, source: 'env' };
  }

  for (const path of communityConfigPaths()) {
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
      const workspaceId = typeof parsed.workspaceId === 'string' ? parsed.workspaceId.trim() : '';
      const authCookie = typeof parsed.authCookie === 'string' ? parsed.authCookie.trim() : '';
      if (workspaceId && authCookie) return { workspaceId, authCookie, source: path };
    } catch {
      // unreadable/corrupt file — fall through to the next candidate
    }
  }
  return null;
}

// ── API-key mode (Go subscription endpoints) ───────────────────────────

interface GoMeter {
  resetsAt?: string;
  limitMicroCents?: string;
  usedMicroCents?: string;
}

interface GoStatusResponse {
  product?: string;
  access?: { meters?: Record<string, GoMeter> };
}

interface GoUsageWindow {
  percent?: number;
  resetsAt?: string;
}
interface GoUsageResponse {
  usage?: Record<string, GoUsageWindow>;
}

const STATUS_URL = 'https://opencode.ai/console/api/go/status';
const USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';

const API_WINDOW_META: Array<{
  meter: string;
  usage: WindowKey;
  name: string;
  kind: 'session' | 'week' | 'month';
}> = [
  { meter: 'fiveHour', usage: 'rolling', name: 'session (5h)', kind: 'session' },
  { meter: 'week', usage: 'weekly', name: 'weekly (7d)', kind: 'week' },
  { meter: 'month', usage: 'monthly', name: 'monthly (1mo)', kind: 'month' },
];

function isAuthStatus(status: number | null): boolean {
  return status === 401 || status === 403;
}

/** Dollar-precise windows from the console status meters (microcents → USD:
 *  $1 = 100 cents = 1e8 microcents — live-checked: 1.2e9 limit = $12.00).
 *  A meter with a non-finite limit OR usage is skipped entirely (NaN would
 *  otherwise publish as a healthy-looking window and suppress the fallback). */
export function meterToWindows(meters: Record<string, GoMeter> | undefined): QuotaWindow[] {
  return API_WINDOW_META.flatMap(({ meter, name, kind }) => {
    const m = meters?.[meter];
    const limitMicro = Number(m?.limitMicroCents);
    const usedMicro = Number(m?.usedMicroCents ?? 0);
    // A missing/malformed limit is no window to render; an explicit zero (or
    // negative) limit is an exhausted meter, not "unlimited" — keep it as a
    // 0/0 window so the fallback decision can see exhaustion.
    if (!m || !Number.isFinite(limitMicro)) return [];
    if (!Number.isFinite(usedMicro)) return [];
    if (limitMicro <= 0) {
      return [
        {
          name,
          kind,
          used: 0,
          total: 0,
          unit: 'usd',
          remaining: 0,
          remainingPct: 0,
          resetAt: typeof m.resetsAt === 'string' ? m.resetsAt : null,
          unlimited: false,
        },
      ];
    }
    const totalUsd = limitMicro / 1e8;
    const usedUsd = Math.max(0, usedMicro) / 1e8;
    const round2 = (v: number): number => Math.round(v * 100) / 100;
    return [
      {
        name,
        kind,
        used: round2(usedUsd),
        total: round2(totalUsd),
        unit: 'usd',
        remaining: round2(totalUsd - usedUsd),
        remainingPct: Math.max(0, (1 - usedUsd / totalUsd) * 100),
        resetAt: typeof m.resetsAt === 'string' ? m.resetsAt : null,
        unlimited: false,
      },
    ];
  });
}

/** Rounded percentage windows from the shipped usage API (the fallback). */
export function usageToWindows(usage: Record<string, GoUsageWindow> | undefined): QuotaWindow[] {
  return API_WINDOW_META.flatMap(({ usage: key, name, kind }) => {
    const w = usage?.[key];
    if (!w || typeof w.percent !== 'number') return [];
    return [percentWindow(name, kind, w.percent, w.resetsAt ?? null)];
  });
}

async function fetchApiQuota(apiKey: string, config: ProviderConfig): Promise<ProviderQuota> {
  const headers = { Authorization: `Bearer ${apiKey}` };

  // Primary: console status — dollar meters. A 401/403 here means the key
  // itself is bad (the fallback endpoint would reject it too) — say so once.
  // Accepted only when ALL canonical windows parse: a partial meter set
  // (shape drift, upstream incident) must fall back to the usage API for a
  // complete set, not render one lonely window over stale siblings. data may
  // legitimately be null behind a 200 — dereference null-safely.
  const status = await fetchJson<GoStatusResponse>(STATUS_URL, { headers });
  if (status.ok) {
    const meters = (status.data as GoStatusResponse | null)?.access?.meters;
    const windows = meterToWindows(meters);
    if (windows.length === API_WINDOW_META.length) {
      const product = (status.data as GoStatusResponse | null)?.product;
      const plan = product?.toLowerCase() === 'go' ? 'Go' : (product ?? 'Go');
      return quotaOk('opencode-go', config.id, plan, windows);
    }
  } else if (isAuthStatus(status.status)) {
    return quotaError(
      'opencode-go',
      config,
      'auth_expired',
      `OpenCode API key rejected (${status.status}) — rotate it in the OpenCode console`,
    );
  }
  // Status broken (non-auth HTTP error, network) or shape-drifted (ok but no
  // meters) → fall through to the shipped usage API.

  const usage = await fetchJson<GoUsageResponse>(USAGE_URL, { headers });
  if (!usage.ok) {
    if (isAuthStatus(usage.status)) {
      return quotaError(
        'opencode-go',
        config,
        'auth_expired',
        `OpenCode API key rejected (${usage.status}) — rotate it in the OpenCode console`,
      );
    }
    return quotaError(
      'opencode-go',
      config,
      'error',
      `go/status ${status.ok ? 'had no meters' : `returned ${status.status ?? 'network error'}`}, ` +
        `go/usage ${usage.status ?? 'network error'}: ${usage.error}`,
    );
  }
  const windows = usageToWindows((usage.data as GoUsageResponse | null)?.usage);
  if (windows.length === 0) {
    return quotaError('opencode-go', config, 'error', 'usage response contained no rate-limit windows');
  }
  return quotaOk('opencode-go', config.id, 'Go', windows);
}

// ── HTML parsing ───────────────────────────────────────────────────────

interface ScrapedWindow {
  usagePercent: number;
  /** null = the page gave no reset info — must NOT be turned into resetAt=now(). */
  resetInSec: number | null;
}

type WindowKey = 'rolling' | 'weekly' | 'monthly';

const NUM = String.raw`(-?\d+(?:\.\d+)?)`;

/** Strategy A: SolidJS SSR hydration blob, field order not guaranteed. */
function parseHydrationBlob(html: string, field: string): ScrapedWindow | null {
  const pctFirst = new RegExp(
    String.raw`${field}:\$R\[\d+\]=\{[^}]*usagePercent:${NUM}[^}]*resetInSec:${NUM}[^}]*\}`,
  );
  const resetFirst = new RegExp(
    String.raw`${field}:\$R\[\d+\]=\{[^}]*resetInSec:${NUM}[^}]*usagePercent:${NUM}[^}]*\}`,
  );
  const a = pctFirst.exec(html);
  if (a) return { usagePercent: Number(a[1]), resetInSec: Number(a[2]) };
  const b = resetFirst.exec(html);
  if (b) return { usagePercent: Number(b[2]), resetInSec: Number(b[1]) };
  return null;
}

/** "1 hour 56 minutes" / "26 days 17 hours" / "now" → seconds. */
function parseHumanReadableTime(text: string): number {
  const cleaned = text.trim().toLowerCase();
  if (/^(resets?\s+now|now|reset-now)$/.test(cleaned)) return 0;
  let seconds = 0;
  const days = /(\d+)\s*days?/.exec(cleaned);
  const hours = /(\d+)\s*hours?/.exec(cleaned);
  const minutes = /(\d+)\s*minutes?/.exec(cleaned);
  const secs = /(\d+)\s*seconds?/.exec(cleaned);
  if (days) seconds += Number(days[1]) * 86_400;
  if (hours) seconds += Number(hours[1]) * 3_600;
  if (minutes) seconds += Number(minutes[1]) * 60;
  if (secs) seconds += Number(secs[1]);
  return seconds;
}

/** Strategy B: data-slot="usage-item" blocks (the site's newer render format). */
function parseDataSlots(html: string): Partial<Record<WindowKey, ScrapedWindow>> {
  const result: Partial<Record<WindowKey, ScrapedWindow>> = {};
  const blocks = html.split('data-slot="usage-item"').slice(1);
  for (const block of blocks) {
    const labelMatch = /data-slot="usage-label"[^>]*>([^<]*)</.exec(block);
    const valueMatch = /data-slot="usage-value">[^0-9]*(\d+(?:\.\d+)?)/.exec(block);
    if (!labelMatch || !valueMatch) continue;

    const label = labelMatch[1]!.toLowerCase();
    const key: WindowKey | null = label.includes('rolling')
      ? 'rolling'
      : label.includes('weekly')
        ? 'weekly'
        : label.includes('monthly')
          ? 'monthly'
          : null;
    if (!key) continue;

    let resetInSec: number | null = null;
    if (/data-slot="reset-now"/.test(block)) {
      resetInSec = 0; // explicit "resets now" marker
    } else {
      const resetMatch = /data-slot="reset-time"[^>]*>([\s\S]*?)<\/span>/.exec(block);
      if (resetMatch) {
        const text = resetMatch[1]!
          .replace(/<!--\/?\$-->/g, '')
          .replace(/^resets?\s+in\s+/i, '')
          .trim();
        resetInSec = parseHumanReadableTime(text);
      }
      // No reset-time element at all → stays null, no fake resetAt.
    }
    result[key] = { usagePercent: Number(valueMatch[1]), resetInSec };
  }
  return result;
}

function scrapeWindows(html: string): Partial<Record<WindowKey, ScrapedWindow>> {
  const a: Partial<Record<WindowKey, ScrapedWindow>> = {};
  const rolling = parseHydrationBlob(html, 'rollingUsage');
  const weekly = parseHydrationBlob(html, 'weeklyUsage');
  const monthly = parseHydrationBlob(html, 'monthlyUsage');
  if (rolling) a.rolling = rolling;
  if (weekly) a.weekly = weekly;
  if (monthly) a.monthly = monthly;
  if (Object.keys(a).length > 0) return a;
  return parseDataSlots(html);
}

/** Exported for tests. */
export const _internals = { parseHydrationBlob, parseDataSlots, parseHumanReadableTime, scrapeWindows };

// ── Window mapping ─────────────────────────────────────────────────────

const WINDOW_META: Array<{ key: WindowKey; name: string; kind: 'session' | 'week' | 'month' }> = [
  { key: 'rolling', name: 'session (5h)', kind: 'session' },
  { key: 'weekly', name: 'weekly (7d)', kind: 'week' },
  { key: 'monthly', name: 'monthly (1mo)', kind: 'month' },
];

function toWindows(scraped: Partial<Record<WindowKey, ScrapedWindow>>): QuotaWindow[] {
  const now = Date.now();
  return WINDOW_META.flatMap(({ key, name, kind }) => {
    const w = scraped[key];
    if (!w) return [];
    // resetInSec=0 is a real "resets now"; null means the page carried no
    // reset info — writing resetAt=now() there would make the DB treat every
    // poll as a change (~26k rows/day of pure churn) and lie to the UI.
    const resetAt =
      w.resetInSec == null ? null : new Date(now + Math.max(0, w.resetInSec) * 1000).toISOString();
    return [percentWindow(name, kind, Math.max(0, w.usagePercent), resetAt)];
  });
}

// ── Provider adapter ───────────────────────────────────────────────────

export const opencodeGoProvider: ProviderAdapter = {
  id: 'opencode-go',
  displayName: 'OpenCode Go',
  // HTML dashboard scrape — stay polite.
  minPollIntervalMs: 30_000,

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    // API key wins over the cookie scrape — it is the maintained path (the
    // cookie breaks on every dashboard session rotation; the key does not).
    const apiKey = config.credentials.apiKey?.trim();
    if (apiKey) {
      return fetchApiQuota(apiKey, config);
    }

    const creds = resolveOpenCodeGoCredentials(config.credentials);
    if (!creds) {
      return quotaError(
        'opencode-go',
        config,
        'not_configured',
        'OpenCode Go needs an API key (credentials.apiKey or OPENCODE_API_KEY in ~/.shell_env, ' +
          'from the OpenCode console) — or the legacy workspaceId + authCookie pair ' +
          '(OPENCODE_GO_WORKSPACE_ID / OPENCODE_GO_AUTH_COOKIE)',
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SCRAPE_TIMEOUT_MS);
    let html: string;
    let status: number;
    try {
      const res = await globalThis.fetch(DASHBOARD_URL(creds.workspaceId), {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html',
          Cookie: `auth=${creds.authCookie}`,
        },
        signal: controller.signal,
      });
      status = res.status;
      html = await res.text();
    } catch (err) {
      const message =
        err instanceof DOMException && err.name === 'AbortError'
          ? `Request timed out after ${SCRAPE_TIMEOUT_MS}ms`
          : err instanceof Error
            ? err.message
            : String(err);
      return quotaError('opencode-go', config, 'error', message);
    } finally {
      clearTimeout(timer);
    }

    if (status === 401 || status === 403) {
      return quotaError(
        'opencode-go',
        config,
        'auth_expired',
        `Dashboard returned ${status} — auth cookie expired, re-copy it from opencode.ai`,
      );
    }
    if (status < 200 || status >= 300) {
      return quotaError(
        'opencode-go',
        config,
        'error',
        `Dashboard returned ${status}: ${html.slice(0, 120).replace(/\s+/g, ' ')}`,
      );
    }

    const scraped = scrapeWindows(html);
    const windows = toWindows(scraped);
    if (windows.length === 0) {
      // A stale cookie often yields a 200 login page instead of the dashboard —
      // all three windows unparseable is the auth-expired signature.
      return quotaError(
        'opencode-go',
        config,
        'auth_expired',
        'Dashboard rendered without any usage windows — auth cookie likely expired, re-copy it from opencode.ai',
      );
    }

    return quotaOk('opencode-go', creds.workspaceId, 'opencode-go', windows);
  },
};
