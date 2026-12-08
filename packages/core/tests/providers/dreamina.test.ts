import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ProviderConfig } from '../../src/types.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal()),
  execFile: vi.fn(),
}));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal()),
  existsSync: vi.fn(() => true),
}));

const { dreaminaProvider, parseCreditOutput, _resetCreditGuard } = await import(
  '../../src/providers/dreamina.js'
);
const { isNetworkFailure } = await import('../../src/providers/base.js');
const { execFile } = await import('node:child_process');
const { existsSync } = await import('node:fs');

const execFileMock = vi.mocked(execFile);
const existsSyncMock = vi.mocked(existsSync);

// util.promisify's default wrapper resolves via the trailing callback only —
// mockResolvedValue would leave it pending forever. Mock in callback style.
function mockCliOk(stdout: string): void {
  execFileMock.mockImplementation(((...args: unknown[]) => {
    const cb = args[args.length - 1] as (
      err: Error | null,
      out: { stdout: string; stderr: string },
    ) => void;
    cb(null, { stdout, stderr: '' });
  }) as never);
}

function mockCliFail(err: Error & { stderr?: string; killed?: boolean }): void {
  execFileMock.mockImplementation(((...args: unknown[]) => {
    const cb = args[args.length - 1] as (err: Error | null) => void;
    cb(err);
  }) as never);
}

