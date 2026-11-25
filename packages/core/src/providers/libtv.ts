/**
 * libtv.ts — LibTV membership credits, on the official libtv CLI's login.
 *
 * The CLI (1.2.0, the current release) reports no credit figure at all —
 * `libtv account info` only names the plan — so there is nothing to shell
 * out to (dreamina.ts's route). Instead this adapter reuses the login the CLI
 * stored and calls the two member endpoints the LibTV web app reads for its
 * credits display (verified live 2026-11):
 *
 *   GET /api/www/member/memberPower/list — one entry per membership package;
 *     currentPower is THIS period's grant {total, balance, expireTime,
 *     nextResetTime}, all epoch seconds
 *   GET /api/www/member/account — account-wide totals in `attr` (usablePower
 *     = every pool: membership + free + recharged, with totalPower / usedPower
 *     / freeUsablePower beside it) and the tier name (accountLevelName)
 *
 * The two answer with different scopes, so each contributes what it knows:
 * the grant as a month-kind usage window with its reset time, the gift pool
 * (drained first — the one spending actually moves) as a progress window, and
 * the account-wide total as a balance window.
 *
 * Auth death never reaches the HTTP status: a dead token still gets 200 with
 * {code: 401, msg: "未登录"} — the envelope code is what decides.
 */
import type { ProviderAdapter } from './types.js';
import type { ProviderConfig, ProviderQuota, QuotaWindow } from '../types.js';
import { fetchJson, httpStatusToQuotaStatus, quotaError, quotaOk } from './base.js';

const API_HOST = 'https://api2.liblib.art';
const POWER_LIST_PATH = '/api/www/member/memberPower/list';
const ACCOUNT_PATH = '/api/www/member/account';
const MEMBER_WINDOW = 'member credits (1mo)';

/** Envelope every LibTV www endpoint answers with; code 0 = success. */
interface Envelope<T> {
  code?: unknown;
  msg?: unknown;
  data?: T;
}

interface MemberPowerList {
  list?: Array<{
    packageName?: unknown;
    currentPower?: {
      total?: unknown;
      balance?: unknown;
      expireTime?: unknown;
      nextResetTime?: unknown;
    } | null;
  }> | null;
}

interface MemberAccount {
  accountLevelName?: unknown;
  name?: unknown;
  attr?: { usablePower?: unknown; totalPower?: unknown; freeUsablePower?: unknown; rechargeUsablePower?: unknown } | null;
}

interface Failure {
  ok: false;
  status: 'auth_expired' | 'error';
  error: string;
}

/** `data` is null when the endpoint has nothing to report (e.g. no membership). */
type ApiResult<T> = { ok: true; data: T | null } | Failure;

/** A usable non-negative count, or null. Number(null) === 0, so the type check
 *  comes first — a missing figure must not read as "all spent". */
