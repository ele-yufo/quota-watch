/**
 * antigravity.ts — Antigravity quota via the official `agy` CLI (`agy usage --json`).
 *
 * Uses Google's unmodified official CLI binary and its documented script
 * interface (`agy usage --json`, Antigravity CLI v1.5.22+) — no desktop IDE
 * required, no process scraping, and no extracted OAuth tokens. The `agy`
 * binary owns its own OS keyring/token-file login (`agy login`) and refresh.
 *
 * Output shape (verified live 2026-12-14 on macOS + headless Linux):
 *   {
 *     "conversation_id": "",
 *     "status": "SUCCESS",
 *     "command": {
 *       "name": "usage",
 *       "data": {
 *         "groups": [
 *           {
 *             "name": "Gemini Models",
 *             "buckets": [
 *               {
 *                 "id": "gemini-weekly",
 *                 "window": "weekly",
 *                 "remaining_fraction": 0.7316,
 *                 "reset_time": "2026-12-19T21:54:00Z"
 *               },
 *               {
 *                 "id": "gemini-5h",
 *                 "window": "5h",
 *                 "remaining_fraction": 0.9083,
 *                 "reset_time": "2026-12-14T06:59:02Z"
 *               }
 *             ]
 *           }
 *         ]
 *       }
 *     }
 *   }
 *
 * Poll floor: 5 minutes (same conservative discipline as Claude Code) because
 * each invocation hits Google's backend and spawns the CLI (~5–6s).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProviderAdapter } from './types.js';
import type { ProviderConfig, ProviderQuota, QuotaWindow } from '../types.js';
import { percentWindow, quotaError, quotaOk, quotaRateLimited } from './base.js';
import { systemProxyEnvAsync } from '../proxy.js';

const TIMEOUT_MS = 25_000;
const MIN_POLL_INTERVAL_MS = 5 * 60_000;

/** Where the official `agy` CLI is installed, or null if absent. */
export function resolveAgyCli(override?: string): string | null {
  const custom = override?.trim();
  if (custom) return existsSync(custom) ? custom : null;
  const candidates = [
    join(homedir(), '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

export interface AgyQuotaBucket {
  group: string;
  bucketId: string;
  window: string;
  remainingFraction: number;
  resetTime?: string;
}

export type ParseAgyUsageResult =
  | { ok: true; buckets: AgyQuotaBucket[] }
  | { ok: false; error: string };

/**
 * Pure parser for `agy usage --json` stdout.
 * Extracts the JSON object between the first `{` and last `}` in case any
 * CLI banner or spinner output surrounds it.
 */
export function parseAgyUsage(stdout: string): ParseAgyUsageResult {
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return { ok: false, error: 'agy usage returned non-JSON output' };
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(stdout.slice(start, end + 1));
    if (!raw || typeof raw !== 'object') {
      return { ok: false, error: 'agy usage JSON root is not an object' };
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    return { ok: false, error: 'agy usage returned invalid JSON' };
  }

  const status = typeof parsed.status === 'string' ? parsed.status.trim() : '';
  if (status && status.toUpperCase() !== 'SUCCESS') {
    const detail =
      (typeof parsed.error === 'string' && parsed.error.trim()) ||
      (typeof parsed.response === 'string' && parsed.response.trim()) ||
      `status ${status}`;
    return { ok: false, error: `agy usage failed: ${detail}` };
  }

  const command = parsed.command as { data?: { groups?: unknown } } | undefined;
  const groups = command?.data?.groups;
  if (!Array.isArray(groups)) {
    const detail =
      typeof parsed.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : 'agy usage output missing command.data.groups';
    return { ok: false, error: detail };
  }

  const buckets: AgyQuotaBucket[] = [];
  for (const g of groups) {
    if (!g || typeof g !== 'object') continue;
    const groupObj = g as { name?: unknown; displayName?: unknown; buckets?: unknown };
    const groupName =
      typeof groupObj.name === 'string'
        ? groupObj.name
        : typeof groupObj.displayName === 'string'
          ? groupObj.displayName
          : 'unknown';
    if (!Array.isArray(groupObj.buckets)) continue;
    for (const b of groupObj.buckets) {
      if (!b || typeof b !== 'object') continue;
      const bucket = b as {
        id?: unknown;
        bucketId?: unknown;
        window?: unknown;
        remaining_fraction?: unknown;
        remainingFraction?: unknown;
        reset_time?: unknown;
        resetTime?: unknown;
      };
      const frac =
        typeof bucket.remaining_fraction === 'number'
          ? bucket.remaining_fraction
          : typeof bucket.remainingFraction === 'number'
            ? bucket.remainingFraction
            : null;
      if (frac === null || !Number.isFinite(frac)) continue;
      const bucketId =
        typeof bucket.id === 'string'
          ? bucket.id
          : typeof bucket.bucketId === 'string'
            ? bucket.bucketId
            : 'unknown';
      const win = typeof bucket.window === 'string' ? bucket.window : 'unknown';
      const resetRaw =
        typeof bucket.reset_time === 'string'
          ? bucket.reset_time
          : typeof bucket.resetTime === 'string'
            ? bucket.resetTime
            : undefined;
      buckets.push({
        group: groupName,
        bucketId,
        window: win,
        remainingFraction: frac,
        resetTime: resetRaw && resetRaw.trim() ? resetRaw.trim() : undefined,
      });
    }
  }

  return { ok: true, buckets };
}

export function buildAntigravityWindows(buckets: AgyQuotaBucket[]): QuotaWindow[] {
  const familyOfBucket = (b: AgyQuotaBucket): 'Gemini' | 'Claude+GPT' =>
    /gemini/i.test(b.group) || /gemini/i.test(b.bucketId) ? 'Gemini' : 'Claude+GPT';

  const windows: QuotaWindow[] = [];
  for (const b of buckets) {
    const family = familyOfBucket(b);
    const usedPct =
      Math.round((1 - Math.max(0, Math.min(1, b.remainingFraction))) * 10000) / 100;
    if (b.window === '5h') {
      windows.push(percentWindow(`${family} (5h)`, 'session', usedPct, b.resetTime ?? null));
    } else if (b.window === 'weekly') {
      windows.push(percentWindow(`${family} (weekly)`, 'week', usedPct, b.resetTime ?? null));
    }
  }
  return windows;
}

const AUTH_ERROR_RE =
  /not logged in|unauthenticated|sign in|login required|re-?auth|invalid_grant|unauthorized|token expired|agy login|\b401\b/i;
const RATE_LIMIT_RE = /rate[- ]?limit|too many requests|resource_exhausted|\b429\b/i;

function runAgyCli(
  cli: string,
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; error: NodeJS.ErrnoException | null }> {
  return new Promise((resolve) => {
    execFile(
      cli,
      ['usage', '--json'],
      { timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, env },
      (error, stdout, stderr) => {
        resolve({
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          error: error as NodeJS.ErrnoException | null,
        });
      },
    );
  });
}

function classifyFailure(
  config: ProviderConfig,
  detail: string,
): ProviderQuota {
  if (AUTH_ERROR_RE.test(detail)) {
    return quotaError(
      'antigravity',
      config,
      'auth_expired',
      `Antigravity CLI is signed out — run \`agy login\` (${detail})`,
    );
  }
  if (RATE_LIMIT_RE.test(detail)) {
    return quotaRateLimited('antigravity', config, detail, null);
  }
  return quotaError('antigravity', config, 'error', detail);
}

export const antigravityProvider: ProviderAdapter = {
  id: 'antigravity',
  displayName: 'Antigravity',
  // Official `agy usage --json` queries the backend on each run (~5–6s);
  // keep a conservative 5-minute floor (same discipline as Claude Code).
  minPollIntervalMs: MIN_POLL_INTERVAL_MS,

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    const cli = resolveAgyCli(config.credentials.cliPath);
    if (!cli) {
      return quotaError(
        'antigravity',
        config,
        'not_configured',
        'agy CLI not found (~/.local/bin/agy) — install Antigravity CLI and run `agy login`',
      );
    }

    const proxyEnv = await systemProxyEnvAsync();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...proxyEnv,
      NO_COLOR: '1',
      TERM: 'dumb',
    };

    const { stdout, stderr, error } = await runAgyCli(cli, env);
    if (error) {
      if (error.code === 'ENOENT') {
        return quotaError(
          'antigravity',
          config,
          'not_configured',
          `agy CLI not executable at ${cli} — install Antigravity CLI and run \`agy login\``,
        );
      }
      if ((error as { killed?: boolean; signal?: string }).killed) {
        return quotaError(
          'antigravity',
          config,
          'error',
          `agy usage timed out after ${TIMEOUT_MS}ms`,
        );
      }
      // `agy` may still print a structured JSON error on stdout even on non-zero exit
      const parsedOnErr = stdout.trim() ? parseAgyUsage(stdout) : null;
      const detail =
        (parsedOnErr && !parsedOnErr.ok ? parsedOnErr.error : null) ||
        stderr.trim() ||
        stdout.trim() ||
        error.message;
      return classifyFailure(config, detail);
    }

    const parsed = parseAgyUsage(stdout);
    if (!parsed.ok) {
      const detail = stderr.trim() ? `${parsed.error}: ${stderr.trim()}` : parsed.error;
      return classifyFailure(config, detail);
    }

    const windows = buildAntigravityWindows(parsed.buckets);
    if (windows.length === 0) {
      return quotaError(
        'antigravity',
        config,
        'error',
        'agy usage returned no quota buckets',
      );
    }

    return quotaOk('antigravity', config.id, 'antigravity', windows);
  },
};
