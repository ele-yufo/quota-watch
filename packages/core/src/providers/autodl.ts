/**
 * autodl.ts — AutoDL pay-as-you-go GPU cloud balance + active rental summary.
 *
 * Official REST API (`https://api.autodl.com`), authenticated with raw
 * `Authorization: <AUTODL_TOKEN>` header (NO "Bearer" prefix — read live from
 * `~/.shell_env` on each poll via `provider-meta.ts` `envVar`, DB as fallback).
 *
 * Verified live 2026-12-14:
 *   POST /api/v1/dev/wallet/balance →
 *     {
 *       "code": "Success",
 *       "data": {
 *         "id": 35540,
 *         "uid": 35540,
 *         "assets": 1091260,
 *         "blocked_asset": 0,
 *         "accumulate": 9408740,
 *         "voucher_balance": 0,
 *         "total_recharge_asset": 10500000
 *       },
 *       "msg": ""
 *     }
 *   Invalid token returns HTTP 200 with `code: "AuthorizeFailed"`.
 *
 * Money units: all monetary fields are in 1/1000 CNY (divide by 1000 for ¥).
 * Only `assets` (and optional `voucher_balance` when > 0) are read — `id` and
 * `uid` are account identifiers, never monetary amounts.
 *
 * Optional best-effort `POST /api/v1/dev/instance/pro/list` surfaces active
 * running GPU count + hourly burn rate in the plan badge (e.g. `1× · ¥1.88/hr`),
 * falling back cleanly to `PAYG` when idle or if the list call fails.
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

const API_BASE = 'https://api.autodl.com';
const BALANCE_URL = `${API_BASE}/api/v1/dev/wallet/balance`;
const INSTANCE_LIST_URL = `${API_BASE}/api/v1/dev/instance/pro/list`;
const MILLI_YUAN = 1000;

export interface AutoDlWalletResponse {
  code?: unknown;
  msg?: unknown;
  data?: {
    assets?: unknown;
    blocked_asset?: unknown;
    voucher_balance?: unknown;
    accumulate?: unknown;
    total_recharge_asset?: unknown;
  } | null;
}

export interface AutoDlInstanceItem {
  status?: unknown;
  payg_price?: unknown;
}

export interface AutoDlInstanceListResponse {
  code?: unknown;
  msg?: unknown;
  data?: {
    list?: unknown;
  } | null;
}

function roundFen(yuan: number): number {
  return Math.round(yuan * 100) / 100;
}

function isAuthFailureCode(code: string, msg: string): boolean {
  return (
    /^authorizefailed$/i.test(code) ||
    /unauthori|auth.*fail|token.*(invalid|expired)|登录超时|重新登录/i.test(`${code} ${msg}`)
  );
}

/**
 * Pure parser for AutoDL `/api/v1/dev/wallet/balance`.
 * Models `balance (CNY)` as current remaining balance (`used: 0, total: remaining`)
 * like DeepSeek/OrcaRouter/Colab so a healthy balance never turns red just
 * because lifetime cumulative spend (`accumulate`) is large.
 */
export function parseAutoDlBalance(
  payload: AutoDlWalletResponse,
):
  | { ok: true; windows: QuotaWindow[] }
  | { ok: false; status: 'auth_expired' | 'error'; error: string } {
  const code = typeof payload.code === 'string' ? payload.code.trim() : '';
  const msg = typeof payload.msg === 'string' ? payload.msg.trim() : '';
  if (code !== 'Success') {
    const detail = msg ? `${code || 'error'}: ${msg}` : code || 'unexpected AutoDL response';
    return {
      ok: false,
      status: isAuthFailureCode(code, msg) ? 'auth_expired' : 'error',
      error: detail,
    };
  }

  const assetsRaw = payload.data?.assets;
  if (typeof assetsRaw !== 'number' || !Number.isFinite(assetsRaw)) {
    return { ok: false, status: 'error', error: 'AutoDL wallet response missing numeric assets' };
  }

  const balance = roundFen(Math.max(0, assetsRaw / MILLI_YUAN));
  const windows: QuotaWindow[] = [
    {
      name: 'balance (CNY)',
      kind: 'balance',
      used: 0,
      total: balance,
      unit: 'cny',
      remaining: balance,
      remainingPct: balance > 0 ? 100 : 0,
      resetAt: null,
      unlimited: false,
    },
  ];

  const voucherRaw = payload.data?.voucher_balance;
  if (typeof voucherRaw === 'number' && Number.isFinite(voucherRaw) && voucherRaw > 0) {
    const voucher = roundFen(voucherRaw / MILLI_YUAN);
    windows.push({
      name: 'voucher (CNY)',
      kind: 'balance',
      used: 0,
      total: voucher,
      unit: 'cny',
      remaining: voucher,
      remainingPct: 100,
      resetAt: null,
      unlimited: false,
    });
  }

  return { ok: true, windows };
}

/** Derive compact plan/activity badge from running AutoDL instances (best-effort). */
export function formatAutoDlPlan(payload: AutoDlInstanceListResponse | null): string {
  if (!payload || payload.code !== 'Success') return 'PAYG';
  const list = payload.data?.list;
  if (!Array.isArray(list)) return 'PAYG';

  let running = 0;
  let hourlyMilliYuan = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const inst = item as AutoDlInstanceItem;
    const status = typeof inst.status === 'string' ? inst.status.toLowerCase() : '';
    if (status === 'running' || status === 'starting') {
      running++;
      if (typeof inst.payg_price === 'number' && Number.isFinite(inst.payg_price) && inst.payg_price > 0) {
        hourlyMilliYuan += inst.payg_price;
      }
    }
  }

  if (running === 0) return 'PAYG';
  const hourlyYuan = hourlyMilliYuan / MILLI_YUAN;
  return hourlyYuan > 0 ? `${running}× · ¥${hourlyYuan.toFixed(2)}/hr` : `${running} active`;
}

export const autodlProvider: ProviderAdapter = {
  id: 'autodl',
  displayName: 'AutoDL',

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    const token = (config.credentials.apiKey ?? config.credentials.token)?.trim();
    if (!token) {
      return quotaError(
        'autodl',
        config,
        'not_configured',
        'No AutoDL token configured — set AUTODL_TOKEN in ~/.shell_env or add it in /setup',
      );
    }

    const headers = {
      // AutoDL expects the raw token directly (no "Bearer" prefix).
      Authorization: token,
      'Content-Type': 'application/json',
    };

    const [balRes, instRes] = await Promise.all([
      fetchJson<AutoDlWalletResponse>(BALANCE_URL, {
        method: 'POST',
        headers,
        body: '{}',
      }),
      fetchJson<AutoDlInstanceListResponse>(INSTANCE_LIST_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ page_index: 1, page_size: 20 }),
      }),
    ]);

    if (!balRes.ok) {
      if (balRes.status === 429) {
        const retryAt =
          balRes.retryAfterMs !== undefined
            ? new Date(Date.now() + balRes.retryAfterMs).toISOString()
            : null;
        return quotaRateLimited('autodl', config, balRes.error, retryAt);
      }
      if (balRes.status !== null) {
        return quotaError('autodl', config, httpStatusToQuotaStatus(balRes.status), balRes.error);
      }
      return quotaError('autodl', config, 'error', balRes.error);
    }

    const parsed = parseAutoDlBalance(balRes.data);
    if (!parsed.ok) {
      return quotaError('autodl', config, parsed.status, parsed.error);
    }

    const plan = formatAutoDlPlan(instRes.ok ? instRes.data : null);
    return quotaOk('autodl', config.id, plan, parsed.windows);
  },
};
