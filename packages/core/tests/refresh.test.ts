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

const securityMock = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFile: securityMock.execFile,
}));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  platform: () => 'darwin',
  // no ~/.claude/.credentials.json here: the login lives in the keychain only
  homedir: () => '/nonexistent-quota-watch-test-home',
  userInfo: () => ({ username: 'yufo' }),
}));

const { refreshAndPersist, lastRefreshFailure } = await import('../src/auth/refresh.js');

interface ScriptedKeychain {
  byUser?: string;
  byService?: string;
  /** a newer Claude Code keeps the login under a hash-suffixed service name */
  suffixed?: { name: string; byUser?: string; byService?: string };
}

/** Script the keychain: which entries exist and what they hold. Returns the writes, with every lookup attached. */
function keychain(entries: ScriptedKeychain) {
  const writes = [] as string[][] & { lookups: string[][] };
  writes.lookups = [];
  securityMock.execFile.mockImplementation(
    (
      file: string,
      args: string[],
      _opts: unknown,
      cb: (err: Error | null, stdout?: string, stderr?: string) => void,
    ) => {
      const done = (fn: () => string) => {
        try {
          cb(null, fn(), '');
        } catch (err) {
          cb(err as Error, '', (err as Error).message);
        }
      };
      done(() => {
        if (file !== 'security') throw new Error('unexpected binary');
        const [verb, ...rest] = args;
        if (verb === 'dump-keychain') {
          return entries.suffixed ? `class: "genp"\n    "svce"<blob>="${entries.suffixed.name}"\n` : '';
        }
        if (verb === 'add-generic-password') {
          writes.push(args);
          return '';
        }
        if (verb !== 'find-generic-password') throw new Error('unexpected verb');
        writes.lookups.push(args);
        const account = rest.includes('-a') ? rest[rest.indexOf('-a') + 1] : undefined;
        const service = rest[rest.indexOf('-s') + 1];
        const holder =
          service === SERVICE ? entries : service === entries.suffixed?.name ? entries.suffixed : undefined;
        if (!holder) throw new Error('could not be found');
        if (account !== undefined) {
          // asking without -w prints the entry's attributes; "acct" names the account
          if (!rest.includes('-w')) return `"acct"<blob>="${account}"\n`;
          if (account === 'yufo' && holder.byUser !== undefined) return holder.byUser;
          throw new Error('could not be found');
        }
        if (!rest.includes('-w')) return '"acct"<blob>="legacy-account"\n';
        if (holder.byService !== undefined) return holder.byService;
        throw new Error('could not be found');
      });
    },
  );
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

  it('leaves a dead refresh token alone — nothing is written and records failure reason', async () => {
    const writes = keychain({ byUser: REAL, byService: DECOY });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: 'invalid_grant' }),
      })),
    );

    expect(await refreshAndPersist('claude')).toBeNull();
    expect(writes).toHaveLength(0);
    expect(lastRefreshFailure('claude')).toMatchObject({
      kind: 'http',
      status: 400,
      errorCode: 'invalid_grant',
      message: 'refresh HTTP 400: invalid_grant',
    });
  });

  // ── Where the tokens are written back ───────────────────────────────
  //
  // The read knew how to find a login kept under a hash-suffixed service
  // name, but handed back neither that name nor the account — and the
  // write-back went to the plain service name. Claude Code's own item kept
  // its refresh token, already rotated and dead, and a second item was
  // created or clobbered under the plain name.

  const SUFFIXED = 'Claude Code-credentials-9f3a1c';
  const ROTATED = { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 };

  it('a login kept under a hash-suffixed service name is written back there, not to the plain name', async () => {
    const writes = keychain({ byService: DECOY, suffixed: { name: SUFFIXED, byUser: REAL } });
    vi.stubGlobal('fetch', tokenEndpointAnswers(ROTATED));

    expect((await refreshAndPersist('claude'))?.accessToken).toBe('at-1');
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual(expect.arrayContaining(['add-generic-password', '-U', '-s', SUFFIXED, '-a', 'yufo']));
    expect(writes[0]).not.toContain(SERVICE);
    expect(writes[0]!.at(-1)).toContain('"refreshToken":"rt-1"');
  });

  it('a suffixed service is asked by account first, so a decoy under it cannot shadow the login', async () => {
    const writes = keychain({ suffixed: { name: SUFFIXED, byUser: REAL, byService: DECOY } });
    vi.stubGlobal('fetch', tokenEndpointAnswers(ROTATED));

    expect((await refreshAndPersist('claude'))?.accessToken).toBe('at-1');
    expect(writes[0]).toEqual(expect.arrayContaining(['-s', SUFFIXED, '-a', 'yufo']));
  });

  it('the slow keychain dump is only taken when the plain name comes up empty', async () => {
    keychain({ byUser: REAL, byService: DECOY });
    vi.stubGlobal('fetch', tokenEndpointAnswers(ROTATED));

    await refreshAndPersist('claude');
    expect(securityMock.execFile.mock.calls.some(([, args]) => (args as string[])[0] === 'dump-keychain')).toBe(false);
  });

  it('an item rotated by someone else mid-flight is left alone — their state is the newer one', async () => {
    const entries: ScriptedKeychain = { byUser: REAL, byService: DECOY };
    const writes = keychain(entries);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        // the official CLI refreshed while our exchange was in flight
        entries.byUser = JSON.stringify({
          claudeAiOauth: { accessToken: 'at-cli', refreshToken: 'rt-cli', expiresAt: 2 },
          mcpOAuth: {},
        });
        return { ok: true, json: async () => ROTATED };
      }),
    );

    // our tokens are still good for this poll; the item is not touched
    expect((await refreshAndPersist('claude'))?.refreshToken).toBe('rt-1');
    expect(writes).toHaveLength(0);
  });
});
