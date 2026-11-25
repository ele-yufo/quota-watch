import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The refresh path for a keychain-only Claude login. `security` is scripted
// with the two entries observed live (2026-11): the one Claude Code writes
// (account = local username, holds the OAuth blob) and a decoy under the same
// service name holding only MCP plugin state.
const SERVICE = 'Claude Code-credentials';
const REAL = JSON.stringify({
  claudeAiOauth: { accessToken: 'at-0', refreshToken: 'rt-0', expiresAt: 1 },
  mcpOAuth: {},
});
const DECOY = JSON.stringify({ mcpOAuth: { 'plugin:x': { accessToken: '', discoveryState: {} } } });

const securityMock = vi.hoisted(() => ({ execFileSync: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFileSync: securityMock.execFileSync,
}));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  platform: () => 'darwin',
  // no ~/.claude/.credentials.json here: the login lives in the keychain only
  homedir: () => '/nonexistent-quota-watch-test-home',
  userInfo: () => ({ username: 'yufo' }),
}));

const { refreshAndPersist } = await import('../src/auth/refresh.js');

/** Script the keychain: which entries exist and what they hold. */
function keychain(entries: { byUser?: string; byService?: string }) {
  const writes: string[][] = [];
  securityMock.execFileSync.mockImplementation((file: string, args: string[]) => {
    if (file !== 'security') throw new Error('unexpected binary');
    const [verb, ...rest] = args;
    if (verb === 'dump-keychain') return '';
    if (verb === 'add-generic-password') {
      writes.push(args);
      return '';
    }
    if (verb !== 'find-generic-password') throw new Error('unexpected verb');
    const account = rest.includes('-a') ? rest[rest.indexOf('-a') + 1] : undefined;
    const service = rest[rest.indexOf('-s') + 1];
    if (service !== SERVICE) throw new Error('could not be found');
    if (account !== undefined) {
      // asking without -w prints the entry's attributes; "acct" names the account
      if (!rest.includes('-w')) return `"acct"<blob>="${account}"\n`;
      if (account === 'yufo' && entries.byUser !== undefined) return entries.byUser;
      throw new Error('could not be found');
    }
    if (!rest.includes('-w')) return '"acct"<blob>="legacy-account"\n';
    if (entries.byService !== undefined) return entries.byService;
    throw new Error('could not be found');
  });
  return writes;
}

function tokenEndpointAnswers(tokens: object) {
  return vi.fn(async () => ({ ok: true, json: async () => tokens }));
}

describe('refreshAndPersist("claude") — keychain-only login', () => {
  beforeEach(() => {
    // no network at all unless a test says what the token endpoint answers
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('refreshes through the entry Claude Code writes, even with a decoy under the same service name', async () => {
    // The old lookup asked by service name alone, hit the decoy, found no
    // refresh token and gave up — so proactive refresh silently never ran.
    const writes = keychain({ byUser: REAL, byService: DECOY });
    const tokenFetch = tokenEndpointAnswers({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 });
    vi.stubGlobal('fetch', tokenFetch);

    const refreshed = await refreshAndPersist('claude');

    expect(refreshed).toMatchObject({ accessToken: 'at-1', refreshToken: 'rt-1' });
    expect(tokenFetch).toHaveBeenCalledOnce();
    // written back to the same entry, not to a new one beside the decoy
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual(
      expect.arrayContaining(['add-generic-password', '-U', '-s', SERVICE, '-a', 'yufo']),
    );
    expect(writes[0]!.at(-1)).toContain('"refreshToken":"rt-1"');
  });

  it('falls back to an account-less legacy entry and writes back under its own account', async () => {
    const writes = keychain({ byService: REAL });
    vi.stubGlobal(
      'fetch',
      tokenEndpointAnswers({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 }),
    );

    const refreshed = await refreshAndPersist('claude');

    expect(refreshed?.accessToken).toBe('at-1');
    expect(writes[0]).toEqual(
      expect.arrayContaining(['-s', SERVICE, '-a', 'legacy-account']),
    );
  });

  it('gives up without asking the token endpoint when only the decoy exists', async () => {
    keychain({ byService: DECOY });
    const tokenFetch = tokenEndpointAnswers({ access_token: 'never' });
    vi.stubGlobal('fetch', tokenFetch);

    expect(await refreshAndPersist('claude')).toBeNull();
    expect(tokenFetch).not.toHaveBeenCalled();
  });

  it('leaves a dead refresh token alone — nothing is written', async () => {
    const writes = keychain({ byUser: REAL, byService: DECOY });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 400 })));

    expect(await refreshAndPersist('claude')).toBeNull();
    expect(writes).toHaveLength(0);
  });
});
