import type { ProviderAdapter } from './types.js';
import type { ProviderQuota, ProviderConfig, QuotaWindow } from '../types.js';
import { fetchJson, httpStatusToQuotaStatus, quotaError, quotaOk } from './base.js';

// Command Code (GOAT/Pro/Max plans) — internal gateway the CLI's /usage
// overlay reads. Undocumented; endpoints lifted from the command-code npm
// bundle (cli.mjs): Vt={prod:"https://api.commandcode.ai"} + "/alpha/*" paths.
// The web-made API key (user_…, same one the provider API accepts) works here.
const API_BASE = 'https://api.commandcode.ai/alpha';
const CREDITS_URL = `${API_BASE}/billing/credits`;
const SUBSCRIPTIONS_URL = `${API_BASE}/billing/subscriptions`;

interface WindowLimit {
  used?: number;
  cap?: number;
  exceeded?: boolean;
  /** epoch milliseconds */
  resetAt?: number;
}

interface CommandCodeCreditsResponse {
  credits?: {
    monthlyCredits?: number;
    purchasedCredits?: number;
    freeCredits?: number;
  };
  windowLimits?: {
    /** false = pay-as-you-go-only account, no rolling caps */
    limited?: boolean;
    fiveHour?: WindowLimit;
    weekly?: WindowLimit;
  };
}

interface CommandCodeSubscriptionsResponse {
  data?: {
    planId?: string;
    status?: string;
    /** ISO timestamp — monthly billing period end */
    currentPeriodEnd?: string;
  };
}

// Documented monthly credit allowances (commandcode.ai/docs → Usage Limits:
// Go $10, GOAT $70, Pro $80, Max 10× $150, Max 20× $300, Team Pro $40).
// The credits endpoint only reports the REMAINING monthlyCredits, so the cap
// has to come from this table keyed by plan name. Only confidently-named
// plans map; an unknown planId yields no monthly window (skip, don't guess).
const PLAN_MONTHLY_CREDITS: Record<string, number> = {
  'go': 10,
  'goat': 70,
  'pro': 80,
  'max-10': 150,
  'max-20': 300,
  'max-10x': 150,
  'max-20x': 300,
  'team-pro': 40,
};

// Credits are usage-value units (GOAT/Pro: 1 credit ≈ $1 of model usage) —
// keep the raw numbers and the 'credits' unit; never convert to percent.
// `used` must be present: Number(null) === 0 would fabricate an untouched
// window out of a missing field.
function toWindow(
  name: string,
  kind: 'session' | 'week',
  w: WindowLimit,
): QuotaWindow | null {
  if (w.used == null || w.cap == null) return null;
  const used = Number(w.used);
  const total = Number(w.cap);
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return null;
  const remaining = Math.max(0, total - used);
  return {
    name,
    kind,
    used,
    total,
    unit: 'credits',
    remaining,
    remainingPct: (remaining / total) * 100,
    resetAt: epochMsToIso(w.resetAt),
    unlimited: false,
  };
}

