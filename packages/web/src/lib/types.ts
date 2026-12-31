/**
 * Client-side types — mirrored from packages/core so we never pull
 * better-sqlite3 into the browser bundle. Keep in sync with
 * core windows.ts (WindowKind) and api-server.ts (QuotaApiProvider).
 */

/** Mirror of core WindowKind. */
export type WindowKind = 'session' | 'day' | 'week' | 'month' | 'balance' | 'unknown';

/** Mirror of core ProviderCategory — drives the quota tabs. */
export type ProviderCategory = 'llm' | 'media' | 'gpu';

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
  slots: { stepMin: number; list: TokenSlot[] };
}
export interface TokenSlot {
  at: string;
  tokens: Record<string, number>;
  equivalent: Record<string, number>;
  calls: Record<string, number>;
}
/** What a balance was used for in thirty days: some are left alone for a week and then spent
    in an afternoon. `days` are those on which there was something to spend. */
export type Pace = { spent: number; days: number; high: number };
/** One line per account: its main limit or balance over the last seven days. */
export type Trends = Record<
  string,
  { name: string; points: [time: number, value: number][]; month?: Pace }
>;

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
