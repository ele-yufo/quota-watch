import type { ProviderAdapter } from './types.js';
import type { ProviderConfig, ProviderQuota, QuotaWindow } from '../types.js';
import { fetchJson, httpStatusToQuotaStatus, percentWindow, quotaError, quotaOk } from './base.js';
import { fetchLocalUserStatus, fetchLocalQuotaSummary, type QuotaBucket } from './antigravity-local.js';

/**
 * Antigravity quota — two paths, tried in order:
 *
 * 1. LOCAL (primary): the running Antigravity IDE's language server answers
 *    Connect RPC on 127.0.0.1 with full quota state (see antigravity-local.ts).
 *    No credentials, no expiry — this is the elegant path whenever the IDE is
 *    open, and the same one the antigravity-usage CLI ≥0.2.9 prefers.
 * 2. GOOGLE API (fallback): cloudcode-pa.googleapis.com with an OAuth token
 *    from the antigravity-usage CLI's token store (`antigravity-usage login`
 *    once). For headless use / IDE closed. Token refresh runs through
 *    auth/refresh.ts but needs ANTIGRAVITY_OAUTH_CLIENT_SECRET, which we don't
 *    ship — so in practice this path is only as fresh as the last CLI login.
 *
 * Quota model: two independent families — Gemini + Claude/GPT — each with a
 * 5h and a weekly pool (LOCAL mode reads RetrieveUserQuotaSummary, the same
 * RPC the IDE's own quota UI renders; the Google fallback only exposes the
 * 5h pool). The legacy monthly promptCredits field is deliberately NOT
 * surfaced — its units are inconsistent and produce nonsense readings.
 *
 * The fallback is a last resort, and a narrow one: since 2026-11 the cloud
 * API's per-model quotaInfo no longer tracks this account's real limits (see
 * isPlaceholderQuota), so a response in that shape is refused rather than
 * shown. When the IDE is closed or signed out there is no truthful source,
 * and the channel says so instead of displaying a full plan that isn't.
 */

const API_URL = 'https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels';
// The one deliberately-spoofed header — identifies the caller as the
// Antigravity IDE to Google's backend. Must be exactly this string.
const USER_AGENT = 'antigravity';

interface ModelInfo {
  displayName?: string;
  label?: string;
  quotaInfo?: {
    remainingFraction?: number; // 0.0–1.0
    resetTime?: string; // ISO-8601
    isExhausted?: boolean;
  };
}

interface FetchAvailableModelsResponse {
  models?: Record<string, ModelInfo>;
  defaultAgentModelId?: string;
}

interface FamilyPool {
  remainingFraction: number;
  resetTime: string | null;
}

function familyOf(label: string): 'gemini' | 'claude-gpt' {
  return /gemini/i.test(label) ? 'gemini' : 'claude-gpt';
}

/** Worst (most-used) model represents the family's shared pool. */
function worstPool(
  models: { label: string; remainingFraction?: number; resetTime?: string }[],
): { gemini: FamilyPool | null; claudeGpt: FamilyPool | null } {
  let gemini: FamilyPool | null = null;
  let claudeGpt: FamilyPool | null = null;
  for (const m of models) {
    if (typeof m.remainingFraction !== 'number') continue;
    const pool: FamilyPool = {
      remainingFraction: m.remainingFraction,
      resetTime: m.resetTime ?? null,
    };
    if (familyOf(m.label) === 'gemini') {
      if (!gemini || pool.remainingFraction < gemini.remainingFraction) gemini = pool;
    } else {
      if (!claudeGpt || pool.remainingFraction < claudeGpt.remainingFraction) claudeGpt = pool;
    }
  }
  return { gemini, claudeGpt };
}

function toWindow(name: string, pool: FamilyPool): QuotaWindow {
  const raw = (1 - Math.max(0, Math.min(1, pool.remainingFraction))) * 100;
  return percentWindow(name, 'session', Math.round(raw * 100) / 100, pool.resetTime);
}

// ── Placeholder guard ──────────────────────────────────────────────────

const PLACEHOLDER_RESET_MS = 5 * 3600_000;
const PLACEHOLDER_TOLERANCE_MS = 10 * 60_000;

/**
 * Detect the cloud API's placeholder shape: every model at full quota with a
 * reset exactly five hours out. Observed live 2026-11-25 on an account whose
 * IDE read Gemini 5h 74.8% and Claude+GPT weekly 52.5% remaining — the old
 * per-model quotaInfo no longer tracks the real limits. It is not a reading:
 * shown as one, it reports a half-spent plan as full, which is worse than no
 * data at all.
 */
export function isPlaceholderQuota(
  models: Array<{ remainingFraction?: number; resetTime?: string }>,
  now: number = Date.now(),
): boolean {
  if (models.length === 0) return false;
  return models.every((m) => {
    if (m.remainingFraction !== 1) return false;
    const at = Date.parse(m.resetTime ?? '');
    return Number.isFinite(at) && Math.abs(at - (now + PLACEHOLDER_RESET_MS)) < PLACEHOLDER_TOLERANCE_MS;
  });
}