function makeConfig(overrides?: Partial<ProviderConfig>): ProviderConfig {
  return {
    id: 'dreamina-main',
    provider: 'dreamina',
    displayName: 'Dreamina',
    credentials: { cliPath: '/fake/dreamina' },
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

// Real `dreamina user_credit` output shape (verified live 2026-10).
const REAL_OUTPUT = JSON.stringify({
  total_credit: 5420,
  user_id: 1241768142318636,
  user_name: '',
  vip_level: 'maestro',
});

describe('parseCreditOutput', () => {
  it('parses the real CLI output', () => {
    expect(parseCreditOutput(REAL_OUTPUT)).toEqual({
      totalCredit: 5420,
      userId: 1241768142318636,
      vipLevel: 'maestro',
    });
  });

  it('skips hint lines wrapped around the JSON', () => {
    expect(parseCreditOutput(`Tips: run dreamina login\n${REAL_OUTPUT}\nDone`)).toEqual({
      totalCredit: 5420,
      userId: 1241768142318636,
      vipLevel: 'maestro',
    });
  });

  it('rejects missing, null, or negative balances (no fake bankrupt)', () => {
    expect(parseCreditOutput(JSON.stringify({ vip_level: 'maestro' }))).toBeNull();
    expect(parseCreditOutput(JSON.stringify({ total_credit: null }))).toBeNull();
    expect(parseCreditOutput(JSON.stringify({ total_credit: -5 }))).toBeNull();
  });

  it('rejects non-JSON output', () => {
    expect(parseCreditOutput('dreamina: command not found')).toBeNull();
    expect(parseCreditOutput('')).toBeNull();
  });

  it('maps an empty vip_level to null', () => {
    expect(parseCreditOutput(JSON.stringify({ total_credit: 10, user_id: 7, vip_level: '' }))).toEqual({
      totalCredit: 10,
      userId: 7,
      vipLevel: null,
    });
  });
});

describe('dreaminaProvider', () => {
  beforeEach(() => {
    execFileMock.mockReset();
    existsSyncMock.mockReset().mockReturnValue(true);
    _resetCreditGuard();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('has correct id and displayName', () => {
    expect(dreaminaProvider.id).toBe('dreamina');
    expect(dreaminaProvider.displayName).toBe('Dreamina');
  });

  it('returns not_configured when the CLI binary is missing', async () => {
    existsSyncMock.mockReturnValue(false);
    const result = await dreaminaProvider.fetchQuota(makeConfig({ credentials: {} }));
    expect(result.status).toBe('not_configured');
    expect(result.error).toContain('not found');
  });

  it('maps the CLI balance into a balance-kind window with the vip plan label', async () => {
    mockCliOk(REAL_OUTPUT);

    const result = await dreaminaProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.plan).toBe('maestro');
    expect(result.windows).toEqual([
      {
        name: 'balance (credits)',
        kind: 'balance',
        used: 0,
        total: 5420,
        unit: 'credits',
        remaining: 5420,
        remainingPct: 100,
        resetAt: null,
        unlimited: false,
      },
    ]);
    expect(execFileMock).toHaveBeenCalledWith(
      '/fake/dreamina',
      ['user_credit'],
      expect.objectContaining({ timeout: 15_000 }),
      expect.any(Function),
    );
  });

  it('falls back to a generic plan label when vip_level is absent', async () => {
    mockCliOk(JSON.stringify({ total_credit: 3, user_id: 7 }));

    const result = await dreaminaProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('ok');
    expect(result.plan).toBe('Dreamina');
  });

  it('maps a login failure on stderr to auth_expired', async () => {
    mockCliFail(
      Object.assign(new Error('Command failed: dreamina user_credit'), {
        stderr: 'Error: not logged in, run dreamina login',
        killed: false,
      }),
    );

    const result = await dreaminaProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('auth_expired');
  });

  it('maps a killed process to a timeout error, not auth_expired', async () => {
    mockCliFail(Object.assign(new Error('spawn ETIMEDOUT'), { killed: true }));

    const result = await dreaminaProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toContain('timed out');
    // a hang is the path being too slow to answer: the scheduler retries it early
    expect(isNetworkFailure(result.error)).toBe(true);
  });

  // ── Network-path failures name their code ──────────────────────────
  //
  // The CLI is a Go binary: during a proxy node switch it fails on every poll
  // like the HTTP adapters do, but in Go's words. quota-watch classifies by
  // code, so an unmapped failure read as a broken collector — no early retry,
  // and 采集失败 on a row where every neighbour said the network was down.
  // Wordings below were read off the binary against a local stand-in proxy.

  it('a Go network error on stderr becomes a network failure the scheduler recognizes', async () => {
    const wording = [
      ['read tcp 127.0.0.1:1->127.0.0.1:2: read: connection reset by peer', 'ECONNRESET'],
      ['proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused', 'ECONNREFUSED'],
      ['context deadline exceeded (Client.Timeout exceeded while awaiting headers)', 'ETIMEDOUT'],
    ] as const;
    for (const [reason, code] of wording) {
      mockCliFail(
        Object.assign(new Error('Command failed: dreamina user_credit'), {
          stderr: `do request: Get "https://jimeng.jianying.com/dreamina/cli/v1/dreamina_cli_user_info": ${reason}`,
          killed: false,
        }),
      );

      const result = await dreaminaProvider.fetchQuota(makeConfig());
      expect(result.status).toBe('error');
      expect(result.error).toBe(`dreamina user_credit failed: network path broke — ${reason} (${code})`);
      expect(isNetworkFailure(result.error)).toBe(true);
    }
  });

  it('any other stderr is neither echoed nor read as a network failure', async () => {
    mockCliFail(
      Object.assign(new Error('Command failed: dreamina user_credit'), {
        stderr: 'Error: credit service unavailable for account 123456',
        killed: false,
      }),
    );

    const result = await dreaminaProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toBe('dreamina user_credit failed: Command failed: dreamina user_credit');
    expect(isNetworkFailure(result.error)).toBe(false);
  });

  it('a connection dropped during the CLI’s own token refresh is the network, not a dead login', async () => {
    // The keyword scan for logins would match `token` here; the network
    // wording is specific and is asked about first.
    mockCliFail(
      Object.assign(new Error('Command failed: dreamina user_credit'), {
        stderr:
          'refresh token failed: Post "https://jimeng.jianying.com/oauth/token": read tcp 10.0.0.2:1->10.0.0.3:443: read: connection reset by peer',
        killed: false,
      }),
    );

    const result = await dreaminaProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/network path broke — .*connection reset by peer \(ECONNRESET\)$/);
  });

  it('a notice printed before the error does not hide it; a stray “EOF” alone proves nothing', async () => {
    const stderrOf = (lines: string[]) =>
      Object.assign(new Error('Command failed: dreamina user_credit'), { stderr: lines.join('\n'), killed: false });

    mockCliFail(stderrOf(['warn: config file not found, using defaults', 'do request: Get "https://jimeng.jianying.com/dreamina/cli/v1/dreamina_cli_user_info": EOF']));
    expect((await dreaminaProvider.fetchQuota(makeConfig())).error).toMatch(/network path broke — EOF \(ECONNRESET\)$/);

    // the word on a line that quotes no request is left to the login check
    mockCliFail(stderrOf(['token cache unreadable: unexpected EOF; please login again']));
    const result = await dreaminaProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('auth_expired');
    expect(isNetworkFailure(result.error ?? '')).toBe(false);
  });

  it('classifies by process end, not leftover stderr: killed + login text stays a timeout', async () => {
    // A hang after printing a login diagnostic is a timeout — the stderr
    // keywords must not flip it to auth_expired.
    mockCliFail(
      Object.assign(new Error('Command killed'), {
        stderr: 'hint: token refresh pending, please login',
        killed: true,
      }),
    );

    const result = await dreaminaProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toContain('timed out');
  });

  it('errors when the CLI output has no parseable balance', async () => {
    mockCliOk('flag provided but not defined');

    const result = await dreaminaProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toContain('no parseable credit balance');
  });

  // ── False-zero guard ────────────────────────────────────────────────
  // Live pattern (2026-10): total_credit=0 for one poll, real value on the
  // next — must never land in the DB as a balance flicker.

  const ZERO_OUTPUT = JSON.stringify({
    total_credit: 0,
    user_id: 1241768142318636,
    user_name: '',
    vip_level: 'maestro',
  });
  const cliOutput = (n: number) =>
    JSON.stringify({ total_credit: n, user_id: 1, user_name: '', vip_level: 'maestro' });
  const ANON_OUTPUT = JSON.stringify({ total_credit: 0, user_id: 0, user_name: '', vip_level: '' });
  const balanceOf = async (stdout: string): Promise<number> => {
    mockCliOk(stdout);
    const r = await dreaminaProvider.fetchQuota(makeConfig());
    expect(r.status).toBe('ok');
    return r.windows[0]!.total;
  };

  it('substitutes a lone zero with the last-known balance, then tracks recovery', async () => {
    expect(await balanceOf(cliOutput(5420))).toBe(5420);
    // false zero → held at last-known (change-only DB write = no row, no flicker)
    expect(await balanceOf(ZERO_OUTPUT)).toBe(5420);
    // recovery to a lower real balance → recorded as-is
    expect(await balanceOf(cliOutput(886))).toBe(886);
    // a second false zero later is held against the NEW last-known value
    expect(await balanceOf(ZERO_OUTPUT)).toBe(886);
  });

  it('accepts a persistent zero on the second consecutive poll', async () => {
    expect(await balanceOf(cliOutput(5420))).toBe(5420);
    expect(await balanceOf(ZERO_OUTPUT)).toBe(5420); // first zero held
    expect(await balanceOf(ZERO_OUTPUT)).toBe(0); // persistent → genuine
    expect(await balanceOf(ZERO_OUTPUT)).toBe(0); // stays accepted
  });

  it('reports auth_expired on the anonymous logged-out shape instead of 0 credits', async () => {
    // live 2026-10-27: expired CLI login exits 0 and answers
    // {total_credit:0, user_id:0, vip_level:""} — must not read as bankrupt.
    mockCliOk(ANON_OUTPUT);
    const r = await dreaminaProvider.fetchQuota(makeConfig());
    expect(r.status).toBe('auth_expired');
    expect(r.error).toContain('relogin');
  });

  it('accepts a zero with no prior history immediately', async () => {
    expect(await balanceOf(ZERO_OUTPUT)).toBe(0);
  });
});
