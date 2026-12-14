/**
 * elevenlabs.ts — ElevenLabs TTS/audio generation credit allowance & reset time.
 *
 * Official REST endpoint: `GET https://api.elevenlabs.io/v1/user/subscription`
 * authenticated with `xi-api-key: <ELEVENLABS_API_KEY>` (read live from
 * `~/.shell_env` on each poll via `provider-meta.ts` `envVar`, DB as fallback).
 *
 * Verified live 2026-12-14:
 *   {
 *     "tier": "creator",
 *     "character_count": 14122,
 *     "character_limit": 131000,
 *     "next_character_count_reset_unix": 1799857385,
 *     "billing_period": "annual_period",
 *     "character_refresh_period": "monthly_period",
 *     "status": "active"
 *   }
 *
 * Notes:
 * - ElevenLabs rebranded "characters" to "credits" 1:1 in its UI while keeping
 *   `character_count` / `character_limit` in the API schema; `character_limit`
 *   already includes rolled-over credits from prior cycles.
 * - Even on annual billing (`billing_period: "annual_period"`),
 *   `next_character_count_reset_unix` is the next monthly credit reset instant
 *   (when `character_refresh_period` is `"monthly_period"`).
 */
import type { ProviderAdapter } from './types.js';
import type { ProviderConfig, ProviderQuota, QuotaWindow } from '../types.js';
import {
  fetchJson,
  httpStatusToQuotaStatus,
  quotaError,
  quotaOk,
  quotaRateLimited,
} from './base.js';

const SUBSCRIPTION_URL = 'https://api.elevenlabs.io/v1/user/subscription';

export interface ElevenLabsSubscriptionResponse {
  tier?: unknown;
  status?: unknown;
  character_count?: unknown;
  character_limit?: unknown;
  next_character_count_reset_unix?: unknown;
  billing_period?: unknown;
  character_refresh_period?: unknown;
}

function nonNegNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/** Convert Unix seconds (or accidental ms) into a validated ISO-8601 string. */
export function unixSecToIso(sec: unknown): string | null {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return null;
  const ms = sec > 1e12 ? sec : sec * 1000;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Format tier slug ("creator", "growing_business") into a compact plan label. */
export function formatElevenLabsPlan(tier: unknown): string {
  if (typeof tier !== 'string' || !tier.trim()) return 'ElevenLabs';
  return tier
    .trim()
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

/**
 * Build the period progress window + explicit remaining-credit balance window.
 *
 * Keeping the period window first ensures `primary` (tie-break by order) always
 * carries `resetAt` so the dashboard's reset countdown column stays populated
 * even at 0% or 100% usage, while `balance (credits)` surfaces the exact
 * remaining credit count inline alongside the percentage bar.
 */
export function buildElevenLabsWindows(
  data: ElevenLabsSubscriptionResponse,
): QuotaWindow[] | null {
  const used = nonNegNumber(data.character_count);
  const limit = nonNegNumber(data.character_limit);
  if (used === null || limit === null) return null;

  const remaining = Math.max(0, limit - used);
  const resetAt = unixSecToIso(data.next_character_count_reset_unix);
  const isAnnualRefresh = data.character_refresh_period === 'annual_period';
  const windows: QuotaWindow[] = [];

  if (limit > 0) {
    const remainingPct = Math.max(0, Math.min(100, (remaining / limit) * 100));
    windows.push({
      name: isAnnualRefresh ? 'credits (1yr)' : 'credits (1mo)',
      kind: isAnnualRefresh ? 'unknown' : 'month',
      used,
      total: limit,
      unit: 'credits',
      remaining,
      remainingPct,
      resetAt,
      unlimited: false,
    });
  }

  windows.push({
    name: 'balance (credits)',
    kind: 'balance',
    used: 0,
    total: remaining,
    unit: 'credits',
    remaining,
    remainingPct: remaining > 0 ? 100 : 0,
    resetAt: null,
    unlimited: false,
  });

  return windows;
}

export const elevenlabsProvider: ProviderAdapter = {
  id: 'elevenlabs',
  displayName: 'ElevenLabs',

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    const apiKey = config.credentials.apiKey?.trim();
    if (!apiKey) {
      return quotaError(
        'elevenlabs',
        config,
        'not_configured',
        'No API key configured — set ELEVENLABS_API_KEY in ~/.shell_env or add it in /setup',
      );
    }

    const res = await fetchJson<ElevenLabsSubscriptionResponse>(SUBSCRIPTION_URL, {
      headers: {
        'xi-api-key': apiKey,
        Accept: 'application/json',
      },
    });

    if (!res.ok) {
      if (res.status === 429) {
        const retryAt =
          res.retryAfterMs !== undefined
            ? new Date(Date.now() + res.retryAfterMs).toISOString()
            : null;
        return quotaRateLimited('elevenlabs', config, res.error, retryAt);
      }
      if (res.status !== null) {
        return quotaError(
          'elevenlabs',
          config,
          httpStatusToQuotaStatus(res.status),
          res.error,
        );
      }
      return quotaError('elevenlabs', config, 'error', res.error);
    }

    const windows = buildElevenLabsWindows(res.data);
    if (!windows || windows.length === 0) {
      return quotaError(
        'elevenlabs',
        config,
        'error',
        'character_count / character_limit missing or unparseable in ElevenLabs subscription response',
      );
    }

    return quotaOk('elevenlabs', config.id, formatElevenLabsPlan(res.data.tier), windows);
  },
};