function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Epoch seconds → ISO timestamp; null for anything that isn't a usable one. */
function secondsToIso(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const ms = new Date(value * 1000).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

async function callMemberApi<T>(
  path: string,
  token: string,
  webid: string | undefined,
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { token, 'x-language': 'zh' };
  if (webid) headers.webid = webid;
  const res = await fetchJson<Envelope<T>>(`${API_HOST}${path}`, { headers });
  if (!res.ok) {
    return {
      ok: false,
      status: res.status === null ? 'error' : httpStatusToQuotaStatus(res.status),
      error: `GET ${path} failed: ${res.error}`,
    };
  }
  // HTTP 200 is not success: a dead token and server errors both arrive in
  // the envelope body.
  const body: Envelope<T> = res.data ?? {};
  const { code, msg } = body;
  const detail = typeof msg === 'string' && msg.trim() ? msg.trim() : 'no message';
  if (code === 401) {
    return { ok: false, status: 'auth_expired', error: `GET ${path}: LibTV rejected the login (${detail})` };
  }
  if (code !== 0) {
    return { ok: false, status: 'error', error: `GET ${path}: LibTV API error ${String(code)}: ${detail}` };
  }
  return { ok: true, data: body.data ?? null };
}

/** One month-kind window per membership package that has a grant this period, plus the grants' combined size. */
function memberWindows(list: MemberPowerList | null | undefined): {
  windows: QuotaWindow[];
  granted: number;
} {
  const windows: QuotaWindow[] = [];
  let granted = 0;
  for (const member of list?.list ?? []) {
    const grant = member.currentPower;
    const total = count(grant?.total);
    const balance = count(grant?.balance);
    // No current grant (a package that hasn't kicked in yet) contributes
    // nothing; an unparseable one must not read as 0 credits.
    if (!grant || total === null || balance === null) continue;
    // A pool holding more than the grant (a top-up landed in it) reads as
    // unused, never as negative usage.
    const cap = Math.max(total, balance);
    if (cap <= 0) continue;
    granted += cap;
    windows.push({
      // Window names key the snapshot history: two active packages must not collide.
      name: windows.length === 0 ? MEMBER_WINDOW : `${MEMBER_WINDOW} #${windows.length + 1}`,
      kind: 'month',
      used: cap - balance,
      total: cap,
      unit: 'credits',
      remaining: balance,
      remainingPct: (balance / cap) * 100,
      resetAt: secondsToIso(grant.nextResetTime) ?? secondsToIso(grant.expireTime),
      unlimited: false,
    });
  }
  return { windows, granted };
}

/**
 * Gift credits — the pool LibTV drains first. Observed live (2026-11-26): 356
 * credits of generation moved freeUsablePower by exactly that much and left
 * the membership grant untouched at its full 92000, so a bar on the grant
 * alone never moves while gift credits remain. The pool reports no cap of its
 * own; it is what is left of everything outside the grant (totalPower minus
 * the grant).
 */
const GIFT_WINDOW = 'gift credits';

function giftWindow(
  account: MemberAccount | null | undefined,
  granted: number,
): QuotaWindow[] {
  const totalPower = count(account?.attr?.totalPower);
  const free = count(account?.attr?.freeUsablePower);
  const recharge = count(account?.attr?.rechargeUsablePower);
  if (totalPower === null || free === null || recharge === null) return [];
  // A recharge pool has no known cap, so "everything outside the grant" would
  // no longer describe the gift pool — don't guess.
  if (recharge !== 0) return [];
  const total = totalPower - granted;
  if (total <= 0) return [];
  const remaining = Math.min(free, total);
  return [
    {
      name: GIFT_WINDOW,
      // No time-class fits a depletable pool: 'unknown' still renders as a
      // progress bar, which is what makes spending visible at all.
      kind: 'unknown',
      used: total - remaining,
      total,
      unit: 'credits',
      remaining,
      remainingPct: (remaining / total) * 100,
      resetAt: null,
      unlimited: false,
    },
  ];
}

/** Account-wide usable credits — a current remaining amount, so total = remaining (used 0). */
function balanceWindow(account: MemberAccount | null | undefined): QuotaWindow[] {
  const usable = count(account?.attr?.usablePower);
  if (usable === null) return [];
  return [
    {
      name: 'balance (credits)',
      kind: 'balance',
      used: 0,
      total: usable,
      unit: 'credits',
      remaining: usable,
      remainingPct: usable > 0 ? 100 : 0,
      resetAt: null,
      unlimited: false,
    },
  ];
}

function planLabel(
  list: MemberPowerList | null | undefined,
  account: MemberAccount | null | undefined,
): string {
  for (const label of [account?.accountLevelName, account?.name]) {
    if (typeof label === 'string' && label.trim()) return label.trim();
  }
  const packageName = list?.list?.find((m) => typeof m.packageName === 'string' && m.packageName.trim())
    ?.packageName;
  return typeof packageName === 'string' ? packageName.trim() : 'LibTV';
}

export const libtvProvider: ProviderAdapter = {
  id: 'libtv',
  displayName: 'LibTV',
  // Undocumented endpoints backing a balance figure — a ~10s cadence buys nothing.
  minPollIntervalMs: 60_000,

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    const token = config.credentials.token;
    if (!token) {
      return quotaError(
        'libtv',
        config,
        'not_configured',
        'libtv CLI login not found at ~/.libtv/credentials.json — run `libtv login web`',
      );
    }

    const [powers, account] = await Promise.all([
      callMemberApi<MemberPowerList>(POWER_LIST_PATH, token, config.credentials.webid),
      callMemberApi<MemberAccount>(ACCOUNT_PATH, token, config.credentials.webid),
    ]);

    if (!powers.ok || !account.ok) {
      // All or nothing: one window fresh and its sibling stale reads as a
      // complete picture, so a failure on either call fails the poll.
      const failures = ([powers, account] as ApiResult<unknown>[]).filter(
        (r): r is Failure => !r.ok,
      );
      // The same token drives both calls: auth death on either means the
      // login expired, and outranks whatever the other call failed with.
      const auth = failures.find((r) => r.status === 'auth_expired');
      if (auth) {
        return quotaError(
          'libtv',
          config,
          'auth_expired',
          `${auth.error} — run \`libtv login web\` to fix`,
        );
      }
      return quotaError('libtv', config, 'error', failures[0]!.error);
    }

    const { windows: member, granted } = memberWindows(powers.data);
    const windows = [
      ...member,
      ...giftWindow(account.data, granted),
      ...balanceWindow(account.data),
    ];
    if (windows.length === 0) {
      return quotaError(
        'libtv',
        config,
        'error',
        'LibTV member responses carried no parseable credits',
      );
    }
    return quotaOk('libtv', config.id, planLabel(powers.data, account.data), windows);
  },
};
