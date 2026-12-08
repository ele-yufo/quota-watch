/**
 * dreamina.ts — Dreamina (即梦) credit balance via the OFFICIAL dreamina CLI.
 *
 * Not an HTTP client: the API behind `dreamina user_credit` needs request
 * signing (auto_token_md5_sign over an encrypted auth_token blob) that only
 * the CLI implements, and its OAuth token refresh is sealed inside the binary
 * too. So this adapter shells out to the official CLI — it owns signing and
 * refresh — and parses its JSON output. Precedent: antigravity-local.ts
 * likewise reads a local first-party surface instead of the HTTP API.
 *
 * Output shape (verified live 2026-10):
 *   { "total_credit": 5420, "user_id": 1..., "user_name": "", "vip_level": "maestro" }
 * total_credit is the REMAINING balance — same model as deepseek.ts:
 * total = remaining = balance, used 0; the UI renders balance-kind windows
 * as an absolute amount.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ProviderAdapter } from './types.js';
import type { ProviderQuota, ProviderConfig, QuotaWindow } from '../types.js';
import { quotaError, quotaOk } from './base.js';

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 15_000;

// The daemon runs under launchd, whose PATH (/usr/bin:/bin:…) does not
// include ~/.local/bin — resolve the CLI by absolute home path, with an
// optional override from the provider config for non-default installs.
export function resolveDreaminaCli(override?: string): string | null {
  if (override && override.trim()) return override;
  const p = join(homedir(), '.local', 'bin', 'dreamina');
  return existsSync(p) ? p : null;
}

export interface DreaminaCredit {
  /** remaining credits (>= 0) */
  totalCredit: number;
  /** account id; 0 = the CLI answered with an anonymous (logged-out) shape */
  userId: number;
  /** subscription tier label, e.g. "maestro"; empty when the CLI omits it */
  vipLevel: string | null;
}

// Pure parser: stdout → credit. The CLI may print hint lines around the JSON,
// so parse from the first '{' to the last '}'. A missing/negative/unparseable
// balance must NOT degrade to 0 (a fake "bankrupt" — deepseek.ts convention).
export function parseCreditOutput(stdout: string): DreaminaCredit | null {
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: { total_credit?: unknown; user_id?: unknown; vip_level?: unknown };
  try {
    parsed = JSON.parse(stdout.slice(start, end + 1));
  } catch {
    return null;
  }
  // Number(null) === 0 — a null balance must be rejected before the numeric
  // coercion, or a missing field reads as "all spent".
  if (parsed.total_credit == null) return null;
  const totalCredit = Number(parsed.total_credit);
  if (!Number.isFinite(totalCredit) || totalCredit < 0) return null;
  const vipLevel =
    typeof parsed.vip_level === 'string' && parsed.vip_level.trim()
      ? parsed.vip_level
      : null;
  const userId = Number(parsed.user_id);
  return { totalCredit, userId, vipLevel };
}

// ── False-zero guard ───────────────────────────────────────────────────
// Observed live (2026-10): the credit API intermittently returns
// total_credit = 0 for a single poll and the real balance on the next
// (~60s later) — dozens of `0 → previous value` pairs in the snapshot
// history, one flicker to "bankrupt" on the dashboard each time. When a
// zero follows a remembered non-zero balance, substitute that last-known
// value once: the scheduler's change-only DB write turns it into a no-op
// row, so the false zero never lands. A zero that persists across
// consecutive polls is genuine and is written one poll late — you cannot
// spend below zero anyway. Keyed by provider config id.
const lastNonZeroCredit = new Map<string, number>();
const heldZero = new Set<string>();

function guardFalseZero(configId: string, credit: DreaminaCredit): DreaminaCredit {
  if (credit.totalCredit > 0) {
    lastNonZeroCredit.set(configId, credit.totalCredit);
    heldZero.delete(configId);
    return credit;
  }
  const prev = lastNonZeroCredit.get(configId);
  if (prev !== undefined && prev > 0 && !heldZero.has(configId)) {
    heldZero.add(configId);
    return { ...credit, totalCredit: prev };
  }
  // Persistent zero (or no history) — accept it, and keep the hold marker:
  // clearing it here would make the NEXT zero read as fresh again and bounce
  // a genuinely-empty account between 0 and the stale balance forever.
  return credit;
}

/** Reset the false-zero guard state — useful for tests. */
export function _resetCreditGuard(): void {
  lastNonZeroCredit.clear();
  heldZero.clear();
}

// execFile rejects on non-zero exit with the message on stderr; the CLI's
// logged-out failures name login/token. Anything matching is auth death,
// everything else (including timeout) is a plain error.
function isAuthFailure(err: unknown): boolean {
  const text = [
    err instanceof Error ? err.message : String(err),
    (err as { stderr?: string })?.stderr ?? '',
  ]
    .join(' ')
    .toLowerCase();
  return /not logged|login|unauthorized|expired|token/.test(text);
}

/**
 * The CLI is a Go binary: a request that dies on the network path prints Go's
 * wording on stderr, not an errno code. Map it to the code the rest of
 * quota-watch classifies by, so the scheduler retries it and the dashboard
 * says the network is down rather than that this channel's collection broke.
 * Wordings read off the binary against a local stand-in proxy (2026-11-27).
 */