// resetAt=0 means no reset instant (live GOAT fiveHour response), and
// out-of-range values (e.g. a ns timestamp) make toISOString() throw and
// would take down the whole poll — drop the reset instant, keep the window.
function epochMsToIso(ms: number | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

// "individual-goat" → "goat"; unknown shapes pass through as-is.
function planFromSubscription(sub: CommandCodeSubscriptionsResponse): string {
  const planId = sub.data?.planId;
  if (!planId) return 'Command Code';
  return planId.replace(/^individual-/, '');
}

// Monthly window from the REMAINING allowance: used = planCap − monthlyCredits
// (verified against live data: 70 − 69.99980435 = 0.00019565 = the 5h/weekly
// used figure on a fresh billing period). monthlyCredits above the tabled cap
// means the table is stale (plan price changed / bonus credits) — skip the
// window rather than report a fabricated total.
function monthlyWindow(
  planName: string,
  monthlyCredits: number | undefined,
  resetAt: string | undefined,
): QuotaWindow | null {
  const cap = PLAN_MONTHLY_CREDITS[planName];
  // monthlyCredits == null must skip the window: Number(null) === 0 would
  // fabricate a fully-spent monthly pool out of a missing field.
  if (monthlyCredits == null) return null;
  const remaining = Number(monthlyCredits);
  if (!Number.isFinite(remaining) || remaining < 0) return null;
  if (cap == null) {
    // Unknown plan/cap: still keep an explicit zero balance as exhausted so
    // the fallback decision matches wrapper's raw monthlyCredits check.
    if (remaining > 0) return null;
    return {
      name: 'monthly (1mo)',
      kind: 'month',
      used: 0,
      total: 0,
      unit: 'credits',
      remaining: 0,
      remainingPct: 0,
      resetAt: resetAt ?? null,
      unlimited: false,
    };
  }
  if (remaining > cap) return null;
  const used = Math.max(0, cap - remaining);
  return {
    name: 'monthly (1mo)',
    kind: 'month',
    used,
    total: cap,
    unit: 'credits',
    remaining,
    remainingPct: (remaining / cap) * 100,
    resetAt: resetAt ?? null,
    unlimited: false,
  };
}

export const commandcodeProvider: ProviderAdapter = {
  id: 'commandcode',
  displayName: 'Command Code',

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    const apiKey = config.credentials.apiKey;
    if (!apiKey) {
      return quotaError('commandcode', config, 'not_configured', 'No API key configured');
    }

    const headers = { Authorization: `Bearer ${apiKey}` };
    // Subscriptions only carries the plan label — its failure must not fail
    // the poll when the credits call (the actual data source) succeeded.
    const [credits, sub] = await Promise.all([
      fetchJson<CommandCodeCreditsResponse>(CREDITS_URL, { headers }),
      fetchJson<CommandCodeSubscriptionsResponse>(SUBSCRIPTIONS_URL, { headers }),
    ]);

    if (!credits.ok) {
      if (credits.status !== null) {
        return quotaError(
          'commandcode',
          config,
          httpStatusToQuotaStatus(credits.status),
          credits.error,
        );
      }
      return quotaError('commandcode', config, 'error', credits.error);
    }

    const windows: QuotaWindow[] = [];
    const limits = credits.data.windowLimits;
    // The no-caps flag short-circuits BEFORE parsing: an upstream response
    // that pairs limited:false with stale window fields must not be reported
    // as rolling caps.
    if (limits?.limited === false) {
      return quotaError(
        'commandcode',
        config,
        'error',
        'account has no rolling window caps (pay-as-you-go only) — nothing to report',
      );
    }
    const fiveHour = toWindow('session (5h)', 'session', limits?.fiveHour ?? {});
    if (fiveHour) windows.push(fiveHour);
    const weekly = toWindow('weekly (7d)', 'week', limits?.weekly ?? {});
    if (weekly) windows.push(weekly);

    if (windows.length === 0) {
      // All caps unparseable — a failed poll, not an empty account (an
      // empty-ok here would mark the provider healthy and prune its history).
      return quotaError(
        'commandcode',
        config,
        'error',
        'no parseable usage windows in response',
      );
    }

    const plan = sub.ok ? planFromSubscription(sub.data) : 'Command Code';
    // The monthly pool is the total allowance the 5h/weekly caps pace; an
    // unknown positive cap (/subscriptions down) degrades to the two rolling
    // windows — never fails the poll. A zero monthly balance stays visible as
    // an exhausted 0/0 window even when subscriptions is down.
    const monthly = monthlyWindow(
      plan,
      credits.data.credits?.monthlyCredits,
      sub.ok ? sub.data.data?.currentPeriodEnd : undefined,
    );
    if (monthly) windows.push(monthly);
    return quotaOk('commandcode', config.id, plan, windows);
  },
};
