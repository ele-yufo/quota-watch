import type { ProviderAdapter } from './types.js';
import type { ProviderConfig, ProviderQuota, QuotaWindow } from '../types.js';
import {
  fetchJson,
  httpStatusToQuotaStatus,
  percentWindow,
  quotaError,
  quotaOk,
  quotaRateLimited,
} from './base.js';
import { claudeKeychainReadError } from '../auth/credential-source.js';

// ── API response types ─────────────────────────────────────────────────

interface ClaudeUsageWindow {
  utilization: number;
  resets_at: string;
}

interface ClaudeUsageResponse {
  five_hour: ClaudeUsageWindow | null;
  seven_day: ClaudeUsageWindow | null;
  seven_day_sonnet: ClaudeUsageWindow | null;
  /**
   * Model- and surface-scoped weekly buckets (e.g. the "Fable only" allowance).
   * Entry shape verified against Paseo's ClaudeQuotaProvider test suite
   * (2026-09): { kind, group, percent, severity, resets_at, is_active,
   * scope: { model: {id, display_name} | null, surface: {id, display_name} | null } }.
   * kind "session"/"weekly_all" entries with scope:null duplicate the
   * top-level windows and must be skipped.
   */
  limits?: ScopedLimit[];
}

interface ScopedLimit {
  kind?: string;
  group?: string;
  /** Used percent (0-100), NOT remaining. */
  percent?: number;
  resets_at?: string;
  is_active?: boolean;
  scope?: {
    model?: { id?: string | null; display_name?: string | null } | null;
    surface?: { id?: string | null; display_name?: string | null } | null;
  } | null;
}

// ── Throttle waits ─────────────────────────────────────────────────────
//
// `/api/oauth/usage` is undocumented and meters reads per account — a budget
// shared with every Claude Code session and anything else that polls it.
// Measured 2026-11-25 on a quiet account: 8 reads in ~90s pass, the 9th gets
// 429 with `Retry-After: 300`, and the first read after that wait is 200 — a
// short burst limit that a 5-min poll never trips on its own. On busy days
// Claude Code's own sessions exhaust it, and what matters is not arguing
// with the refusal. Its owner's own client (Claude Code 2.1.331,
// `fetchUtilization`) remembers a 429 or 403 for min(Retry-After, 1h) — 5 min
// when none is sent — and an auth rejection for a full hour, and does not ask
// again until then. Polling through those waits (every 5 min, as this adapter
// used to) is what turned a throttled afternoon into a day of 401 → 429 → 401
// on the dashboard. Same discipline here, surfaced as `rate_limited` so a
// wait never reads as a failure.

interface Wait {
  /** epoch ms */
  until: number;
  reason: string;
  /**
   * 'throttle': the endpoint is metering reads (429 / 403) — the account's
   * budget, so the wait outlives a new token.
   * 'auth': the endpoint is refusing this login. Recorded against the token
   * refused: a different one — the user logged in again, a refresh landed —
   * is not the login that was refused, and ends the wait at once.
   */
  kind: 'throttle' | 'auth';
  /** For 'auth': the login was already expired by its record, so this is a dead login, not the endpoint's refusal. */
  dead?: boolean;
  token?: string;
}

// Keyed by provider config id (not the raw token) so the wait survives token
// rotation — otherwise a freshly-refreshed token bypasses a wait set on the
// previous token, and stale token strings leak.
const waits = new Map<string, Wait>();
const consecutiveThrottle = new Map<string, number>();
const BASE_THROTTLE_MS = 180_000;
/** Cap for the exponential streak on its own (no Retry-After header). */
const MAX_BACKOFF_MS = 15 * 60_000;
/** Absolute cap — only Retry-After can push the wait out this far. */
const MAX_THROTTLE_MS = 60 * 60_000;
/** How long the official client remembers an auth rejection for. */
const AUTH_REJECTED_MS = 60 * 60_000;

// ── Rejected logins (401) ──────────────────────────────────────────────
//
// A 401 on this endpoint has two very different causes, and the login's own
// recorded expiry tells them apart without another request:
//
//   still valid by its record → there is nothing to refresh; the endpoint
//     is refusing a good login (seen live for 10–25 min after every throttle
//     wait on 2026-11-25). The official client remembers an auth rejection
//     for an hour and does not ask again; so do we. Refreshing here would be
//     a needless write to the shared login, once per episode.
//
//   expired (or no expiry recorded) → a dead login. auth_expired hands off
//     to the refresh path, exactly what Claude Code does on its next launch.
//     This is the only case in which quota-watch refreshes the login: after
//     ~8h with nobody using it. If it keeps being refused with no refresh
//     possible, the same hour's wait applies instead of a 401 every 5 min.