/** LOCAL path → ProviderQuota. Throws (caller falls back) when unavailable. */
async function fetchLocal(config: ProviderConfig): Promise<ProviderQuota> {
  // RetrieveUserQuotaSummary is what the IDE's own settings page renders
  // ("Weekly Limit Remaining" etc.) — per-family 5h + weekly buckets.
  // Do NOT use GetUserStatus's promptCredits: those are legacy Codeium
  // fields whose two halves come in different units (500 vs 50000), so
  // monthly-minus-available produces garbage like "99% used" for an
  // untouched plan.
  const buckets = await fetchLocalQuotaSummary();

  const familyOfBucket = (b: QuotaBucket): 'Gemini' | 'Claude+GPT' =>
    /gemini/i.test(b.group) || /gemini/i.test(b.bucketId) ? 'Gemini' : 'Claude+GPT';

  const windows: QuotaWindow[] = [];
  for (const b of buckets) {
    const family = familyOfBucket(b);
    const usedPct = Math.round((1 - Math.max(0, Math.min(1, b.remainingFraction))) * 10000) / 100;
    if (b.window === '5h') {
      windows.push(percentWindow(`${family} (5h)`, 'session', usedPct, b.resetTime ?? null));
    } else if (b.window === 'weekly') {
      windows.push(percentWindow(`${family} (weekly)`, 'week', usedPct, b.resetTime ?? null));
    }
  }

  if (windows.length === 0) {
    throw new Error('local server returned no quota buckets');
  }

  // Email is cosmetic — get it from GetUserStatus, but never let a failure
  // there cost us the quota data.
  let email = config.id;
  try {
    email = (await fetchLocalUserStatus()).email ?? config.id;
  } catch {
    /* cosmetic only */
  }
  return quotaOk('antigravity', email, 'antigravity', windows);
}

/** GOOGLE API path (fallback) — OAuth token from the antigravity-usage store. */
async function fetchGoogle(config: ProviderConfig): Promise<ProviderQuota> {
  const token = config.credentials.token;
  if (!token) {
    return quotaError(
      'antigravity',
      config,
      'not_configured',
      'no token on disk — open the IDE, or run `antigravity-usage login` once',
    );
  }
  // A login that expired by its own record can only answer 401. Saying so
  // here spares a doomed request on every poll for as long as the IDE stays
  // down; the status is the same, so the refresh-then-retry flow still runs.
  const expiresAt = Number(config.credentials.tokenExpiresAt);
  if (config.credentials.tokenExpiresAt && Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
    return quotaError(
      'antigravity',
      config,
      'auth_expired',
      `stored antigravity-usage login expired at ${new Date(expiresAt).toISOString()} — run \`antigravity-usage login\``,
    );
  }

  const res = await fetchJson<FetchAvailableModelsResponse>(API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify(
      config.credentials.projectId ? { project: config.credentials.projectId } : {},
    ),
  });

  if (!res.ok) {
    if (res.status !== null) {
      return quotaError('antigravity', config, httpStatusToQuotaStatus(res.status), res.error);
    }
    return quotaError('antigravity', config, 'error', res.error);
  }

  const models = Object.entries(res.data.models ?? {});
  if (models.length === 0) {
    return quotaError('antigravity', config, 'error', 'API returned no models');
  }

  const pools = models.map(([modelId, info]) => ({
    label: info.displayName ?? info.label ?? modelId,
    remainingFraction: info.quotaInfo?.remainingFraction,
    resetTime: info.quotaInfo?.resetTime,
  }));
  if (isPlaceholderQuota(pools)) {
    return quotaError(
      'antigravity',
      config,
      'error',
      'cloud API answered with placeholder limits (every model 100% remaining, resetting now + 5h) — not real quota',
    );
  }

  const { gemini, claudeGpt } = worstPool(pools);

  const windows: QuotaWindow[] = [];
  if (gemini) windows.push(toWindow('Gemini (5h)', gemini));
  if (claudeGpt) windows.push(toWindow('Claude+GPT (5h)', claudeGpt));

  return quotaOk(
    'antigravity',
    config.credentials.email ?? config.id,
    'antigravity',
    windows,
  );
}

export const antigravityProvider: ProviderAdapter = {
  id: 'antigravity',
  displayName: 'Antigravity',
  // Local Connect RPC is cheap; the Google fallback with an expired token
  // fails fast (401), so no need for the old 30s anti-hammer floor.
  minPollIntervalMs: 15_000,

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    try {
      return await fetchLocal(config);
    } catch (localErr) {
      // IDE not running / port moved / CSRF rotated / IDE signed out — use the OAuth path.
      const fallback = await fetchGoogle(config);
      if (fallback.status === 'ok') return fallback;
      // The fallback fails for the duller reason: its token is only as fresh as
      // the last `antigravity-usage login`, so it 401s long after whatever
      // actually happened. Reported alone that hid "You are not logged into
      // Antigravity" behind a bare "HTTP 401" for a day (live 2026-11-25) —
      // lead with why the IDE path failed. The fallback still decides the
      // status, so token-manager's refresh path is unchanged.
      const localReason = localErr instanceof Error ? localErr.message : String(localErr);
      const fallbackReason = (fallback.error ?? fallback.status).trim().replace(/:$/, '');
      return { ...fallback, error: `IDE: ${localReason}; cloud fallback: ${fallbackReason}` };
    }
  },
};