const EOF_WORDING = /\bEOF\b/i;
const GO_NETWORK_ERRORS: Array<[RegExp, string]> = [
  [/connection reset by peer/i, 'ECONNRESET'],
  [/connection refused/i, 'ECONNREFUSED'],
  [/Client\.Timeout exceeded|context deadline exceeded|i\/o timeout/i, 'ETIMEDOUT'],
  [/no such host|server misbehaving/i, 'ENOTFOUND'],
  [EOF_WORDING, 'ECONNRESET'],
];

/**
 * The CLI's own reason for a network-path failure, tagged with that code:
 * `… read: connection reset by peer (ECONNRESET)`. Null when stderr names
 * anything else — only the network wordings are echoed, other stderr can
 * carry account details.
 *
 * Every stderr line is checked, not just the first: the CLI may print a
 * notice before the error. `EOF` is too common a word to trust off a request
 * line, so that one only counts on a line that quotes the request.
 */
function networkFailureMessage(stderr: string): string | null {
  const lines = stderr.split('\n').map((s) => s.trim()).filter(Boolean);
  for (const line of lines) {
    const quotesRequest = /\b(?:Get|Post|Put|Patch|Delete) "https?:\/\//.test(line);
    for (const [pattern, code] of GO_NETWORK_ERRORS) {
      if (!pattern.test(line)) continue;
      if (pattern === EOF_WORDING && !quotesRequest) continue;
      // Go quotes the request before the reason: `Get "https://…": <reason>`
      const reason = line.includes('": ') ? line.slice(line.lastIndexOf('": ') + 3) : '';
      return `dreamina user_credit failed: network path broke${reason ? ` — ${reason.slice(0, 120)}` : ''} (${code})`;
    }
  }
  return null;
}

export const dreaminaProvider: ProviderAdapter = {
  id: 'dreamina',
  displayName: 'Dreamina',
  // Each poll spawns the CLI binary rather than one HTTP request; a balance
  // figure needs no ~10s cadence, so floor the adaptive scheduler at 1 min.
  minPollIntervalMs: 60_000,

  async fetchQuota(config: ProviderConfig): Promise<ProviderQuota> {
    const cli = resolveDreaminaCli(config.credentials.cliPath);
    if (!cli) {
      return quotaError(
        'dreamina',
        config,
        'not_configured',
        'dreamina CLI not found at ~/.local/bin/dreamina (install it or set credentials.cliPath)',
      );
    }

    let stdout: string;
    try {
      const out = await execFileAsync(cli, ['user_credit'], {
        timeout: TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      });
      stdout = out.stdout;
    } catch (err) {
      // A killed process is a timeout even if its leftover stderr mentions
      // login/token — classify by how the process ended, not what it printed
      // before hanging.
      const timedOut = (err as { killed?: boolean })?.killed === true;
      if (timedOut) {
        return quotaError(
          'dreamina',
          config,
          'error',
          `dreamina user_credit timed out after ${TIMEOUT_MS}ms`,
        );
      }
      // The network is asked about BEFORE the login keywords: a connection
      // dropped during the CLI's own token refresh prints something like
      // `refresh token failed: Post "https://…": connection reset by peer`,
      // and the keyword scan alone would file that as a dead login — no
      // early retry, and 采集失败 where every neighbour said the network was down.
      const network = networkFailureMessage((err as { stderr?: string })?.stderr ?? '');
      if (network) return quotaError('dreamina', config, 'error', network);
      if (isAuthFailure(err)) {
        return quotaError(
          'dreamina',
          config,
          'auth_expired',
          `dreamina CLI auth failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return quotaError(
        'dreamina',
        config,
        'error',
        `dreamina user_credit failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const credit = parseCreditOutput(stdout);
    if (!credit) {
      return quotaError(
        'dreamina',
        config,
        'error',
        'no parseable credit balance in dreamina user_credit output',
      );
    }
    // A logged-out CLI exits 0 and answers with an anonymous shape: total 0,
    // user_id 0, empty vip — indistinguishable from a genuinely empty balance
    // unless we check the id. Real accounts always have a positive user_id
    // (live 2026-10: 1241768142318636). Without this the dashboard honestly
    // displays a fake "0 credits".
    if (!Number.isFinite(credit.userId) || credit.userId <= 0) {
      return quotaError(
        'dreamina',
        config,
        'auth_expired',
        'dreamina CLI login expired (anonymous user_id 0) — run `dreamina relogin --headless` to fix',
      );
    }
    const guarded = guardFalseZero(config.id, credit);

    const window: QuotaWindow = {
      name: 'balance (credits)',
      kind: 'balance',
      used: 0,
      total: guarded.totalCredit,
      unit: 'credits',
      remaining: guarded.totalCredit,
      remainingPct: 100,
      resetAt: null,
      unlimited: false,
    };
    return quotaOk('dreamina', config.id, guarded.vipLevel ?? 'Dreamina', [window]);
  },
};
