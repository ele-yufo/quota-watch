import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ProviderConfig } from '../../src/types.js';
import { isNetworkFailure } from '../../src/providers/base.js';
import { sortSnapshotsForDisplay } from '../../src/db.js';

const execMock = vi.hoisted(() => ({ execFile: vi.fn() }));
const fsMock = vi.hoisted(() => ({ existsSync: vi.fn(() => true) }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFile: execMock.execFile,
}));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  existsSync: fsMock.existsSync,
}));

const { flowProvider, resolveFlowCli, parseFlowCredits, formatFlowTier } =
  await import('../../src/providers/flow.js');

function makeConfig(
  credentials: Record<string, string> = { cliPath: '/fake/flow' },
): ProviderConfig {
  return {
    id: 'flow-main',
    provider: 'flow',
    displayName: 'Google Flow',
    credentials,
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

// Verified live 2026-12 from `flow credits --detail`
const REAL_MULTI_ACCOUNT = JSON.stringify({
  schema: 'flow.result.v2',
  ok: true,
  command: 'credits',
  data: {
    balance: 12458,
    known_balance: 12458,
    reserved: 0,
    schedulable: 12458,
    known_pools: 2,
    total_pools: 2,
    accounts_ready: 2,
    accounts_total: 2,
    oldest_observation: null,
    backend: 'flowproxy',
    available: true,
    url: 'http://100.125.44.42:8300',
    source: 'flowproxy_account_snapshot',
    stale: true,
    pools: [],
    accounts: [
      {
        id: '23',
        pool: null,
        tier: 'PAYGATE_TIER_ONE',
        credits: 1050,
        credits_source: 'live',
        tier_verified: true,
        observed_at: null,
        enabled: 1,
        ready: 1,
        error: null,
        profile: null,
        identity: null,
      },
      {
        id: '27',
        pool: null,
        tier: 'PAYGATE_TIER_TWO',
        credits: 11408,
        credits_source: 'live',
        tier_verified: true,
        observed_at: null,
        enabled: 1,
        ready: 1,
        error: null,
        profile: null,
        identity: null,
      },
    ],
  },
});

type CliCallback = (err: Error | null, stdout: string, stderr: string) => void;

function mockExecSuccess(stdout: string, stderr = '') {
  const end = vi.fn();
  execMock.execFile.mockImplementation(((_cmd: string, _args: string[], _opts: unknown, cb: CliCallback) => {
    cb(null, stdout, stderr);
    return { stdin: { end } };
  }) as never);
  return end;
}

function mockExecError(err: Error & { killed?: boolean; stdout?: string; stderr?: string }) {
  const end = vi.fn();
  execMock.execFile.mockImplementation(((_cmd: string, _args: string[], _opts: unknown, cb: CliCallback) => {
    cb(err, err.stdout ?? '', err.stderr ?? '');
    return { stdin: { end } };
  }) as never);
  return end;
}

describe('formatFlowTier', () => {
  it('maps PAYGATE_TIER constants and tier names', () => {
    expect(formatFlowTier('PAYGATE_TIER_ONE')).toBe('Pro');
    expect(formatFlowTier('PAYGATE_TIER_TWO')).toBe('Ultra');
    expect(formatFlowTier('ULTRA')).toBe('Ultra');
    expect(formatFlowTier('pro')).toBe('Pro');
    expect(formatFlowTier('CustomTier')).toBe('CustomTier');
    expect(formatFlowTier(null)).toBeNull();
    expect(formatFlowTier('  ')).toBeNull();
  });
});

describe('parseFlowCredits', () => {
  it('parses multi-account flow.result.v2 output', () => {
    const parsed = parseFlowCredits(REAL_MULTI_ACCOUNT);
    expect(parsed).not.toBeNull();
    expect(parsed!.balance).toBe(12458);
    expect(parsed!.accountsReady).toBe(2);
    expect(parsed!.accountsTotal).toBe(2);
    expect(parsed!.errorCode).toBeNull();
    expect(parsed!.accounts).toEqual([
      { id: '23', tier: 'PAYGATE_TIER_ONE', credits: 1050, ready: true, enabled: true },
      { id: '27', tier: 'PAYGATE_TIER_TWO', credits: 11408, ready: true, enabled: true },
    ]);
  });

  it('tolerates surrounding banner lines around JSON', () => {
    const parsed = parseFlowCredits(`notice: flowproxy\n${REAL_MULTI_ACCOUNT}\ndone`);
    expect(parsed?.balance).toBe(12458);
  });

  it('parses ok:true envelope carrying data.error (flow credits catches FlowError and exits 0)', () => {
    const out = JSON.stringify({
      schema: 'flow.result.v2',
      ok: true,
      command: 'credits',
      data: {
        balance: null,
        known_balance: 0,
        accounts_ready: 0,
        accounts_total: 0,
        available: false,
        error: 'flowproxy_unreachable',
        accounts: [],
      },
    });
    const parsed = parseFlowCredits(out);
    expect(parsed?.errorCode).toBe('flowproxy_unreachable');
    expect(parsed?.balance).toBeNull();
  });

  it('parses ok:false CLI error envelope', () => {
    const out = JSON.stringify({
      schema: 'flow.result.v2',
      ok: false,
      error: { code: 'missing_api_key', message: '未配置 FLOWPROXY_API_KEY' },
    });
    const parsed = parseFlowCredits(out);
    expect(parsed?.errorCode).toBe('missing_api_key');
    expect(parsed?.errorMessage).toBe('未配置 FLOWPROXY_API_KEY');
  });

  it('returns null for non-JSON or missing data', () => {
    expect(parseFlowCredits('')).toBeNull();
    expect(parseFlowCredits('flow: command not found')).toBeNull();
    expect(parseFlowCredits('{"ok": true}')).toBeNull();
  });
});

describe('resolveFlowCli', () => {
  beforeEach(() => {
    fsMock.existsSync.mockReset();
    fsMock.existsSync.mockReturnValue(true);
  });

  it('returns null when an explicit cliPath does not exist', () => {
    fsMock.existsSync.mockReturnValue(false);
    expect(resolveFlowCli('/nonexistent/flow')).toBeNull();
  });

  it('uses explicit cliPath when present', () => {
    expect(resolveFlowCli('/custom/bin/flow')).toBe('/custom/bin/flow');
  });
});

describe('flowProvider', () => {
  beforeEach(() => {
    execMock.execFile.mockReset();
    fsMock.existsSync.mockReset();
    fsMock.existsSync.mockReturnValue(true);
  });

  it('has the flow id and floors polling at 1 min', () => {
    expect(flowProvider.id).toBe('flow');
    expect(flowProvider.displayName).toBe('Google Flow');
    expect(flowProvider.minPollIntervalMs).toBe(60_000);
  });

  it('reports not_configured when flow CLI is missing', async () => {
    fsMock.existsSync.mockReturnValue(false);
    const result = await flowProvider.fetchQuota(makeConfig({}));
    expect(result.status).toBe('not_configured');
    expect(result.error).toContain('flow CLI not found');
    expect(execMock.execFile).not.toHaveBeenCalled();
  });

  it('invokes flow credits --detail and closes stdin', async () => {
    const end = mockExecSuccess(REAL_MULTI_ACCOUNT);
    const quota = await flowProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('ok');
    expect(execMock.execFile).toHaveBeenCalledWith(
      '/fake/flow',
      ['credits', '--detail'],
      expect.objectContaining({ timeout: 15_000 }),
      expect.any(Function),
    );
    expect(end).toHaveBeenCalledOnce();
  });

  it('emits total + per-account balance windows sorted after balance (credits)', async () => {
    mockExecSuccess(REAL_MULTI_ACCOUNT);
    const quota = await flowProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('ok');
    expect(quota.plan).toBe('2 accounts');
    expect(quota.windows).toEqual([
      {
        name: 'balance (credits)',
        kind: 'balance',
        used: 0,
        total: 12458,
        unit: 'credits',
        remaining: 12458,
        remainingPct: 100,
        resetAt: null,
        unlimited: false,
      },
      {
        name: 'pro #23',
        kind: 'balance',
        used: 0,
        total: 1050,
        unit: 'credits',
        remaining: 1050,
        remainingPct: 100,
        resetAt: null,
        unlimited: false,
      },
      {
        name: 'ultra #27',
        kind: 'balance',
        used: 0,
        total: 11408,
        unit: 'credits',
        remaining: 11408,
        remainingPct: 100,
        resetAt: null,
        unlimited: false,
      },
    ]);

    // Verify display sort keeps total balance in column 0 even after sortSnapshotsForDisplay
    const sorted = sortSnapshotsForDisplay(
      quota.windows.map((w) => ({
        providerId: 'flow-main',
        displayName: 'Google Flow',
        providerType: 'flow',
        windowName: w.name,
        windowKind: w.kind,
        used: w.used,
        total: w.total,
        unit: w.unit,
        remainingPct: w.remainingPct,
        resetAt: w.resetAt,
        timestamp: quota.fetchedAt,
      })),
    );
    expect(sorted.map((s) => s.windowName)).toEqual(['balance (credits)', 'pro #23', 'ultra #27']);
  });

  it('keeps total balance first even when an unknown tier starts with a/b', async () => {
    const out = JSON.stringify({
      ok: true,
      data: {
        balance: 500,
        known_balance: 500,
        accounts_ready: 2,
        accounts_total: 2,
        available: true,
        accounts: [
          { id: '1', tier: 'AI Plus', credits: 200, ready: 1 },
          { id: '2', tier: null, credits: 300, ready: 1 },
        ],
      },
    });
    mockExecSuccess(out);
    const quota = await flowProvider.fetchQuota(makeConfig());
    expect(quota.status).toBe('ok');
    expect(quota.windows.map((w) => w.name)).toEqual([
      'balance (credits)',
      'tier ai plus #1',
      'id #2',
    ]);
    // Both per-account names sort strictly after 'balance (credits)'
    expect('balance (credits)'.localeCompare('tier ai plus #1')).toBeLessThan(0);
    expect('balance (credits)'.localeCompare('id #2')).toBeLessThan(0);
  });

  it('emits only balance (credits) for a single account and shows its tier as plan', async () => {
    const out = JSON.stringify({
      ok: true,
      data: {
        balance: 11408,
        known_balance: 11408,
        accounts_ready: 1,
        accounts_total: 1,
        available: true,
        accounts: [{ id: '27', tier: 'PAYGATE_TIER_TWO', credits: 11408, ready: 1 }],
      },
    });
    mockExecSuccess(out);
    const quota = await flowProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('ok');
    expect(quota.plan).toBe('Ultra');
    expect(quota.windows).toHaveLength(1);
    expect(quota.windows[0]!.name).toBe('balance (credits)');
    expect(quota.windows[0]!.total).toBe(11408);
  });

  it('handles partial unknown credits using known_balance and marks plan as partial', async () => {
    const out = JSON.stringify({
      ok: true,
      data: {
        balance: null,
        known_balance: 1050,
        accounts_ready: 2,
        accounts_total: 2,
        available: true,
        accounts: [
          { id: '23', tier: 'PAYGATE_TIER_ONE', credits: 1050, ready: 1 },
          { id: '27', tier: 'PAYGATE_TIER_TWO', credits: null, ready: 1 },
        ],
      },
    });
    mockExecSuccess(out);
    const quota = await flowProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('ok');
    expect(quota.plan).toBe('1/2 known');
    expect(quota.windows).toHaveLength(1);
    expect(quota.windows[0]!.total).toBe(1050);
  });

  it('surfaces degraded readiness in plan when some accounts are not ready', async () => {
    const out = JSON.stringify({
      ok: true,
      data: {
        balance: 1050,
        known_balance: 1050,
        accounts_ready: 1,
        accounts_total: 2,
        available: true,
        accounts: [
          { id: '23', tier: 'PAYGATE_TIER_ONE', credits: 1050, ready: 1 },
          { id: '27', tier: 'PAYGATE_TIER_TWO', credits: 0, ready: 0 },
        ],
      },
    });
    mockExecSuccess(out);
    const quota = await flowProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('ok');
    expect(quota.plan).toBe('1/2 ready');
    expect(quota.windows.find((w) => w.name === 'ultra #27')!.remainingPct).toBe(0);
  });

  it('accepts genuine zero balance (remainingPct 0) without failing', async () => {
    const out = JSON.stringify({
      ok: true,
      data: {
        balance: 0,
        known_balance: 0,
        accounts_ready: 1,
        accounts_total: 1,
        available: true,
        accounts: [{ id: '23', tier: 'PAYGATE_TIER_ONE', credits: 0, ready: 1 }],
      },
    });
    mockExecSuccess(out);
    const quota = await flowProvider.fetchQuota(makeConfig());

    expect(quota.status).toBe('ok');
    expect(quota.windows[0]!.total).toBe(0);
    expect(quota.windows[0]!.remainingPct).toBe(0);
  });

  it('errors instead of faking 0 when FlowProxy returns no accounts or all null credits', async () => {
    mockExecSuccess(
      JSON.stringify({
        ok: true,
        data: { balance: null, known_balance: 0, accounts_ready: 0, accounts_total: 0, available: false, accounts: [] },
      }),
    );
    const emptyRes = await flowProvider.fetchQuota(makeConfig());
    expect(emptyRes.status).toBe('error');
    expect(emptyRes.error).toContain('no accounts');

    mockExecSuccess(
      JSON.stringify({
        ok: true,
        data: {
          balance: null,
          known_balance: 0,
          accounts_ready: 1,
          accounts_total: 1,
          available: true,
          accounts: [{ id: '23', tier: 'PAYGATE_TIER_ONE', credits: null, ready: 1 }],
        },
      }),
    );
    const nullRes = await flowProvider.fetchQuota(makeConfig());
    expect(nullRes.status).toBe('error');
    expect(nullRes.error).toContain('no credit balance');
  });

  it('classifies data.error codes properly (not_configured, auth_expired, network failure)', async () => {
    for (const code of ['missing_api_key', 'missing_backend_url']) {
      mockExecSuccess(JSON.stringify({ ok: true, data: { error: code, accounts: [] } }));
      const r = await flowProvider.fetchQuota(makeConfig());
      expect(r.status).toBe('not_configured');
    }

    mockExecSuccess(JSON.stringify({ ok: true, data: { error: 'flowproxy_unauthorized', accounts: [] } }));
    const authRes = await flowProvider.fetchQuota(makeConfig());
    expect(authRes.status).toBe('auth_expired');

    mockExecSuccess(JSON.stringify({ ok: true, data: { error: 'flowproxy_unreachable', accounts: [] } }));
    const netRes = await flowProvider.fetchQuota(makeConfig());
    expect(netRes.status).toBe('error');
    expect(isNetworkFailure(netRes.error)).toBe(true);
  });

  it('classifies subprocess timeout and Python network errors as network failures', async () => {
    mockExecError(Object.assign(new Error('killed'), { killed: true }));
    const timedOut = await flowProvider.fetchQuota(makeConfig());
    expect(timedOut.status).toBe('error');
    expect(isNetworkFailure(timedOut.error)).toBe(true);

    mockExecError(
      Object.assign(new Error('Command failed'), {
        stderr: 'urllib.error.URLError: <urlopen error [Errno 61] Connection refused>',
      }),
    );
    const refused = await flowProvider.fetchQuota(makeConfig());
    expect(refused.status).toBe('error');
    expect(isNetworkFailure(refused.error)).toBe(true);
  });

  it('reads structured JSON error even when flow CLI exits non-zero', async () => {
    mockExecError(
      Object.assign(new Error('exit 2'), {
        stdout: JSON.stringify({
          schema: 'flow.result.v2',
          ok: false,
          error: { code: 'missing_api_key', message: '未配置 FLOWPROXY_API_KEY' },
        }),
      }),
    );
    const res = await flowProvider.fetchQuota(makeConfig());
    expect(res.status).toBe('not_configured');
    expect(res.error).toContain('FLOWPROXY_API_KEY');
  });
});
