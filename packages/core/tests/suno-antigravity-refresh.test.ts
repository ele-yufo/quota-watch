import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const testHome = vi.hoisted(() => ({ value: '' }));
const securityMock = vi.hoisted(() => ({
  execFile: vi.fn(),
  keychainBlob: null as string | null,
}));

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  homedir: () => testHome.value,
  platform: () => 'darwin',
  userInfo: () => ({ username: 'yufo' }),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFile: securityMock.execFile,
  execFileSync: () => {
    throw new Error('sync security should not be used by refresh');
  },
}));

const { refreshAndPersist, lastRefreshFailure } = await import('../src/auth/refresh.js');
const { readSunoMcpCredentialsAsync, invalidateSunoKeychainCache } = await import(
  '../src/auth/credential-source.js'
);

const AGY_PATH = () => join(testHome.value, '.gemini', 'antigravity-cli', 'mcp_oauth_tokens.json');
const CLAUDE_PATH = () => join(testHome.value, '.claude', '.credentials.json');
const OWN_PATH = () => join(testHome.value, '.quota-watch', 'suno-oauth.json');

function writeAgy(refreshToken = 'agy-rt-0') {
  mkdirSync(join(testHome.value, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(
    AGY_PATH(),
    JSON.stringify({
      'https://api.suno.com/mcp': {
        client_id: 'https://antigravity.google/oauth/client-metadata.json',
        token_url: 'https://studio-api-prod.suno.com/api/v2/external/oauth/token/',
        auth_style: 1,
        token: {
          access_token: 'agy-at-0',
          token_type: 'Bearer',
          refresh_token: refreshToken,
          expiry: '2030-01-01T00:00:00+09:00',
          expires_in: 900,
        },
      },
    }),
  );
}

function writeStaleClaude() {
  mkdirSync(join(testHome.value, '.claude'), { recursive: true });
  writeFileSync(
    CLAUDE_PATH(),
    JSON.stringify({
      mcpOAuth: {
        'suno|9790ccd281e355c4': {
          serverName: 'suno',
          serverUrl: 'https://api.suno.com/mcp',
          accessToken: 'old-at',
          refreshToken: 'dead-rt',
          clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
          expiresAt: Date.parse('2026-11-16T02:06:05Z'),
        },
      },
    }),
  );
}

function tokenReply(body: object) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('refreshAndPersist("suno") — Antigravity token store', () => {
  beforeEach(() => {
    testHome.value = mkdtempSync(join(tmpdir(), 'qw-suno-refresh-'));
    invalidateSunoKeychainCache();
    securityMock.keychainBlob = null;
    securityMock.execFile.mockReset();
    securityMock.execFile.mockImplementation(
      (
        file: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout?: string, stderr?: string) => void,
      ) => {
        if (file !== 'security') {
          cb(new Error('unexpected binary'));
          return;
        }
        if (args[0] === 'add-generic-password') {
          securityMock.keychainBlob = args.at(-1) ?? null;
          cb(null, '', '');
          return;
        }
        if (args[0] === 'find-generic-password' && securityMock.keychainBlob) {
          cb(null, args.includes('-w') ? securityMock.keychainBlob : '"acct"<blob>="yufo"\n', '');
          return;
        }
        cb(new Error('no keychain in test'), '', 'could not be found');
      },
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(testHome.value, { recursive: true, force: true });
  });

  it('prefers the fresher Antigravity login and writes the rotated token back in its nested shape', async () => {
    writeAgy();
    writeStaleClaude();
    const fetchMock = vi.fn(async () =>
      tokenReply({ access_token: 'agy-at-1', refresh_token: 'agy-rt-1', expires_in: 900 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const refreshed = await refreshAndPersist('suno');

    expect(refreshed).toMatchObject({ accessToken: 'agy-at-1', refreshToken: 'agy-rt-1' });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://studio-api-prod.suno.com/api/v2/external/oauth/token/');
    const form = new URLSearchParams(String(init.body));
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.get('refresh_token')).toBe('agy-rt-0');
    expect(form.get('client_id')).toBe('https://antigravity.google/oauth/client-metadata.json');
    expect(form.get('resource')).toBe('https://api.suno.com/mcp');

    const saved = JSON.parse(readFileSync(AGY_PATH(), 'utf-8'))['https://api.suno.com/mcp'];
    expect(saved.client_id).toBe('https://antigravity.google/oauth/client-metadata.json');
    expect(saved.token).toMatchObject({
      access_token: 'agy-at-1',
      refresh_token: 'agy-rt-1',
      token_type: 'Bearer',
    });
    expect(Date.parse(saved.token.expiry)).toBeGreaterThan(Date.now());
    // the stale Claude Code file is left alone
    const claude = JSON.parse(readFileSync(CLAUDE_PATH(), 'utf-8'));
    expect(claude.mcpOAuth['suno|9790ccd281e355c4'].refreshToken).toBe('dead-rt');
    const own = JSON.parse(readFileSync(OWN_PATH(), 'utf-8'));
    expect(own).toMatchObject({ accessToken: 'agy-at-1', refreshToken: 'agy-rt-1' });
  });

  it('refreshes the durable quota-watch mirror first and keeps it when external stores vanish', async () => {
    mkdirSync(join(testHome.value, '.quota-watch'), { recursive: true });
    writeFileSync(
      OWN_PATH(),
      JSON.stringify({
        accessToken: 'own-at-0',
        refreshToken: 'own-rt-0',
        expiresAt: Date.now() + 900_000,
        clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
        serverUrl: 'https://api.suno.com/mcp',
      }),
    );
    writeStaleClaude();
    const fetchMock = vi.fn(async () =>
      tokenReply({ access_token: 'own-at-1', refresh_token: 'own-rt-1', expires_in: 900 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const refreshed = await refreshAndPersist('suno');
    expect(refreshed).toMatchObject({ accessToken: 'own-at-1', refreshToken: 'own-rt-1' });
    const form = new URLSearchParams(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
    expect(form.get('refresh_token')).toBe('own-rt-0');
    const saved = JSON.parse(readFileSync(OWN_PATH(), 'utf-8'));
    expect(saved).toMatchObject({ accessToken: 'own-at-1', refreshToken: 'own-rt-1' });
    // stale external file untouched
    expect(
      JSON.parse(readFileSync(CLAUDE_PATH(), 'utf-8')).mcpOAuth['suno|9790ccd281e355c4'].refreshToken,
    ).toBe('dead-rt');
    // proactive refresh on a live own store must not touch macOS Keychain at all
    expect(securityMock.execFile).not.toHaveBeenCalled();
  });

  it('records timeout failure without falling through to stale Claude file or Keychain', async () => {
    mkdirSync(join(testHome.value, '.quota-watch'), { recursive: true });
    writeFileSync(
      OWN_PATH(),
      JSON.stringify({
        accessToken: 'own-at-0',
        refreshToken: 'own-rt-0',
        expiresAt: Date.now() + 60_000,
        clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
        serverUrl: 'https://api.suno.com/mcp',
      }),
    );
    writeStaleClaude();
    const fetchMock = vi.fn(async () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(await refreshAndPersist('suno')).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(securityMock.execFile).not.toHaveBeenCalled();
    expect(lastRefreshFailure('suno')).toMatchObject({
      kind: 'timeout',
      message: expect.stringContaining('timed out'),
    });
  });

  it('falls back to macOS Keychain when a live own token returns invalid_grant', async () => {
    mkdirSync(join(testHome.value, '.quota-watch'), { recursive: true });
    writeFileSync(
      OWN_PATH(),
      JSON.stringify({
        accessToken: 'own-at-0',
        refreshToken: 'own-dead-rt',
        expiresAt: Date.now() + 60_000,
        clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
        serverUrl: 'https://api.suno.com/mcp',
      }),
    );
    securityMock.keychainBlob = JSON.stringify({
      mcpOAuth: {
        'suno|9790ccd281e355c4': {
          serverName: 'suno',
          serverUrl: 'https://api.suno.com/mcp',
          accessToken: 'kc-at-0',
          refreshToken: 'kc-live-rt',
          clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
          expiresAt: Date.now() + 300_000,
        },
      },
    });
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const rt = new URLSearchParams(String(init.body)).get('refresh_token');
      if (rt === 'kc-live-rt') {
        return tokenReply({ access_token: 'kc-at-1', refresh_token: 'kc-rt-1', expires_in: 900 });
      }
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const refreshed = await refreshAndPersist('suno');
    expect(refreshed).toMatchObject({ accessToken: 'kc-at-1', refreshToken: 'kc-rt-1' });
    expect(lastRefreshFailure('suno')).toBeNull();
    const own = JSON.parse(readFileSync(OWN_PATH(), 'utf-8'));
    expect(own).toMatchObject({ accessToken: 'kc-at-1', refreshToken: 'kc-rt-1' });
  });

  it('prefers a fresh Keychain login up front once the own store is already expired', async () => {
    mkdirSync(join(testHome.value, '.quota-watch'), { recursive: true });
    writeFileSync(
      OWN_PATH(),
      JSON.stringify({
        accessToken: 'own-old-at',
        refreshToken: 'own-dead-rt',
        expiresAt: Date.now() - 3600_000,
        clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
        serverUrl: 'https://api.suno.com/mcp',
      }),
    );
    securityMock.keychainBlob = JSON.stringify({
      mcpOAuth: {
        'suno|9790ccd281e355c4': {
          serverName: 'suno',
          serverUrl: 'https://api.suno.com/mcp',
          accessToken: 'kc-fresh-at',
          refreshToken: 'kc-fresh-rt',
          clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
          expiresAt: Date.now() + 900_000,
        },
      },
    });
    const fetchMock = vi.fn(async () =>
      tokenReply({ access_token: 'kc-at-2', refresh_token: 'kc-rt-2', expires_in: 900 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const refreshed = await refreshAndPersist('suno');
    expect(refreshed).toMatchObject({ accessToken: 'kc-at-2', refreshToken: 'kc-rt-2' });
    expect(fetchMock).toHaveBeenCalledOnce();
    const form = new URLSearchParams(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
    expect(form.get('refresh_token')).toBe('kc-fresh-rt');
  });

  it('leaves Antigravity file alone when it rotated the token mid-flight', async () => {
    writeAgy();
    const fetchMock = vi.fn(async () => {
      writeAgy('agy-rt-other');
      return tokenReply({ access_token: 'agy-at-1', refresh_token: 'agy-rt-1', expires_in: 900 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const refreshed = await refreshAndPersist('suno');
    expect(refreshed?.accessToken).toBe('agy-at-1');
    const saved = JSON.parse(readFileSync(AGY_PATH(), 'utf-8'))['https://api.suno.com/mcp'];
    expect(saved.token.access_token).toBe('agy-at-0');
    expect(saved.token.refresh_token).toBe('agy-rt-other');
  });

  it('readSunoMcpCredentialsAsync skips Keychain while own token is unexpired (including proactive window) and probes once expired', async () => {
    mkdirSync(join(testHome.value, '.quota-watch'), { recursive: true });
    // Inside the 120s proactive refresh lead window (expires in 60s), still unexpired:
    // must NOT probe macOS Keychain before sunoProvider triggers proactive refresh.
    writeFileSync(
      OWN_PATH(),
      JSON.stringify({
        accessToken: 'own-live-at',
        refreshToken: 'own-live-rt',
        expiresAt: Date.now() + 60_000,
        clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
        serverUrl: 'https://api.suno.com/mcp',
      }),
    );
    const live = await readSunoMcpCredentialsAsync();
    expect(live?.accessToken).toBe('own-live-at');
    expect(securityMock.execFile).not.toHaveBeenCalled();

    // Once the own token is actually expired (<= Date.now()), Keychain is probed asynchronously so a fresh re-login wins.
    writeFileSync(
      OWN_PATH(),
      JSON.stringify({
        accessToken: 'own-expiring-at',
        refreshToken: 'own-expiring-rt',
        expiresAt: Date.now() - 10_000,
        clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
        serverUrl: 'https://api.suno.com/mcp',
      }),
    );
    const { utimesSync } = await import('node:fs');
    const future = new Date(Date.now() + 5000);
    utimesSync(OWN_PATH(), future, future);

    securityMock.keychainBlob = JSON.stringify({
      mcpOAuth: {
        'suno|9790ccd281e355c4': {
          serverName: 'suno',
          serverUrl: 'https://api.suno.com/mcp',
          accessToken: 'kc-newer-at',
          refreshToken: 'kc-newer-rt',
          clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
          expiresAt: Date.now() + 900_000,
        },
      },
    });
    const recovered = await readSunoMcpCredentialsAsync();
    expect(recovered?.accessToken).toBe('kc-newer-at');
    expect(securityMock.execFile).toHaveBeenCalled();
  });

  it('keeps Antigravity file in sync across a second rotation when agy and own tie on expiresAt', async () => {
    writeAgy('agy-rt-0');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        tokenReply({ access_token: 'agy-at-1', refresh_token: 'agy-rt-1', expires_in: 900 }),
      )
      .mockResolvedValueOnce(
        tokenReply({ access_token: 'agy-at-2', refresh_token: 'agy-rt-2', expires_in: 900 }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await refreshAndPersist('suno');
    await refreshAndPersist('suno');

    const savedAgy = JSON.parse(readFileSync(AGY_PATH(), 'utf-8'))['https://api.suno.com/mcp'];
    const savedOwn = JSON.parse(readFileSync(OWN_PATH(), 'utf-8'));
    expect(savedAgy.token).toMatchObject({ access_token: 'agy-at-2', refresh_token: 'agy-rt-2' });
    expect(savedOwn).toMatchObject({ accessToken: 'agy-at-2', refreshToken: 'agy-rt-2' });
  });

  it('overwrites a revoked future-expiry own mirror on fallback recovery and surfaces fallback timeout over stale invalid_grant', async () => {
    mkdirSync(join(testHome.value, '.quota-watch'), { recursive: true });
    writeFileSync(
      OWN_PATH(),
      JSON.stringify({
        accessToken: 'own-revoked-at',
        refreshToken: 'own-revoked-rt',
        expiresAt: Date.now() + 3600_000,
        clientId: 'https://antigravity.google/oauth/client-metadata.json',
        serverUrl: 'https://api.suno.com/mcp',
      }),
    );
    securityMock.keychainBlob = JSON.stringify({
      mcpOAuth: {
        'suno|9790ccd281e355c4': {
          serverName: 'suno',
          serverUrl: 'https://api.suno.com/mcp',
          accessToken: 'kc-at-0',
          refreshToken: 'kc-live-rt',
          expiresAt: Date.now() + 300_000,
        },
      },
    });
    // First test: own gets 400 invalid_grant, fallback keychain hits TimeoutError -> must surface timeout
    const timeoutFetch = vi.fn(async (_url: string, init: RequestInit) => {
      const rt = new URLSearchParams(String(init.body)).get('refresh_token');
      if (rt === 'own-revoked-rt') {
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      }
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    });
    vi.stubGlobal('fetch', timeoutFetch);
    expect(await refreshAndPersist('suno')).toBeNull();
    expect(lastRefreshFailure('suno')?.kind).toBe('timeout');

    // Second test: fallback keychain succeeds with shorter expires_in (900s < 3600s) and omits clientId ->
    // mirror must be overwritten with the new token AND the Claude Code clientId used in the exchange.
    const recoverFetch = vi.fn(async (_url: string, init: RequestInit) => {
      const rt = new URLSearchParams(String(init.body)).get('refresh_token');
      if (rt === 'kc-live-rt') {
        return tokenReply({ access_token: 'kc-at-new', refresh_token: 'kc-rt-new', expires_in: 900 });
      }
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    });
    vi.stubGlobal('fetch', recoverFetch);
    const recovered = await refreshAndPersist('suno');
    expect(recovered).toMatchObject({ accessToken: 'kc-at-new', refreshToken: 'kc-rt-new' });
    const own = JSON.parse(readFileSync(OWN_PATH(), 'utf-8'));
    expect(own).toMatchObject({
      accessToken: 'kc-at-new',
      refreshToken: 'kc-rt-new',
      clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
    });
  });

  it('treats HTTP 502 as transient (no Keychain fallback) and classifies non-JSON 200 as invalid_response', async () => {
    mkdirSync(join(testHome.value, '.quota-watch'), { recursive: true });
    writeFileSync(
      OWN_PATH(),
      JSON.stringify({
        accessToken: 'own-at-0',
        refreshToken: 'own-rt-0',
        expiresAt: Date.now() + 60_000,
        clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
        serverUrl: 'https://api.suno.com/mcp',
      }),
    );
    writeStaleClaude();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Bad Gateway', { status: 502 })));
    expect(await refreshAndPersist('suno')).toBeNull();
    expect(securityMock.execFile).not.toHaveBeenCalled();
    expect(lastRefreshFailure('suno')).toMatchObject({ kind: 'http', status: 502 });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>oops</html>', { status: 200 })));
    expect(await refreshAndPersist('suno')).toBeNull();
    expect(lastRefreshFailure('suno')?.kind).toBe('invalid_response');

    // Empty refresh_token string must not wipe the existing refresh token
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => tokenReply({ access_token: 'own-at-1', refresh_token: '', expires_in: 900 })),
    );
    const kept = await refreshAndPersist('suno');
    expect(kept).toMatchObject({ accessToken: 'own-at-1', refreshToken: 'own-rt-0' });
  });
});
