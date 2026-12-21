import type { WindowKind } from './windows.js';

/**
 * Unified quota window — every provider maps to this.
 * 9Router's biggest flaw was no unified model; this fixes it.
 */
export interface QuotaWindow {
  /** Display name e.g. "session (5h)", "weekly (7d)", "balance" */
  name: string;
  /** Time-class of the window — drives cross-provider display order */
  kind: WindowKind;
  /** Absolute units consumed */
  used: number;
  /** Total allocation */
  total: number;
  /** Unit type */
  unit: 'tokens' | 'credits' | 'cu' | 'percent' | 'usd' | 'cny' | 'requests' | 'unknown';
  /** total - used */
  remaining: number;
  /** 0-100 percentage remaining */
  remainingPct: number;
  /** ISO 8601 reset time, null if unknown */
  resetAt: string | null;
  /** true if no cap */
  unlimited: boolean;
}

/** Per-provider quota snapshot */
export interface ProviderQuota {
  provider: string;
  account: string;
  plan: string;
  /**
   * rate_limited = the upstream is throttling this account right now. Not a
   * failure: the last reading stands and `retryAt` says when we ask again.
   */
  status: 'ok' | 'error' | 'not_configured' | 'auth_expired' | 'rate_limited';
  windows: QuotaWindow[];
  fetchedAt: string;
  error?: string;
  /** ISO timestamp of the next attempt — set with status 'rate_limited' when known */
  retryAt?: string | null;
}

/** Historical usage data point */
export interface UsageSnapshot {
  timestamp: string;
  provider: string;
  account: string;
  windowName: string;
  /** Time-class of the window; 'unknown' for legacy rows without one */
  windowKind: WindowKind;
  used: number;
  total: number;
  unit: string;
  /** Provider-computed remaining share; used when present so rounded display amounts do not distort exhaustion checks. */
  remainingPct?: number;
  /** ISO 8601 reset time, null if unknown — persisted to quota_snapshots.reset_at */
  resetAt: string | null;
}

/** Provider configuration stored in DB */
export interface ProviderConfig {
  id: string;
  provider: string;
  displayName: string;
  credentials: Record<string, string>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Consumption prediction */
export interface Prediction {
  ratePerHour: number;
  exhaustionAt: string | null;
  hoursRemaining: number;
  willExhaustBeforeReset: boolean;
  /** pace: % consumed / % elapsed. <1 = underusing, >1 = overusing */
  pace: number;
}