/** A login expiring within this window counts as expired, not "still valid". */
const EXPIRY_SLACK_MS = 5 * 60_000;
/**
 * Refusals of a dead login before the hour of quiet starts. Each refusal is
 * one poll, five minutes apart; the refresh path backs off ten minutes after
 * a failed attempt. At five, it has had two real attempts (the 1st and the
 * 3rd refusal). The cut-off used to be the 3rd — the very poll on which that
 * backoff ends — so one transient failure of the token endpoint, a network
 * blip at the wrong moment, and a login that could have been refreshed sat
 * unasked for an hour.
 */
const REPEATED_REJECTION_LIMIT = 5;
const rejections = new Map<string, number>();

/** True when the login is not expired by its own recorded expiry. */
function loginStillValid(config: ProviderConfig): boolean {
  const expiresAt = Number(config.credentials.tokenExpiresAt);
  return Number.isFinite(expiresAt) && expiresAt - Date.now() > EXPIRY_SLACK_MS;
}

function refusedLogin(config: ProviderConfig): ProviderQuota {
  rejections.delete(config.id);
  return authWaitOut(
    config,
    'Anthropic refused a still-valid login (HTTP 401) — waiting 1h before asking again; ' +
      'if this persists, run `claude` to log in again',
  );
}

function rejectedLogin(config: ProviderConfig, error: string): ProviderQuota {
  const count = (rejections.get(config.id) ?? 0) + 1;
  if (count >= REPEATED_REJECTION_LIMIT) {
    rejections.delete(config.id);
    return authWaitOut(
      config,
      `Anthropic keeps rejecting this login (HTTP 401 ×${count}) and it cannot be refreshed — ` +
        'waiting 1h; run `claude` to log in again',
    );
  }
  rejections.set(config.id, count);
  return quotaError('claude', config, 'auth_expired', error);
}

function currentWait(providerId: string, token: string | undefined): Wait | null {
  const wait = waits.get(providerId);
  if (wait === undefined) return null;
  if (Date.now() >= wait.until) {
    waits.delete(providerId);
    return null;
  }
  // The refusal was of another token: this login has not been refused.
  if (wait.token !== undefined && token !== undefined && wait.token !== token) {
    waits.delete(providerId);
    rejections.delete(providerId);
    return null;
  }
  return wait;
}

function waitOut(config: ProviderConfig, reason: string, ms: number): ProviderQuota {
  const until = Date.now() + ms;
  waits.set(config.id, { until, reason, kind: 'throttle' });
  return quotaRateLimited('claude', config, reason, new Date(until).toISOString());
}

/**
 * An hour of quiet after the endpoint refused this login, as the official
 * client keeps it. How it reports depends on the login: still valid by its
 * record, the refusal is the endpoint's (seen live for 10–25 min after every
 * throttle wait) and reads as a wait, not a failure. Expired, it is a dead
 * login and says so — `auth_expired`, not `rate_limited`. Reporting the dead
 * login as a throttle dressed it up as "上游限流" on the dashboard, let the
 * dispatcher keep ranking the channel, and (because only `auth_expired`
 * triggers a refresh) froze out the refresh that could have saved it.
 * `retryAt` on it tells the refresh path the same thing it tells the poll:
 * nobody asks anything before then.
 */
function authWaitOut(config: ProviderConfig, reason: string): ProviderQuota {
  const until = Date.now() + AUTH_REJECTED_MS;
  const dead = !loginStillValid(config);
  waits.set(config.id, { until, reason, kind: 'auth', dead, token: config.credentials.token });
  return dead ? deadLogin(config, reason, until) : quotaRateLimited('claude', config, reason, new Date(until).toISOString());
}

/** A dead login, and when asking resumes — for the poll and the refresh path alike. */
function deadLogin(config: ProviderConfig, reason: string, until: number): ProviderQuota {
  const quota = quotaError('claude', config, 'auth_expired', reason);
  quota.retryAt = new Date(until).toISOString();
  return quota;
}

