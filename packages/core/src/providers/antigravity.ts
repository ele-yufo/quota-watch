import type { ProviderAdapter } from './types.js';
import type { ProviderConfig, ProviderQuota, QuotaWindow } from '../types.js';
import { percentWindow, quotaError, quotaOk } from './base.js';
import { fetchLocalUserStatus, fetchLocalQuotaSummary, type QuotaBucket } from './antigravity-local.js';

/**
 * antigravity.ts — Antigravity quota, read from the running Antigravity IDE.
 *
 * The IDE's language server answers Connect RPC on 127.0.0.1 with the full
 * quota state (see antigravity-local.ts): no credentials, no expiry, no
 * Google traffic. It is the only truthful source — these buckets are what
 * the IDE's own quota UI renders (RetrieveUserQuotaSummary).
 *
 * There used to be a cloud fallback: cloudcode-pa's fetchAvailableModels,
 * called with the antigravity-usage CLI's Google login. It is gone on purpose.
 *   - Since 2026-11 its per-model quotaInfo is a placeholder on this account
 *     (every model "100% remaining", every reset exactly now + 5h, while the
 *     IDE read Gemini 5h 74.8%) — shown as a reading it reports a half-spent
 *     plan as full.
 *   - It put quota-watch in the business of calling Google with the user's
 *     login, and of retrying an OAuth refresh every 10 minutes for as long as
 *     the IDE stayed down. quota-watch now makes no request to Google at all.
 * So when the IDE is closed or signed out, the channel says so instead.
 *
 * Quota model: two independent families — Gemini + Claude/GPT — each with a
 * 5h and a weekly pool. The legacy monthly promptCredits field is deliberately
 * NOT surfaced — its units are inconsistent and produce nonsense readings.
 */

/** LOCAL path → ProviderQuota. Throws when the IDE is unavailable. */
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

export const antigravityProvider: ProviderAdapter = {
  id: 'antigravity',
  displayName: 'Antigravity',
  // Local Connect RPC is cheap.
  minPollIntervalMs: 15_000,

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    try {
      return await fetchLocal(config);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // The editor's own words — only signing in again fixes it.
      if (/not logged into antigravity/i.test(reason)) {
        return quotaError(
          'antigravity',
          config,
          'auth_expired',
          `Antigravity IDE is signed out — sign in again in the editor (${reason})`,
        );
      }
      if (/not running|no listening ports|no port answered/i.test(reason)) {
        return quotaError(
          'antigravity',
          config,
          'not_configured',
          `Antigravity IDE is not running — open it to read its quota (${reason})`,
        );
      }
      return quotaError('antigravity', config, 'error', reason);
    }
  },
};
