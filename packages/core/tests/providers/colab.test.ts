import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ProviderConfig } from '../../src/types.js';

// Mock child_process.execFile (callback style) + execFileSync (scutil) before
// importing colab.ts so tests never invoke the real colab binary.
const execMock = vi.hoisted(() => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(() => ''),
}));
const fsMock = vi.hoisted(() => ({ existsSync: vi.fn(() => true) }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFile: execMock.execFile,
  execFileSync: execMock.execFileSync,
}));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  existsSync: fsMock.existsSync,
}));

const { colabProvider, parseColabUsage, failureReason } =
  await import('../../src/providers/colab.js');

function makeConfig(
  credentials: Record<string, string> = { cliPath: '/fake/colab' },
): ProviderConfig {
  return {
    id: 'colab-main',
    provider: 'colab',
    displayName: 'Google Colab',
    credentials,
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

const REAL_OUTPUT = [
  'Current balance: 1498.34 compute units',
  'Usage rate: 0.00/hr',
  'Active assignments: 0',
].join('\n');

// What `scutil --proxy` answers throughout this file — the same every time,
// because its result is cached for 30s across tests.
const SCUTIL = '  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7890\n';

type CliCallback = (err: Error | null, stdout: string, stderr: string) => void;

/** `execFile` for both subprocesses the adapter runs: scutil, then the Colab CLI. */
function mockExec(answer: { scutil?: string; cli?: (cb: CliCallback) => { stdin: { end: () => void } } }) {
  execMock.execFile.mockImplementation(
    ((cmd: string, _args: string[], _opts: unknown, cb: CliCallback) => {
      if (cmd === '/usr/sbin/scutil') {
        cb(null, answer.scutil ?? SCUTIL, '');
        return { stdin: { end: vi.fn() } };
      }
      return answer.cli!(cb);
    }) as never,
  );
}

function mockExecSuccess(stdout: string, stderr = '') {
  const end = vi.fn();
  mockExec({
    cli: (cb) => {
      cb(null, stdout, stderr);
      return { stdin: { end } };
    },
  });
  return end;
}

function mockExecError(err: Error & { killed?: boolean; stdout?: string; stderr?: string }) {
  mockExec({
    cli: (cb) => {
      cb(err, err.stdout ?? '', err.stderr ?? '');
      return { stdin: { end: vi.fn() } };
    },
  });
}

function cliCall(): [string, string[], { env: NodeJS.ProcessEnv; timeout: number }] {
  const call = execMock.execFile.mock.calls.find((c) => c[0] !== '/usr/sbin/scutil');
  if (!call) throw new Error('the Colab CLI was never started');
  return call as [string, string[], { env: NodeJS.ProcessEnv; timeout: number }];
}

describe('parseColabUsage', () => {
  it('parses balance, usage rate, and active assignments', () => {
    expect(parseColabUsage(REAL_OUTPUT)).toEqual({
      currentBalance: 1498.34,
      usageRateHourly: 0,
      activeAssignments: 0,
    });
  });

  it('ignores upgrade banners or surrounding hint lines', () => {
    const withBanner = `\n[colab] A new version is available: 0.9.0\n${REAL_OUTPUT}\n`;
    expect(parseColabUsage(withBanner)?.currentBalance).toBe(1498.34);
  });

  it('returns null when balance is missing or unparseable', () => {
    expect(parseColabUsage('')).toBeNull();
    expect(parseColabUsage('Usage rate: 0.00/hr')).toBeNull();
    expect(parseColabUsage('Current balance: NaN compute units')).toBeNull();
  });
});

describe('colabProvider', () => {
  beforeEach(() => {
    execMock.execFile.mockReset();
    execMock.execFileSync.mockReset();
    execMock.execFileSync.mockReturnValue('');
    fsMock.existsSync.mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('has the colab id and floors polling at 1 min', () => {
    expect(colabProvider.id).toBe('colab');
    expect(colabProvider.displayName).toBe('Google Colab');
    expect(colabProvider.minPollIntervalMs).toBe(60_000);
  });

  it('reports not_configured when colab CLI cannot be found', async () => {
    fsMock.existsSync.mockReturnValue(false);
    const result = await colabProvider.fetchQuota(makeConfig({}));
    expect(result.status).toBe('not_configured');
    expect(result.error).toContain('colab CLI not found');
    expect(execMock.execFile).not.toHaveBeenCalled();
  });

  it('maps balance-only output', async () => {
    mockExecSuccess(REAL_OUTPUT);
    const quota = await colabProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('ok');
    expect(quota.plan).toBe('Colab');
    expect(quota.windows).toEqual([
      {
        name: 'balance (CU)',
        kind: 'balance',
        used: 0,
        total: 1498.34,
        unit: 'cu',
        remaining: 1498.34,
        remainingPct: 100,
        resetAt: null,
        unlimited: false,
      },
    ]);
  });

  it('invokes colab --auth oauth2 usage with system proxy env forwarded and closes stdin', async () => {
    const end = mockExecSuccess(REAL_OUTPUT);

    await colabProvider.fetchQuota(makeConfig());

    const [cmd, args, opts] = cliCall();
    expect(cmd).toBe('/fake/colab');
    expect(args).toEqual(['--auth', 'oauth2', 'usage']);
    expect(opts.timeout).toBe(25_000);
    expect(opts.env.no_proxy).toContain('127.0.0.1');
    if (process.platform === 'darwin') {
      // read off the system settings, off the event loop, and handed to the child
      expect(opts.env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
      expect(opts.env.https_proxy).toBe('http://127.0.0.1:7890');
    }
    expect(end).toHaveBeenCalledOnce();
  });

  it('reads scutil off the event loop, not on it', async () => {
    mockExecSuccess(REAL_OUTPUT);
    await colabProvider.fetchQuota(makeConfig());
    expect(execMock.execFileSync).not.toHaveBeenCalled();
  });

  it('ignores legacy monthlyCu/resetDay credentials and emits only the raw balance', async () => {
    mockExecSuccess(REAL_OUTPUT);
    const quota = await colabProvider.fetchQuota(
      makeConfig({ cliPath: '/fake/colab', monthlyCu: '2500', resetDay: '3' }),
    );

    expect(quota.status).toBe('ok');
    expect(quota.windows.map((w) => w.name)).toEqual(['balance (CU)']);
    expect(quota.windows[0]!.resetAt).toBeNull();
  });

  it('shows active assignment count and hourly burn rate in plan while running', async () => {
    mockExecSuccess('Current balance: 1489.44 compute units\nUsage rate: 8.90/hr\nActive assignments: 1');
    expect((await colabProvider.fetchQuota(makeConfig())).plan).toBe('1× · 8.90/hr');

    mockExecSuccess('Current balance: 1480.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 2');
    expect((await colabProvider.fetchQuota(makeConfig())).plan).toBe('2 active');
  });

  it('maps interactive login prompt or HTTP 401 to auth_expired', async () => {
    mockExecError(
      Object.assign(new Error('Command failed'), {
        stderr: 'To authorize colab-cli, visit this URL in any browser:\nEOF when reading a line',
      }),
    );
    expect((await colabProvider.fetchQuota(makeConfig())).status).toBe('auth_expired');

    mockExecError(
      Object.assign(new Error('Command failed'), {
        stderr: '[colab] Warning: failed to fetch compute-unit info: 401 Client Error: Unauthorized',
      }),
    );
    expect((await colabProvider.fetchQuota(makeConfig())).status).toBe('auth_expired');
  });

  it('tags Python network-path errors with errno codes so the scheduler retries', async () => {
    mockExecError(
      Object.assign(new Error('Command failed'), {
        stderr: "[colab] Warning: failed to fetch compute-unit info: ('Connection aborted.', ConnectionResetError(54, 'Connection reset by peer'))",
      }),
    );
    const reset = await colabProvider.fetchQuota(makeConfig());
    expect(reset.status).toBe('error');
    expect(reset.error).toContain('(ECONNRESET)');

    mockExecError(
      Object.assign(new Error('Command failed'), {
        stderr: 'SSLError(SSLEOFError(8, "[SSL: UNEXPECTED_EOF_WHILE_READING]"))',
      }),
    );
    expect((await colabProvider.fetchQuota(makeConfig())).error).toContain('(ECONNRESET)');
  });

  it('reports killed process as timeout', async () => {
    mockExecError(Object.assign(new Error('Command failed'), { killed: true }));
    const res = await colabProvider.fetchQuota(makeConfig());
    expect(res.status).toBe('error');
    expect(res.error).toContain('timed out after 25000ms');
  });

  it('errors when stdout contains no parseable balance', async () => {
    mockExecSuccess('colab: unexpected output');
    const res = await colabProvider.fetchQuota(makeConfig());
    expect(res.status).toBe('error');
    expect(res.error).toContain('no parseable compute unit balance');
  });

});

// ── Reviewed 2026-12-08, against the CLI's own source (google-colab-cli 0.8.0) ──
//
// Its token refresh swallows any exception and falls through to the
// authorization prompt, so one output can carry both a transport error and
// "To authorize colab-cli"; a balance run below zero prints with a minus.

describe('colabProvider — failure classification and setup', () => {
  beforeEach(() => {
    execMock.execFile.mockReset();
    execMock.execFileSync.mockReset();
    fsMock.existsSync.mockReturnValue(true);
  });

  it('a transport error is the network even when the CLI also printed its authorization prompt', async () => {
    // what a dropped connection at token-refresh time looks like
    mockExecError(
      Object.assign(new Error('Command failed'), {
        stderr:
          '[colab] Warning: Failed to refresh token: ConnectionResetError(54, \'Connection reset by peer\')\n' +
          'To authorize colab-cli, visit this URL in any browser:\nEnter the authorization code: EOF',
      }),
    );
    const quota = await colabProvider.fetchQuota(makeConfig());
    expect(quota.status).toBe('error');
    expect(quota.error).toBe('colab usage failed: network path broke (ECONNRESET)');
  });

  it('a dead login raises no transport error and stays a dead login', async () => {
    // "timed out" in a sentence about the authorization code is not a timeout of the network
    mockExecError(
      Object.assign(new Error('Command failed'), {
        stderr: 'To authorize colab-cli, visit this URL in any browser:\nTimed out waiting for the authorization code.',
      }),
    );
    expect((await colabProvider.fetchQuota(makeConfig())).status).toBe('auth_expired');
  });

  it('knows the further transport failures by name, the local proxy’s tunnel refusal included', async () => {
    const cases: Array<[string, string]> = [
      ["ProxyError('Cannot connect to proxy.', OSError('Tunnel connection failed: 502 Bad Gateway'))", 'ECONNRESET'],
      ['BrokenPipeError: [Errno 32] Broken pipe', 'EPIPE'],
      ['ConnectionAbortedError: [Errno 53] Software caused connection abort', 'ECONNABORTED'],
      ['OSError: [Errno 65] No route to host', 'EHOSTUNREACH'],
      ['OSError: [Errno 51] Network is unreachable', 'ENETUNREACH'],
    ];
    for (const [stderr, code] of cases) {
      mockExecError(Object.assign(new Error('Command failed'), { stderr }));
      expect((await colabProvider.fetchQuota(makeConfig())).error).toBe(`colab usage failed: network path broke (${code})`);
    }
  });

  it('reports the exception at the end of a traceback, not the file paths at its top', async () => {
    const stderr = [
      'Traceback (most recent call last):',
      `  File "/Users/someone/.local/share/uv/tools/google-colab-cli/lib/python3.12/site-packages/colab_cli/cli.py", line 88, in main`,
      '    runpy.run_module(...)',
      'KeyringLockedError: The login keyring is locked',
    ].join('\n');
    mockExecError(Object.assign(new Error('Command failed'), { stderr, message: 'Command failed' }));
    const quota = await colabProvider.fetchQuota(makeConfig());
    expect(quota.error).toBe('colab usage failed: KeyringLockedError: The login keyring is locked');
    // capped, for the dashboard's one-line state
    expect(failureReason('', 'x'.repeat(500))).toHaveLength(240);
  });

  it('a configured CLI path that is not there is "not set up", not a failed poll', async () => {
    fsMock.existsSync.mockReturnValue(false);
    const quota = await colabProvider.fetchQuota(makeConfig({ cliPath: '/moved/away/colab' }));
    expect(quota.status).toBe('not_configured');
    expect(quota.error).toContain('colab CLI not found');
    expect(execMock.execFile).not.toHaveBeenCalled();
  });

  it('a balance run below zero reads as nothing left, never as a positive balance', async () => {
    expect(parseColabUsage('Current balance: -12.34 compute units')?.currentBalance).toBe(0);
    mockExecSuccess('Current balance: -12.34 compute units\nUsage rate: 4.00/hr\nActive assignments: 1');
    const quota = await colabProvider.fetchQuota(makeConfig());
    expect(quota.windows.map((w) => [w.name, w.used, w.total])).toEqual([
      ['balance (CU)', 0, 0],
    ]);
  });
});
