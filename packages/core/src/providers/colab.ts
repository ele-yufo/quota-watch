/**
 * colab.ts — Google Colab Compute Units (CU) via the official `colab` CLI.
 *
 * `google-colab-cli` stores its OAuth credentials in the OS keyring under its
 * own Python runtime ACL, so spawning `/usr/bin/security` from Node blocks on
 * macOS Keychain consent. Shelling out to `~/.local/bin/colab --auth oauth2 usage`
 * (the same official-CLI route as dreamina.ts) lets `colab` own keyring access,
 * OAuth token refresh, and the `/tun/m/ccu-info` request directly.
 *
 * Output shape (verified live 2026-11):
 *   Current balance: 1498.34 compute units
 *   Usage rate: 0.00/hr
 *   Active assignments: 0
 *
 * Colab CUs roll over for 90 days rather than resetting monthly. When the user
 * optionally sets `credentials.monthlyCu` (e.g. "2500"), a `monthly (1mo)`
 * progress window is emitted alongside `balance (CU)` (`total >= balance` so
 * rollover above the monthly grant reads as 0 used rather than negative). If
 * `credentials.resetDay` (1–31) is also set, `monthly (1mo).resetAt` tracks the
 * next local-midnight occurrence of that day of the month.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProviderAdapter } from './types.js';
import type { ProviderConfig, ProviderQuota, QuotaWindow } from '../types.js';
import { quotaError, quotaOk } from './base.js';
import { systemProxyEnvAsync } from '../proxy.js';

const TIMEOUT_MS = 25_000;

/** Where the Colab CLI is, or null when there is none to run. */
export function resolveColabCli(override?: string): string | null {
  const custom = override?.trim();
  // A configured path that is not there is "not set up", not a failed poll.
  if (custom) return existsSync(custom) ? custom : null;
  const candidates = [
    join(homedir(), '.local', 'bin', 'colab'),
    '/opt/homebrew/bin/colab',
    '/usr/local/bin/colab',
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

/**
 * What is wrong with the channel's optional settings, in words for the person
 * who typed them — or null when there is nothing. The adapter reads these
 * leniently (an unusable value is ignored); the setup path uses this to
 * refuse them instead of saving a monthly bar that then never appears.
 */
export function validateColabOptions(credentials: Record<string, string>): string | null {
  const cap = credentials.monthlyCu?.trim();
  const day = credentials.resetDay?.trim();
  if (cap && parseMonthlyCap(cap) === null) {
    return `每月 CU 额度要填一个正数（例如 2500），收到的是「${cap}」`;
  }
  if (day && parseResetDay(day) === null) {
    return `每月重置日要填 1–31 的整数（例如 3），收到的是「${day}」`;
  }
  // the reset day only has something to count down to once there is a monthly bar
  if (day && !cap) return '每月重置日要和「每月 CU 额度」一起填，否则没有可倒计时的进度条';
  return null;
}

export interface ColabUsage {
  currentBalance: number;
  usageRateHourly: number | null;
  activeAssignments: number | null;
}

function roundCu(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseMonthlyCap(raw: string | undefined): number | null {
  if (!raw || !raw.trim()) return null;
  const n = Number(raw.trim());
  // Rounded BEFORE the check: "0.001" rounds to 0, and a 0 cap would draw a
  // monthly bar that reads "0% used" whatever the balance.
  return Number.isFinite(n) ? (roundCu(n) > 0 ? roundCu(n) : null) : null;
}

function parseResetDay(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const day = Number(trimmed);
  return Number.isInteger(day) && day >= 1 && day <= 31 ? day : null;
}

function localMonthDayMidnight(year: number, monthIndex: number, targetDay: number): Date {
  // Normalize year/month first so monthIndex = 12 advances cleanly to January.
  const firstOfMonth = new Date(year, monthIndex, 1, 0, 0, 0, 0);
  const lastDay = new Date(firstOfMonth.getFullYear(), firstOfMonth.getMonth() + 1, 0).getDate();
  const clamped = Math.min(Math.max(1, targetDay), lastDay);
  return new Date(firstOfMonth.getFullYear(), firstOfMonth.getMonth(), clamped, 0, 0, 0, 0);
}

/**
 * Next local-midnight ISO timestamp for a monthly billing/reset day (1–31),
 * clamping short months (e.g. 31 → Feb 28/29) instead of overflowing.
 */
export function computeNextResetAt(resetDay: number, now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = now.getMonth();
  const candidate = localMonthDayMidnight(year, month, resetDay);
  if (candidate.getTime() > now.getTime()) {
    return candidate.toISOString();
  }
  return localMonthDayMidnight(year, month + 1, resetDay).toISOString();
}

export function parseColabUsage(stdout: string): ColabUsage | null {
  // Signed: a balance run below zero prints with a minus, and an unsigned
  // pattern would have read "-12.34" as 12.34.
  const balanceMatch = stdout.match(/Current balance:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*compute units/i);
  if (!balanceMatch) return null;
  const parsed = Number(balanceMatch[1]);
  if (!Number.isFinite(parsed)) return null;
  // shown as nothing left, never as a negative amount of quota
  const currentBalance = Math.max(0, parsed);

  const rateMatch = stdout.match(/Usage rate:\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*hr/i);
  const usageRateHourly =
    rateMatch && Number.isFinite(Number(rateMatch[1])) ? Number(rateMatch[1]) : null;

  const activeMatch = stdout.match(/Active assignments:\s*(\d+)/i);
  const activeAssignments =
    activeMatch && Number.isFinite(Number(activeMatch[1])) ? Number(activeMatch[1]) : null;

  return {
    currentBalance: roundCu(currentBalance),
    usageRateHourly,
    activeAssignments,
  };
}

function planLabel(usage: ColabUsage): string {
  const count = usage.activeAssignments ?? 0;
  const rate = usage.usageRateHourly ?? 0;
  if (count > 0) {
    return rate > 0 ? `${count}× · ${rate.toFixed(2)}/hr` : `${count} active`;
  }
  return 'Colab';
}

function buildWindows(
  balance: number,
  monthlyCap: number | null,
  monthlyResetAt: string | null,
): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  if (monthlyCap !== null) {
    const total = Math.max(monthlyCap, balance);
    const used = roundCu(Math.max(0, total - balance));
    windows.push({
      name: 'monthly (1mo)',
      kind: 'month',
      used,
      total,
      unit: 'cu',
      remaining: balance,
      remainingPct: total > 0 ? (balance / total) * 100 : 0,
      resetAt: monthlyResetAt,
      unlimited: false,
    });
  }
  windows.push({
    name: 'balance (CU)',
    kind: 'balance',
    used: 0,
    total: balance,
    unit: 'cu',
    remaining: balance,
    remainingPct: balance > 0 ? 100 : 0,
    resetAt: null,
    unlimited: false,
  });
  return windows;
}

/**
 * The CLI's transport failures, by the names Python's networking stack gives
 * them. Each maps to the errno-style code the rest of quota-watch classifies
 * by, so the scheduler retries and the dashboard says the network is down.
 * These are exception and error names, never words an ordinary sentence
 * contains — which is what lets them be asked about before the login
 * keywords (see fetchQuota).
 */
const PYTHON_NETWORK_ERRORS: Array<[RegExp, string]> = [
  [/ConnectionResetError|Connection reset by peer|SSLEOFError|UNEXPECTED_EOF_WHILE_READING|RemoteDisconnected/i, 'ECONNRESET'],
  [/ConnectionRefusedError|Connection refused/i, 'ECONNREFUSED'],
  [/ConnectTimeoutError|ReadTimeoutError|\bTimeoutError\b/i, 'ETIMEDOUT'],
  [/NameResolutionError|gaierror|nodename nor servname|Temporary failure in name resolution/i, 'ENOTFOUND'],
  // the local proxy failing to open a tunnel to its upstream node
  [/ProxyError|Tunnel connection failed/i, 'ECONNRESET'],
  [/BrokenPipeError|Broken pipe/i, 'EPIPE'],
  [/ConnectionAbortedError/i, 'ECONNABORTED'],
  [/No route to host/i, 'EHOSTUNREACH'],
  [/Network is unreachable/i, 'ENETUNREACH'],
];

function networkFailureMessage(text: string): string | null {
  for (const [pattern, code] of PYTHON_NETWORK_ERRORS) {
    if (pattern.test(text)) {
      return `colab usage failed: network path broke (${code})`;
    }
  }
  return null;
}

function isAuthFailure(text: string): boolean {
  return /to authorize colab-cli|after approving|enter the authorization code|code_challenge=|invalid_grant|expired or revoked|401\s+client error|\bunauthorized\b/i.test(
    text,
  );
}

/**
 * The last line of a Python traceback — the exception itself. The first
 * characters of a traceback are `Traceback (most recent call last):` and
 * file paths; read from the top, a 240-character cut never reached the reason.
 */
export function failureReason(stderr: string, message: string): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  return (last || message || 'unknown error').slice(0, 240);
}

async function execColabUsage(cli: string): Promise<{ stdout: string; stderr: string }> {
  // Off the event loop: `scutil` is a subprocess, and this adapter runs once
  // a minute on the same loop as the API server and every other channel.
  const env = await systemProxyEnvAsync(process.env);
  return new Promise((resolve, reject) => {
    const child = execFile(
      cli,
      ['--auth', 'oauth2', 'usage'],
      { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024, env },
      (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(err, { stdout, stderr }));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
    // Close stdin immediately so an expired login hitting `input()` fails fast
    // with EOF instead of hanging until TIMEOUT_MS.
    child.stdin?.end();
  });
}

export const colabProvider: ProviderAdapter = {
  id: 'colab',
  displayName: 'Google Colab',
  // Each poll spawns the Python CLI (~4s); 1 min keeps overhead low while
  // still tracking active GPU burn.
  minPollIntervalMs: 60_000,

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    const cli = resolveColabCli(config.credentials.cliPath);
    if (!cli) {
      return quotaError(
        'colab',
        config,
        'not_configured',
        'colab CLI not found at ~/.local/bin/colab (install google-colab-cli or set credentials.cliPath)',
      );
    }

    let stdout: string;
    try {
      const out = await execColabUsage(cli);
      stdout = out.stdout;
    } catch (err) {
      const e = err as { killed?: boolean; stdout?: string; stderr?: string; message?: string };
      if (e?.killed === true) {
        return quotaError(
          'colab',
          config,
          'error',
          `colab usage timed out after ${TIMEOUT_MS}ms`,
        );
      }
      const combined = [e?.message ?? String(err), e?.stderr ?? '', e?.stdout ?? ''].join('\n');
      // The network is asked about FIRST. The CLI's token refresh fails on a
      // dropped connection exactly as it does on a dead login, and it falls
      // through to its authorization prompt either way — so a blip at
      // refresh time printed both, and reading the login keywords first filed
      // it as a dead login: no early retry, and "sign in again" on screen
      // while the login was fine. A real dead login raises no transport error.
      const network = networkFailureMessage(combined);
      if (network) return quotaError('colab', config, 'error', network);
      if (isAuthFailure(combined)) {
        return quotaError(
          'colab',
          config,
          'auth_expired',
          'Colab CLI OAuth login expired — run `colab usage` in terminal to sign in',
        );
      }
      return quotaError('colab', config, 'error', `colab usage failed: ${failureReason(e?.stderr ?? '', e?.message ?? '')}`);
    }

    const usage = parseColabUsage(stdout);
    if (!usage) {
      return quotaError(
        'colab',
        config,
        'error',
        'no parseable compute unit balance in colab usage output',
      );
    }

    const monthlyCap = parseMonthlyCap(config.credentials.monthlyCu);
    const resetDay = parseResetDay(config.credentials.resetDay);
    const monthlyResetAt = monthlyCap !== null && resetDay !== null ? computeNextResetAt(resetDay) : null;
    return quotaOk(
      'colab',
      config.id,
      planLabel(usage),
      buildWindows(usage.currentBalance, monthlyCap, monthlyResetAt),
    );
  },
};
