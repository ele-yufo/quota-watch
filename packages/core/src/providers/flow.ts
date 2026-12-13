/**
 * flow.ts — Google Flow generation credits via the local `flow` CLI.
 *
 * The `flow` wrapper (`~/.local/bin/flow`) owns FLOWPROXY_URL resolution, loads
 * FLOWPROXY_API_KEY from `~/.shell_env`, and exempts the Tailscale FlowProxy
 * address from system HTTP proxies before querying `/v1/flow/capabilities`.
 * Shelling out to `flow credits --detail` (~120ms) reuses that exact contract
 * and stays insulated from backend URL or pool-accounting changes.
 *
 * Output shape (schema `flow.result.v2`, verified live 2026-12):
 *   {
 *     "schema": "flow.result.v2",
 *     "ok": true,
 *     "command": "credits",
 *     "data": {
 *       "balance": 12458,
 *       "known_balance": 12458,
 *       "reserved": 0,
 *       "schedulable": 12458,
 *       "accounts_ready": 2,
 *       "accounts_total": 2,
 *       "available": true,
 *       "accounts": [
 *         { "id": "23", "tier": "PAYGATE_TIER_ONE", "credits": 1050, "ready": 1, "enabled": 1 },
 *         { "id": "27", "tier": "PAYGATE_TIER_TWO", "credits": 11408, "ready": 1, "enabled": 1 }
 *       ]
 *     }
 *   }
 *
 * Note: `flow credits` catches FlowProxy errors and still exits 0 with
 * `ok: true` and `data.error` set (`flowproxy_unreachable`,
 * `flowproxy_unauthorized`, `missing_api_key`, `missing_backend_url`), so
 * error handling must inspect the JSON envelope even on exit code 0.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProviderAdapter } from './types.js';
import type { ProviderConfig, ProviderQuota, QuotaWindow } from '../types.js';
import { quotaError, quotaOk } from './base.js';

const TIMEOUT_MS = 15_000;

/** Where the flow CLI is, or null when there is none to run. */
export function resolveFlowCli(override?: string): string | null {
  const custom = override?.trim();
  // A configured path that is not there is "not set up", not a failed poll.
  if (custom) return existsSync(custom) ? custom : null;
  const candidates = [
    join(homedir(), '.local', 'bin', 'flow'),
    '/opt/homebrew/bin/flow',
    '/usr/local/bin/flow',
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

export interface FlowAccountSnapshot {
  id: string;
  tier: string | null;
  credits: number | null;
  ready: boolean;
  enabled: boolean;
}

export interface FlowCreditsSnapshot {
  balance: number | null;
  knownBalance: number | null;
  reserved: number;
  accountsReady: number;
  accountsTotal: number;
  available: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  accounts: FlowAccountSnapshot[];
}

function nonNegativeNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, value);
}

function nonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

/**
 * Pure parser: `flow credits --detail` stdout → snapshot.
 * Parses from the first `{` to the last `}` in case wrapper scripts print
 * diagnostics around the JSON. Rejects non-JSON and unexpected shapes.
 */
export function parseFlowCredits(stdout: string): FlowCreditsSnapshot | null {
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start < 0 || end <= start) return null;

  let parsed: {
    ok?: unknown;
    error?: { code?: unknown; message?: unknown } | null;
    data?: {
      balance?: unknown;
      known_balance?: unknown;
      reserved?: unknown;
      accounts_ready?: unknown;
      accounts_total?: unknown;
      available?: unknown;
      error?: unknown;
      accounts?: unknown;
    } | null;
  };
  try {
    parsed = JSON.parse(stdout.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;

  if (parsed.ok === false) {
    const code = typeof parsed.error?.code === 'string' && parsed.error.code.trim()
      ? parsed.error.code.trim()
      : 'flow_cli_error';
    const message = typeof parsed.error?.message === 'string' && parsed.error.message.trim()
      ? parsed.error.message.trim()
      : null;
    return {
      balance: null,
      knownBalance: null,
      reserved: 0,
      accountsReady: 0,
      accountsTotal: 0,
      available: false,
      errorCode: code,
      errorMessage: message,
      accounts: [],
    };
  }

  const data = parsed.data;
  if (!data || typeof data !== 'object') return null;

  const rawAccounts = Array.isArray(data.accounts) ? data.accounts : [];
  const accounts: FlowAccountSnapshot[] = [];
  for (const item of rawAccounts) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    const rawId = a.id;
    const id = typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId).trim() : '';
    if (!id) continue;
    const tier = typeof a.tier === 'string' && a.tier.trim() ? a.tier.trim() : null;
    accounts.push({
      id,
      tier,
      credits: nonNegativeNumber(a.credits),
      ready: a.ready === 1 || a.ready === true,
      enabled: a.enabled === undefined ? true : a.enabled === 1 || a.enabled === true,
    });
  }

  const errorCode =
    typeof data.error === 'string' && data.error.trim() ? data.error.trim() : null;
  const accountsTotal = nonNegativeInt(data.accounts_total) ?? accounts.length;
  const accountsReady =
    nonNegativeInt(data.accounts_ready) ?? accounts.filter((a) => a.ready).length;

  return {
    balance: nonNegativeNumber(data.balance),
    knownBalance: nonNegativeNumber(data.known_balance),
    reserved: nonNegativeNumber(data.reserved) ?? 0,
    accountsReady,
    accountsTotal,
    available: Boolean(data.available),
    errorCode,
    errorMessage: null,
    accounts,
  };
}

