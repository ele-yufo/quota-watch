import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The Claude credential reader caches its keychain read (a `security` call can
 * stall the daemon's event loop for seconds). Reviewed 2026-12-08: nothing
 * forgot that cache when a refresh replaced the item, and the reason recorded
 * by one failed read outlived it into the next, successful-but-empty one.
 */

const fake = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  execFile: vi.fn(),
  items: {} as Record<string, string>,
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFileSync: fake.execFileSync,
  execFile: fake.execFile,
}));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  platform: () => 'darwin',
  // no ~/.claude/.credentials.json here: the login lives in the keychain only
  homedir: () => '/nonexistent-quota-watch-test-home',
  userInfo: () => ({ username: 'yufo' }),
}));

const {
  resolveCliTokens,
  resolveCliTokensAsync,
  claudeKeychainReadError,
  invalidateClaudeKeychainCache,
} = await import('../src/auth/credential-source.js');

const SERVICE = 'Claude Code-credentials';
const login = (accessToken: string) =>
  JSON.stringify({ claudeAiOauth: { accessToken, refreshToken: 'r'.repeat(40), expiresAt: 1 } });
const MCP_ONLY = JSON.stringify({ mcpOAuth: { 'plugin:x': { accessToken: '', discoveryState: {} } } });

/** What `security` does on this call: answers with the item, or fails with this text. */
let keychainAnswers: 'item' | 'fail' = 'item';
const failure = () =>
  Object.assign(new Error('security: SecKeychainSearchCopyAttributes: The user name or passphrase you entered is not correct.'), {
    stderr: 'SecKeychainSearchCopyAttributes: Timed out waiting for the user.',
  });

beforeEach(() => {
  fake.items = {};
  keychainAnswers = 'item';
  invalidateClaudeKeychainCache();
  const handleSecurity = (file: string, args: string[]): string => {
    if (file !== 'security') throw new Error('unexpected binary');
    if (args[0] === 'dump-keychain') return '';
    const service = args[args.indexOf('-s') + 1]!;
    if (keychainAnswers === 'fail') throw failure();
    if (fake.items[service] === undefined) {
      throw Object.assign(new Error('security: could not be found'), { stderr: 'could not be found' });
    }
    return args.includes('-w') ? fake.items[service]! : `"acct"<blob>="yufo"\n`;
  };
  fake.execFileSync.mockReset();
  fake.execFileSync.mockImplementation(handleSecurity);
  fake.execFile.mockReset();
  fake.execFile.mockImplementation(
    (
      file: string,
      args: string[],
      _opts: unknown,
      cb: (err: Error | null, stdout?: string, stderr?: string) => void,
    ) => {
      try {
        cb(null, handleSecurity(file, args), '');
      } catch (err) {
        const e = err as Error & { stderr?: string };
        cb(e, '', e.stderr ?? e.message);
      }
    },
  );
});

describe('the keychain read cache', () => {
  it('holds a reading for a minute — and is forgotten the moment a refresh replaces the item', () => {
    fake.items[SERVICE] = login('at-0');
    expect(resolveCliTokens('claude')?.accessToken).toBe('at-0');

    // the official CLI (or quota-watch's own refresh) wrote a new token…
    fake.items[SERVICE] = login('at-1');
    // …and the cache would keep handing out the replaced one
    expect(resolveCliTokens('claude')?.accessToken).toBe('at-0');
    invalidateClaudeKeychainCache();
    expect(resolveCliTokens('claude')?.accessToken).toBe('at-1');
  });

  it('a fresh read does not inherit the reason of the one before it', () => {
    fake.items[SERVICE] = MCP_ONLY; // a machine with the CLI installed but never logged in
    keychainAnswers = 'fail'; // …read once while the keychain was locked
    expect(resolveCliTokens('claude')).toBeNull();
    expect(claudeKeychainReadError()).toMatch(/Timed out/);

    invalidateClaudeKeychainCache(); // the screen is unlocked; ask again
    keychainAnswers = 'item';
    expect(resolveCliTokens('claude')).toBeNull();
    // the truth now is that there is no token — not that the keychain timed out
    expect(claudeKeychainReadError()).toBeNull();
  });

  it('async resolution uses non-blocking execFile and shares the cache and invalidation', async () => {
    fake.items[SERVICE] = login('at-async-0');
    expect((await resolveCliTokensAsync('claude'))?.accessToken).toBe('at-async-0');
    expect(fake.execFile).toHaveBeenCalled();
    expect(fake.execFileSync).not.toHaveBeenCalled();

    fake.items[SERVICE] = login('at-async-1');
    expect((await resolveCliTokensAsync('claude'))?.accessToken).toBe('at-async-0');
    invalidateClaudeKeychainCache();
    expect((await resolveCliTokensAsync('claude'))?.accessToken).toBe('at-async-1');
  });

  it('surfaces a clean timeout message (not raw command line) when async execFile is killed by timeout', async () => {
    fake.execFile.mockImplementation(
      (
        _file: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout?: string, stderr?: string) => void,
      ) => {
        const err = Object.assign(
          new Error('Command failed: security find-generic-password -a yufo -s Claude Code-credentials -w\n'),
          { killed: true, signal: 'SIGTERM', code: null },
        );
        cb(err, '', '');
      },
    );
    expect(await resolveCliTokensAsync('claude')).toBeNull();
    expect(claudeKeychainReadError()).toMatch(/timed out/i);
    expect(claudeKeychainReadError()).not.toContain('Command failed:');
  });
});
