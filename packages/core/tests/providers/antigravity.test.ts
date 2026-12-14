import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ProviderConfig } from '../../src/types.js';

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

const {
  antigravityProvider,
  parseAgyUsage,
  buildAntigravityWindows,
  resolveAgyCli,
} = await import('../../src/providers/antigravity.js');

function makeConfig(
  credentials: Record<string, string> = { cliPath: '/fake/agy' },
): ProviderConfig {
  return {
    id: 'antigravity-main',
    provider: 'antigravity',
    displayName: 'Antigravity',
    credentials,
    enabled: true,
    createdAt: '2026-12-14T00:00:00Z',
    updatedAt: '2026-12-14T00:00:00Z',
  };
}

const LIVE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response:
    'Gemini Models\tWeekly Limit Remaining\t73%\t2026-12-19T21:54:00Z\nGemini Models\tFive Hour Limit Remaining\t91%\t2026-12-14T06:59:02Z\n',
  duration_seconds: 0,
  num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.7316173315048218,
              reset_time: '2026-12-19T21:54:00Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.9083516001701355,
              reset_time: '2026-12-14T06:59:02Z',
            },
          ],
        },
      ],
    },
  },
});

const SCUTIL = '  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7890\n';

type CliCallback = (err: Error | null, stdout: string, stderr: string) => void;

function mockExec(answer: {
  scutil?: string;
  cli: (cmd: string, args: string[], opts: Record<string, unknown>, cb: CliCallback) => void;
}) {
  execMock.execFile.mockImplementation(
    ((cmd: string, args: string[], opts: Record<string, unknown>, cb: CliCallback) => {
      if (cmd === '/usr/sbin/scutil') {
        cb(null, answer.scutil ?? SCUTIL, '');
        return;
      }
      answer.cli(cmd, args, opts, cb);
    }) as never,
  );
}

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  fsMock.existsSync.mockReturnValue(true);
  execMock.execFile.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('parseAgyUsage & buildAntigravityWindows', () => {
  it('parses live `agy usage --json` output into Gemini + Claude+GPT windows', () => {
    const parsed = parseAgyUsage(`spinner noise...\n${LIVE_JSON}\n`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const windows = buildAntigravityWindows(parsed.buckets);
    expect(windows).toHaveLength(2);
    expect(windows.find((w) => w.name === 'Gemini (5h)')).toMatchObject({
      kind: 'session',
      used: 9.16,
      remainingPct: 90.84,
      resetAt: '2026-12-14T06:59:02Z',
    });
    expect(windows.find((w) => w.name === 'Gemini (weekly)')).toMatchObject({
      kind: 'week',
      used: 26.84,
      remainingPct: 73.16,
      resetAt: '2026-12-19T21:54:00Z',
    });
  });

  it('maps both Gemini and Claude+GPT families when returned together', () => {
    const payload = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.4, reset_time: '2026-12-14T15:00:00Z' },
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9, reset_time: '2026-12-20T15:00:00Z' },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-5h', window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-14T16:00:00Z' },
                { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '2026-12-21T16:00:00Z' },
              ],
            },
          ],
        },
      },
    });
    const parsed = parseAgyUsage(payload);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const windows = buildAntigravityWindows(parsed.buckets);
    expect(windows.map((w) => w.name).sort()).toEqual([
      'Claude+GPT (5h)',
      'Claude+GPT (weekly)',
      'Gemini (5h)',
      'Gemini (weekly)',
    ]);
    expect(windows.find((w) => w.name === 'Claude+GPT (5h)')!.used).toBeCloseTo(25);
  });

  it('rejects non-SUCCESS status or non-JSON stdout', () => {
    expect(parseAgyUsage('not json at all')).toMatchObject({ ok: false });
    expect(
      parseAgyUsage(JSON.stringify({ status: 'ERROR', error: 'Not logged in' })),
    ).toEqual({ ok: false, error: 'agy usage failed: Not logged in' });
  });
});

describe('antigravityProvider — official `agy usage --json`', () => {
  it('has correct id, displayName, and a conservative 5-minute poll floor', () => {
    expect(antigravityProvider.id).toBe('antigravity');
    expect(antigravityProvider.displayName).toBe('Antigravity');
    expect(antigravityProvider.minPollIntervalMs).toBe(5 * 60_000);
  });

  it('invokes `agy usage --json` and makes no direct HTTP fetch calls', async () => {
    let seenCmd = '';
    let seenArgs: string[] = [];
    mockExec({
      cli: (cmd, args, _opts, cb) => {
        seenCmd = cmd;
        seenArgs = args;
        cb(null, LIVE_JSON, '');
      },
    });

    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(seenCmd).toBe('/fake/agy');
    expect(seenArgs).toEqual(['usage', '--json']);
    expect(result.status).toBe('ok');
    expect(result.windows).toHaveLength(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns not_configured when agy CLI is not installed', async () => {
    fsMock.existsSync.mockReturnValue(false);
    expect(resolveAgyCli('/missing/agy')).toBeNull();

    const result = await antigravityProvider.fetchQuota(makeConfig({ cliPath: '/missing/agy' }));
    expect(result.status).toBe('not_configured');
    expect(result.error).toContain('agy CLI not found');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('maps signed-out CLI failures to auth_expired', async () => {
    mockExec({
      cli: (_cmd, _args, _opts, cb) => {
        cb(new Error('exit 1'), '', 'You are not logged in. Please run `agy login`.');
      },
    });

    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('auth_expired');
    expect(result.error).toContain('agy login');
    expect(result.windows).toEqual([]);
  });

  it('maps rate-limit errors to rate_limited', async () => {
    mockExec({
      cli: (_cmd, _args, _opts, cb) => {
        cb(new Error('exit 1'), '', 'HTTP 429 RESOURCE_EXHAUSTED: rate limit exceeded');
      },
    });

    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('rate_limited');
    expect(result.windows).toEqual([]);
  });

  it('reports killed subprocesses as a timeout error (recognized as network failure)', async () => {
    mockExec({
      cli: (_cmd, _args, _opts, cb) => {
        const err = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' });
        cb(err, '', '');
      },
    });

    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/timed out after \d+ms/);
  });

  it('returns error on an empty bucket list (never an empty ok)', async () => {
    mockExec({
      cli: (_cmd, _args, _opts, cb) => {
        cb(null, JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }), '');
      },
    });

    const result = await antigravityProvider.fetchQuota(makeConfig());
    expect(result.status).toBe('error');
    expect(result.error).toContain('no quota buckets');
  });
});
