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
 * Colab grants compute units monthly but they roll over for 90 days rather
 * than resetting on a fixed day. The CLI exposes only the current balance, so
 * the adapter surfaces exactly that as `balance (CU)` and computes no reset
 * time — no monthly bar, no reset-day countdown.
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

export interface ColabUsage {
  currentBalance: number;
  usageRateHourly: number | null;
  activeAssignments: number | null;
}

function roundCu(value: number): number {
  return Math.round(value * 100) / 100;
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

function buildWindows(balance: number): QuotaWindow[] {
  return [
    {
      name: 'balance (CU)',
      kind: 'balance',
      used: 0,
      total: balance,
      unit: 'cu',
      remaining: balance,
      remainingPct: balance > 0 ? 100 : 0,
      resetAt: null,
      unlimited: false,
    },
  ];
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

    return quotaOk('colab', config.id, planLabel(usage), buildWindows(usage.currentBalance));
  },
};