/**
 * How long to wait after a throttle answer. Retry-After is the server's
 * authoritative signal, so wait exactly what it asks — floored at the base
 * (a server that keeps answering `Retry-After: 1` must not turn into a 1s
 * poll loop; re-hitting a still-limited endpoint re-extends the ban) and
 * capped at MAX_THROTTLE_MS. A zero or near-zero Retry-After says nothing
 * (seen live during persistent 429s) and falls through to the streak, which
 * stops at MAX_BACKOFF_MS: the previous max(backoff, retryAfter) let a long
 * streak push the wait PAST the server's own number (observed live: streak at
 * the old 1h cap while Retry-After said ~28min, so Claude data stayed stale
 * for hours even though a retry was allowed well before the next attempt).
 */
function throttleWaitMs(providerId: string, retryAfterMs: number | undefined): number {
  if (retryAfterMs !== undefined && retryAfterMs > 60_000) {
    return Math.min(Math.max(retryAfterMs, BASE_THROTTLE_MS), MAX_THROTTLE_MS);
  }
  const n = (consecutiveThrottle.get(providerId) ?? 0) + 1;
  consecutiveThrottle.set(providerId, n);
  return Math.min(BASE_THROTTLE_MS * 2 ** (n - 1), MAX_BACKOFF_MS);
}

/** Success ends the wait and the whole streak; a non-throttle outcome ends just the streak. */
function clearCooldown(providerId: string): void {
  waits.delete(providerId);
  consecutiveThrottle.delete(providerId);
  rejections.delete(providerId);
}

// ── Subscription tier (dynamic) ────────────────────────────────────────

interface ClaudeProfileResponse {
  account?: { has_claude_max?: boolean; has_claude_pro?: boolean };
  organization?: { organization_type?: string; rate_limit_tier?: string };
}

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';

/**
 * org type "claude_pro"/"claude_max"/"claude_ultra" → "Pro"/"Max"/"Ultra"
 * (the 2026-10 tier rename keeps the claude_ prefix, so generic capitalize
 * survives it); falls back to the account booleans.
 *
 * Marketing rename lags the API: the former "Max 20X" is now sold as
 * "Ultra" (user-confirmed on their own account, 2026-10-31), but the
 * backend still answers claude_max + rate_limit_tier default_claude_max_20x.
 * Map that known pair to "Ultra" instead of showing a dead tier name; other
 * rate variants keep the multiplier suffix ("Pro 5X") until renamed.
 */
function planFromProfile(p: ClaudeProfileResponse): string | null {
  let plan: string | null = null;
  const orgType = p.organization?.organization_type;
  const rateTier = p.organization?.rate_limit_tier;
  if (typeof orgType === 'string' && orgType.startsWith('claude_')) {
    const tier = orgType.slice('claude_'.length);
    if (tier) plan = tier[0]!.toUpperCase() + tier.slice(1);
  }
  if (!plan) {
    if (p.account?.has_claude_max) plan = 'Max';
    else if (p.account?.has_claude_pro) plan = 'Pro';
  }
  if (!plan) return null;
  if (typeof rateTier === 'string' && /max_20x/i.test(rateTier)) {
    return 'Ultra';
  }
  const variant = typeof rateTier === 'string' ? /(?:^|_)([0-9]+x)(?:$|_)/i.exec(rateTier) : null;
  if (variant) plan += ' ' + variant[1]!.toUpperCase();
  return plan;
}

// The profile endpoint draws on the same per-account read budget as usage,
// and a tier label barely moves — asking for it on every poll doubled this
// adapter's share of that budget for nothing. A label is kept half a day; a
// miss (endpoint down, throttled) is retried after an hour — and keeps
// showing the label already known: one missed read used to blank it, and the
// dashboard showed the provider's name where "Ultra" had been, for an hour.
const PLAN_TTL_MS = 12 * 3600_000;
const PLAN_RETRY_MS = 3600_000;
const planLabels = new Map<string, { label: string | null; at: number; failed?: boolean }>();

/** Tier label — best-effort: never blocks the quota windows. */
async function fetchPlan(
  providerId: string,
  headers: Record<string, string>,
): Promise<string | null> {
  const cached = planLabels.get(providerId);
  if (cached && Date.now() - cached.at < (cached.label && !cached.failed ? PLAN_TTL_MS : PLAN_RETRY_MS)) {
    return cached.label;
  }
  try {
    const res = await fetchJson<ClaudeProfileResponse>(PROFILE_URL, { headers });
    if (res.ok) {
      const label = planFromProfile(res.data);
      planLabels.set(providerId, { label, at: Date.now() });
      return label;
    }
  } catch {
    /* tier label is best-effort — never blocks the quota windows */
  }
  planLabels.set(providerId, { label: cached?.label ?? null, at: Date.now(), failed: true });
  return cached?.label ?? null;
}

// ── Window mapping ─────────────────────────────────────────────────────

