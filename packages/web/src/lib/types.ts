/**
 * Client-side types — mirrored from packages/core so we never pull
 * better-sqlite3 into the browser bundle. Keep in sync with
 * core windows.ts (WindowKind) and api-server.ts (QuotaApiProvider).
 */

/** Mirror of core WindowKind. */
export type WindowKind = 'session' | 'day' | 'week' | 'month' | 'balance' | 'unknown';

/** Mirror of core ProviderCategory — drives the quota tabs. */
export type ProviderCategory = 'llm' | 'media' | 'gpu';

/** Top-level dashboard section tabs (3 quota categories + Tokens analytics). */
export type DashboardTab = ProviderCategory | 'tokens';

/** Mirror of core TokenRange & TokenUsageSummary (client-safe). */
export type TokenRange = 'today' | '7d' | '30d' | 'all';

export interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  equivalentTokens: number;
  estimatedCostUsd: number;
  calls: number;
}

export interface TokenProviderBreakdown extends TokenTotals {
  provider: string;
  displayName: string;
}

export interface TokenModelBreakdown extends TokenTotals {
  provider: string;
  model: string;
}

export interface TokenDayBucket extends TokenTotals {
  day: string;
  byProvider: Record<string, number>;
  byProviderEquivalent: Record<string, number>;
}

export interface TokenProjectBreakdown extends TokenTotals {
  project: string;
  providers: string[];
}

export interface TokenHostBreakdown extends TokenTotals {
  host: string;
  lastEventAt: string | null;
}

export interface TokenUsageSummary {
  range: TokenRange;
  since: string | null;
  until: string;
  tzOffsetMin: number;
  totals: TokenTotals;
  byProvider: TokenProviderBreakdown[];
  byModel: TokenModelBreakdown[];
  byDay: TokenDayBucket[];
  byProject: TokenProjectBreakdown[];
  byHost: TokenHostBreakdown[];
  hosts: string[];
}

/** Mirror of core WINDOW_KIND_ORDER — time-boxed windows first, a period-less
 *  usage pool next, a plain balance last. */
export const WINDOW_KIND_ORDER: Record<WindowKind, number> = {
  session: 0,
  day: 1,
  week: 2,
  month: 3,
  unknown: 4,
  balance: 5,
};

/** Mirror of core windowKindLabel — compact chip labels. */
export const WINDOW_KIND_LABEL: Record<WindowKind, string> = {
  session: '5h',
  day: '24h',
  week: '7d',
  month: '1mo',
  balance: 'bal',
  unknown: '—',
};

/**
 * Safe label lookup. `windowKind` is typed WindowKind but the DB can carry
 * legacy/future strings at runtime — indexing WINDOW_KIND_LABEL directly
 * yields undefined, and one `.toUpperCase()` on it crashes the whole page.
 */
export function windowKindLabel(kind: string): string {
  return WINDOW_KIND_LABEL[kind as WindowKind] ?? (kind ? kind.toUpperCase() : '—');
}

/** One window row of GET /api/quota (latest snapshot per provider×window). */
export interface LatestSnapshot {
  windowName: string;
  windowKind: WindowKind;
  used: number;
  total: number;
  unit: string;
  remainingPct: number;
  resetAt: string | null;
  timestamp: string;
}

/** Live poll health, attached per provider by /api/quota. */
export interface PollState {
  lastPollAt: string;
  /** 'ok' | 'error' | 'rate_limited' | 'auth_expired' — the last is the login, not the collection. */
  lastStatus: string;
  lastError: string | null;
  /** Subscription tier as reported by the provider's own API, if it reports one. */
  plan?: string | null;
  /** When the last successful poll finished — the age of the reading on screen. */
  lastOkAt?: string | null;
  /** The failed poll died on the network path (proxy, DNS, route), not on the upstream. */
  network?: boolean;
}

/** One provider row of GET /api/quota. */
export interface QuotaApiProvider {
  providerId: string;
  displayName: string;
  providerType: string;
  category?: ProviderCategory;
  enabled: boolean;
  poll: PollState | null;
  windows: LatestSnapshot[];
}

/** GET /api/daemon. */
export interface DaemonStatus {
  running: boolean;
  pid?: number;
  uptimeSec?: number;
  providers?: Array<{
    id: string;
    provider: string;
    displayName: string;
    pollIntervalMs: number;
  }>;
}

/** A provider card's render model. */
export interface CardData {
  providerId: string;
  displayName: string;
  providerType: string;
  category: ProviderCategory;
  enabled: boolean;
  windows: LatestSnapshot[];
  /** Live poll health — null before the first poll. */
  poll: PollState | null;
  /** The most-at-risk window shown as the hero. null when no snapshot yet. */
  primary: LatestSnapshot | null;
}

export type StatusLevel = "ok" | "warn" | "low";