/** Normalize FlowProxy's PAYGATE_TIER_* constants into short display names. */
export function formatFlowTier(tier: string | null): string | null {
  if (!tier) return null;
  const upper = tier.trim().toUpperCase();
  if (!upper) return null;
  if (upper === 'PAYGATE_TIER_TWO' || upper.includes('ULTRA')) return 'Ultra';
  if (upper === 'PAYGATE_TIER_ONE' || upper.includes('PRO')) return 'Pro';
  return tier.trim();
}

/**
 * Per-account balance window name.
 * Must sort alphabetically AFTER `'balance (credits)'` so the total balance
 * always anchors the left-most column across every surface (sortSnapshotsForDisplay
 * breaks same-kind ties with `windowName.localeCompare`).
 */
function accountWindowName(account: FlowAccountSnapshot): string {
  const idPart = /^\d+$/.test(account.id) ? `#${account.id}` : account.id;
  const tier = formatFlowTier(account.tier);
  if (!tier) return `id ${idPart}`;
  const lower = tier.toLowerCase();
  // Keep every prefix lexically > "balance" (e.g. "pro #23", "ultra #27").
  const prefix = lower.localeCompare('balance (credits)') > 0 ? lower : `tier ${lower}`;
  return `${prefix} ${idPart}`;
}

function buildWindows(snapshot: FlowCreditsSnapshot, totalBalance: number): QuotaWindow[] {
  const windows: QuotaWindow[] = [
    {
      name: 'balance (credits)',
      kind: 'balance',
      used: 0,
      total: totalBalance,
      unit: 'credits',
      remaining: totalBalance,
      remainingPct: totalBalance > 0 ? 100 : 0,
      resetAt: null,
      unlimited: false,
    },
  ];

  const knownAccounts = snapshot.accounts.filter(
    (a): a is FlowAccountSnapshot & { credits: number } => a.credits !== null,
  );
  // Single account would only duplicate the total window.
  if (knownAccounts.length > 1) {
    const seen = new Map<string, number>();
    for (const acc of knownAccounts) {
      const base = accountWindowName(acc);
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      const name = count === 1 ? base : `${base} (${count})`;
      windows.push({
        name,
        kind: 'balance',
        used: 0,
        total: acc.credits,
        unit: 'credits',
        remaining: acc.credits,
        remainingPct: acc.credits > 0 ? 100 : 0,
        resetAt: null,
        unlimited: false,
      });
    }
  }
  return windows;
}

function planLabel(snapshot: FlowCreditsSnapshot): string {
  const knownCount = snapshot.accounts.filter((a) => a.credits !== null).length;
  const total = snapshot.accountsTotal;
  if (total > 0 && knownCount > 0 && knownCount < total) {
    return `${knownCount}/${total} known`;
  }
  if (total > 0 && snapshot.accountsReady < total) {
    return `${snapshot.accountsReady}/${total} ready`;
  }
  if (total === 1) {
    const tier = formatFlowTier(snapshot.accounts[0]?.tier ?? null);
    if (tier) return tier;
  }
  if (total > 1) return `${total} accounts`;
  return 'Flow';
}

const PYTHON_NETWORK_ERRORS: Array<[RegExp, string]> = [
  [/ConnectionResetError|Connection reset by peer|SSLEOFError|RemoteDisconnected/i, 'ECONNRESET'],
  [/ConnectionRefusedError|Connection refused/i, 'ECONNREFUSED'],
  [/ConnectTimeoutError|ReadTimeoutError|\bTimeoutError\b/i, 'ETIMEDOUT'],
  [/NameResolutionError|gaierror|nodename nor servname|Temporary failure in name resolution/i, 'ENOTFOUND'],
  [/BrokenPipeError|Broken pipe/i, 'EPIPE'],
  [/ConnectionAbortedError/i, 'ECONNABORTED'],
  [/No route to host/i, 'EHOSTUNREACH'],
  [/Network is unreachable/i, 'ENETUNREACH'],
];