const WINDOW_MAP = [
  { key: 'five_hour', name: 'session (5h)', kind: 'session' },
  { key: 'seven_day', name: 'weekly (7d)', kind: 'week' },
  { key: 'seven_day_sonnet', name: 'weekly sonnet (7d)', kind: 'week' },
] as const;

function mapWindows(data: ClaudeUsageResponse): QuotaWindow[] {
  const topLevel = WINDOW_MAP.flatMap(({ key, name, kind }) => {
    const win = data[key];
    // skip null/missing windows (e.g. seven_day_sonnet when the user has no separate sonnet quota)
    if (!win) return [];
    return [percentWindow(name, kind, win.utilization, win.resets_at ?? null)];
  });

  // Scoped weekly buckets (Fable-only etc.) — one window per resolvable label.
  // The wire contract distinguishes buckets by kind: only 'weekly_scoped' is a
  // scoped bucket; 'session'/'weekly_all' duplicate the top-level windows.
  // Malformed entries (null, non-string labels, non-number percent) are
  // skipped — an additive section must never take down the good windows.
  const scoped = (data.limits ?? []).flatMap((lim) => {
    if (!lim || typeof lim !== 'object' || lim.kind !== 'weekly_scoped') return [];
    const model = lim.scope?.model?.display_name;
    const surface = lim.scope?.surface?.display_name;
    const label = (typeof model === 'string' && model) || (typeof surface === 'string' && surface) || null;
    if (!label || typeof lim.percent !== 'number') return [];
    return [
      percentWindow(`weekly ${label.toLowerCase()} (7d)`, 'week', lim.percent, lim.resets_at ?? null),
    ];
  });

  return [...topLevel, ...scoped];
}

// ── Provider adapter ───────────────────────────────────────────────────

export const claudeProvider: ProviderAdapter = {
  id: 'claude',
  displayName: 'Claude Code',
  // The oauth/usage endpoint is aggressively rate-limited (Retry-After up to
  // ~48min observed) and Claude Code itself also calls it. Paseo queries the
  // same endpoint on-demand with a 5min cache — match that proven cadence as
  // our floor; fine-grained burn data comes from local session logs anyway.
  minPollIntervalMs: 300_000,

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    const token = config.credentials.token;
    if (!token) {
      // A keychain that failed to read is not "never logged in" — say which,
      // or a locked or slow keychain reads as a missing login for half an hour.
      const readError = claudeKeychainReadError();
      return quotaError(
        'claude',
        config,
        'not_configured',
        readError
          ? `Claude Code login unreadable — keychain read failed: ${readError}`
          : 'No OAuth token configured',
      );
    }

    const held = currentWait(config.id, token);
    if (held) {
      return held.kind === 'auth' && held.dead
        ? deadLogin(config, held.reason, held.until)
        : quotaRateLimited('claude', config, held.reason, new Date(held.until).toISOString());
    }

    const headers = {
      Authorization: `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
    };

    const res = await fetchJson<ClaudeUsageResponse>(USAGE_URL, { headers });

    if (!res.ok) {
      // 403 is this endpoint's other throttle answer — the official client
      // remembers it exactly like a 429 — not a dead credential.
      if (res.status === 429 || res.status === 403) {
        return waitOut(
          config,
          `Anthropic is rate-limiting usage reads (HTTP ${res.status})`,
          throttleWaitMs(config.id, res.retryAfterMs),
        );
      }
      consecutiveThrottle.delete(config.id); // a non-throttle answer breaks the streak
      if (res.status === 401) {
        // see "Rejected logins" above: an unexpired login is never refreshed
        return loginStillValid(config) ? refusedLogin(config) : rejectedLogin(config, res.error);
      }
      if (res.status !== null) {
        return quotaError('claude', config, httpStatusToQuotaStatus(res.status), res.error);
      }
      return quotaError('claude', config, 'error', res.error);
    }

    clearCooldown(config.id);
    return quotaOk(
      'claude',
      config.id,
      (await fetchPlan(config.id, headers)) ?? 'Claude',
      mapWindows(res.data),
    );
  },
};

/** Reset throttle and label state — useful for tests. */
export function _resetCooldowns(): void {
  waits.clear();
  consecutiveThrottle.clear();
  rejections.clear();
  planLabels.clear();
}

/** Remaining wait in ms (0 when none) — useful for tests. */
export function _cooldownRemainingMs(providerId: string): number {
  return Math.max(0, (waits.get(providerId)?.until ?? 0) - Date.now());
}
