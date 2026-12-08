import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ProviderConfig } from '../../src/types.js';

/**
 * Which local port is the IDE's Connect service, and what the channel then
 * reports. Live 2026-12-08 against IDE 2.35.1: the server listens on three
 * ports — one answers Connect over TLS, one over plain HTTP, and the third
 * (another local service) answers every request with a 401 whose body is not
 * JSON. Signed out, the Connect ports answer 500 in Connect's own envelope.
 */

const fake = vi.hoisted(() => ({
  /** `${port}/status` and `${port}/quota` → [status, body] for that RPC */
  replies: {} as Record<string, [number, string]>,
  execFile: vi.fn(),
}));
vi.mock('node:child_process', () => ({ execFile: fake.execFile }));
vi.mock('node:http', () => ({ default: { request: transportRequest } }));
vi.mock('node:https', () => ({ default: { request: transportRequest } }));

function transportRequest(
  options: { hostname?: string; port?: number; path?: string },
  onResponse: (res: unknown) => void,
) {
  const key = options.path?.includes('GetUserStatus') ? 'status' : 'quota';
  const [status, body] = fake.replies[`${options.port}/${key}`] ?? [0, ''];
  const req = new EventEmitter() as EventEmitter & { write: () => boolean; end: () => void; destroy: () => void };
  req.write = () => true;
  req.destroy = () => {};
  req.end = () => {
    queueMicrotask(() => {
      if (status === 0) {
        req.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
        return;
      }
      const res = new EventEmitter() as EventEmitter & { statusCode: number };
      res.statusCode = status;
      onResponse(res);
      res.emit('data', Buffer.from(body));
      res.emit('end');
    });
  };
  return req;
}

const { antigravityProvider } = await import('../../src/providers/antigravity.js');
const { invalidateLocalEndpoint, resolveLocalEndpoint } = await import(
  '../../src/providers/antigravity-local.js'
);

// live shape, IDE 2.35.1: no token and no port on the command line
const PS_ROW =
  'yufo  8564  11.3  1.1 491317296 547136  ??  S  2:37AM  4:45.70 ' +
  '/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone ' +
  '--override_ide_name antigravity';
const PS_AUX = `USER             PID  %CPU %MEM      VSZ    RSS   TT  STAT STARTED      TIME COMMAND\n${PS_ROW}\n`;
const PS_EWW = `${PS_ROW} HOME=/Users/yufo ANTIGRAVITY_SERVER_CSRF_TOKEN=tok123 PATH=/usr/bin\n`;
const LSOF =
  'COMMAND     PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME\n' +
  'language_  8564 yufo   12u  IPv4 0x123      0t0  TCP 127.0.0.1:53757 (LISTEN)\n' +
  'language_  8564 yufo   13u  IPv4 0x124      0t0  TCP 127.0.0.1:53809 (LISTEN)\n';

const SIGNED_OUT = JSON.stringify({
  code: 'internal',
  message: 'You are not logged into Antigravity (error ID: 3f2a-91)',
});
const QUOTA_OK = JSON.stringify({
  groups: [
    {
      displayName: 'Gemini Models',
      buckets: [
        { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.5 },
        { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.25 },
      ],
    },
  ],
});

const CONFIG: ProviderConfig = {
  id: 'antigravity-main',
  provider: 'antigravity',
  displayName: 'Antigravity',
  credentials: {},
  enabled: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

type CliCallback = (err: null, out: { stdout: string; stderr: string }) => void;

/** execFile in callback form, as the module promisifies it (options are optional). */
function cliAnswerer(stdoutFor: (file: string, args: string[]) => string) {
  return ((...call: unknown[]) => {
    const file = String(call[0]);
    const args = call[1] as string[];
    (call.find((a) => typeof a === 'function') as CliCallback)(null, { stdout: stdoutFor(file, args), stderr: '' });
  }) as never;
}

function answerCli(psAux: string, psEww: string, lsof: string): void {
  fake.execFile.mockImplementation(
    cliAnswerer((file, args) =>
      file === 'ps' ? (args[0] === 'aux' ? psAux : psEww) : lsof,
    ),
  );
}

const REAL_PLATFORM = process.platform;

beforeEach(() => {
  fake.replies = {};
  fake.execFile.mockReset();
  answerCli(PS_AUX, PS_EWW, LSOF);
  invalidateLocalEndpoint();
});

afterEach(() => {
  // the module branches on process.platform directly
  Object.defineProperty(process, 'platform', { value: REAL_PLATFORM, configurable: true });
});

describe('antigravity local endpoint', () => {
  it('a signed-out IDE is reported as signed out — not as not running', async () => {
    // both Connect ports answer with the service's own error; the third port
    // is the other local service with its bare, non-JSON 401
    fake.replies = {
      '53757/status': [500, SIGNED_OUT],
      '53757/quota': [500, SIGNED_OUT],
      '53809/status': [500, SIGNED_OUT],
      '53809/quota': [500, SIGNED_OUT],
    };

    const quota = await antigravityProvider.fetchQuota(CONFIG);
    expect(quota.status).toBe('auth_expired');
    expect(quota.error).toMatch(/signed out — sign in again/);
    expect(quota.error).toMatch(/not logged into Antigravity/);
    expect(quota.error).not.toMatch(/not running/);
  });

  it('a port that answers normally wins over one answering with an error', async () => {
    fake.replies = {
      '53757/status': [500, SIGNED_OUT], // listed first
      '53757/quota': [500, SIGNED_OUT],
      '53809/status': [200, '{"email":"someone@example.com"}'],
      '53809/quota': [200, QUOTA_OK],
    };

    const quota = await antigravityProvider.fetchQuota(CONFIG);
    expect(quota.status).toBe('ok');
    expect(quota.windows.map((w) => w.name)).toEqual(['Gemini (5h)', 'Gemini (weekly)']);
    expect(quota.account).toBe('someone@example.com');
  });

  it('only bare refusals from the other local service still mean "not running"', async () => {
    fake.replies = {
      '53757/status': [401, 'Unauthorized'],
      '53757/quota': [401, 'Unauthorized'],
      '53809/status': [401, 'Unauthorized'],
      '53809/quota': [401, 'Unauthorized'],
    };

    const quota = await antigravityProvider.fetchQuota(CONFIG);
    expect(quota.status).toBe('not_configured');
    expect(quota.error).toMatch(/IDE is not running/);
  });

  it('on Linux the environment read settles instead of hanging the channel forever', async () => {
    // The 2.35.1 row carries no token, so the token is read from
    // /proc/<pid>/environ. fs/promises.readFile returns a Promise; wrapped in
    // promisify() it never settled, and one stuck poll blocked every later
    // one for the channel. There is no /proc here, so the read must reject,
    // be caught, and discovery must go on to fail for its real reason.
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    fake.execFile.mockImplementation(cliAnswerer((file) => (file === 'ps' ? PS_AUX : '')));

    const settled = Promise.race([
      resolveLocalEndpoint().then(
        () => 'resolved',
        (err: Error) => `rejected: ${err.message}`,
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 2000)),
    ]);
    expect(await settled).toMatch(/rejected: no listening ports found for pid 8564/);
  });
});