function networkFailureMessage(text: string): string | null {
  for (const [pattern, code] of PYTHON_NETWORK_ERRORS) {
    if (pattern.test(text)) {
      return `flow credits failed: network path broke (${code})`;
    }
  }
  return null;
}

function failureReason(stderr: string, message: string): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  return (last || message || 'unknown error').slice(0, 240);
}

function mapFlowError(
  config: ProviderConfig,
  code: string,
  detail: string | null,
): ProviderQuota {
  if (code === 'missing_backend_url' || code === 'missing_api_key') {
    return quotaError(
      'flow',
      config,
      'not_configured',
      detail ?? `flow CLI not configured (${code}) — set FLOWPROXY_URL / FLOWPROXY_API_KEY in ~/.shell_env`,
    );
  }
  if (code === 'flowproxy_unauthorized') {
    return quotaError(
      'flow',
      config,
      'auth_expired',
      detail ?? 'FlowProxy rejected FLOWPROXY_API_KEY (flowproxy_unauthorized)',
    );
  }
  if (code === 'flowproxy_unreachable') {
    // Trailing errno code lets isNetworkFailure() classify this as a network
    // path failure (quick 10s retry + "网络不通" instead of "采集失败").
    return quotaError(
      'flow',
      config,
      'error',
      `flow credits failed: FlowProxy unreachable (ECONNREFUSED)`,
    );
  }
  return quotaError(
    'flow',
    config,
    'error',
    `flow credits failed: ${detail ? `${code} — ${detail}` : code}`,
  );
}

async function execFlowCredits(cli: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      cli,
      ['credits', '--detail'],
      { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(err, { stdout, stderr }));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
    child.stdin?.end();
  });
}

export const flowProvider: ProviderAdapter = {
  id: 'flow',
  displayName: 'Google Flow',
  // Each poll spawns the local CLI wrapper (~120ms); 1 min matches Colab / Dreamina / LibTV.
  minPollIntervalMs: 60_000,

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    const cli = resolveFlowCli(config.credentials.cliPath);
    if (!cli) {
      return quotaError(
        'flow',
        config,
        'not_configured',
        'flow CLI not found at ~/.local/bin/flow (install flow-cli or set credentials.cliPath)',
      );
    }

    let stdout: string;
    try {
      const out = await execFlowCredits(cli);
      stdout = out.stdout;
    } catch (err) {
      const e = err as { killed?: boolean; stdout?: string; stderr?: string; message?: string };
      if (e?.killed === true) {
        return quotaError(
          'flow',
          config,
          'error',
          `flow credits timed out after ${TIMEOUT_MS}ms`,
        );
      }
      // Check structured JSON error on stdout before falling back to stderr text.
      if (typeof e?.stdout === 'string' && e.stdout.includes('{')) {
        const parsed = parseFlowCredits(e.stdout);
        if (parsed?.errorCode) {
          return mapFlowError(config, parsed.errorCode, parsed.errorMessage);
        }
      }
      const combined = [e?.message ?? String(err), e?.stderr ?? '', e?.stdout ?? ''].join('\n');
      const network = networkFailureMessage(combined);
      if (network) return quotaError('flow', config, 'error', network);
      return quotaError(
        'flow',
        config,
        'error',
        `flow credits failed: ${failureReason(e?.stderr ?? '', e?.message ?? '')}`,
      );
    }

    const snapshot = parseFlowCredits(stdout);
    if (!snapshot) {
      return quotaError(
        'flow',
        config,
        'error',
        'no parseable credit balance in flow credits output',
      );
    }
    if (snapshot.errorCode) {
      return mapFlowError(config, snapshot.errorCode, snapshot.errorMessage);
    }

    const hasKnownAccount = snapshot.accounts.some((a) => a.credits !== null);
    const totalBalance =
      snapshot.balance !== null
        ? snapshot.balance
        : hasKnownAccount && snapshot.knownBalance !== null
          ? snapshot.knownBalance
          : null;

    if (totalBalance === null) {
      return quotaError(
        'flow',
        config,
        'error',
        snapshot.accountsTotal === 0
          ? 'FlowProxy reported no accounts'
          : 'FlowProxy returned no credit balance for any account',
      );
    }

    return quotaOk('flow', config.id, planLabel(snapshot), buildWindows(snapshot, totalBalance));
  },
};
