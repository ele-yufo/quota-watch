import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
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
    throw new Error('sync security must never be called for Suno');
  },
}));

const { refreshAndPersist, lastRefreshFailure } = await import('../src/auth/refresh.js');
const {
  readSunoMcpCredentials,
  readSunoMcpCredentialsAsync,
  resolveCliTokens,
  resolveCliTokensAsync,
} = await import('../src/auth/credential-source.js');

const AGY_PATH = () => join(testHome.value, '.gemini', 'antigravity-cli', 'mcp_oauth_tokens.json');
const CLAUDE_PATH = () => join(testHome.value, '.claude', '.credentials.json');
const CODEX_PATH = () => join(testHome.value, '.codex', 'auth.json');
const OWN_PATH = () => join(testHome.value, '.quota-watch', 'suno-oauth.json');

function writeExternalStores() {
  mkdirSync(join(testHome.value, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(
    AGY_PATH(),
    JSON.stringify({
      'https://api.suno.com/mcp': {
        client_id: 'https://antigravity.google/oauth/client-metadata.json',
        token_url: 'https://studio-api-prod.suno.com/api/v2/external/oauth/token/',
        auth_style: 1,
        token: {
          access_token: 'agy-at-live',
          token_type: 'Bearer',
          refresh_token: 'agy-rt-live',
          expiry: '2030-01-01T00:00:00+09:00',
          expires_in: 900,
        },
      },
    }),
  );
  mkdirSync(join(testHome.value, '.claude'), { recursive: true });
  writeFileSync(
    CLAUDE_PATH(),
    JSON.stringify({
      mcpOAuth: {
        'suno|9790ccd281e355c4': {
          serverName: 'suno',
          serverUrl: 'https://api.suno.com/mcp',
          accessToken: 'claude-at-live',
          refreshToken: 'claude-rt-live',
          clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
          expiresAt: Date.now() + 900_000,
        },
      },
    }),
  );
  mkdirSync(join(testHome.value, '.codex'), { recursive: true });
  writeFileSync(
    CODEX_PATH(),
    JSON.stringify({
      tokens: { access_token: 'codex-at-live', refresh_token: 'codex-rt-live' },
    }),
  );
  securityMock.keychainBlob = JSON.stringify({
    mcpOAuth: {
      'suno|9790ccd281e355c4': {
        serverName: 'suno',
        serverUrl: 'https://api.suno.com/mcp',
        accessToken: 'kc-at-live',
        refreshToken: 'kc-rt-live',
        clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
        expiresAt: Date.now() + 900_000,
      },
    },
  });
}

function writeOwn(overrides: Record<string, unknown> = {}, mode = 0o600) {
  mkdirSync(join(testHome.value, '.quota-watch'), { recursive: true });
  writeFileSync(
    OWN_PATH(),
    JSON.stringify({
      accessToken: 'own-at-0',
      refreshToken: 'own-rt-0',
      expiresAt: Date.now() + 60_000,
      clientId: 'dcr-6f8lqqpCrfbinY9dSx3VLA',
      serverUrl: 'https://api.suno.com/mcp',
      ...overrides,
    }),
    { mode },
  );
}

function tokenReply(body: object) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Suno strict token isolation (~/.quota-watch/suno-oauth.json only)', () => {
  beforeEach(() => {
    testHome.value = mkdtempSync(join(tmpdir(), 'qw-suno-isolated-'));
    securityMock.keychainBlob = null;
    securityMock.execFile.mockReset();
    securityMock.execFile.mockImplementation(
      (
        _file: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout?: string, stderr?: string) => void,
      ) => {
        cb(new Error('Keychain must never be probed for Suno'));
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(testHome.value, { recursive: true, force: true });
  });

  it('refreshes ONLY ~/.quota-watch/suno-oauth.json with its own DCR clientId, enforces 0600, and leaves external stores untouched', async () => {
    writeOwn({}, 0o644);
    writeExternalStores();
    const fetchMock = vi.fn(async () =>
      tokenReply({ access_token: 'own-at-1', refresh_token: 'own-rt-1', expires_in: 900 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const refreshed = await refreshAndPersist('suno');
    expect(refreshed).toMatchObject({ accessToken: 'own-at-1', refreshToken: 'own-rt-1' });
    expect(fetchMock).toHaveBeenCalledOnce();

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://studio-api-prod.suno.com/api/v2/external/oauth/token/');
    const form = new URLSearchParams(String(init.body));
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.get('refresh_token')).toBe('own-rt-0');
    expect(form.get('client_id')).toBe('dcr-6f8lqqpCrfbinY9dSx3VLA');
    expect(form.get('resource')).toBe('https://api.suno.com/mcp');

    const own = JSON.parse(readFileSync(OWN_PATH(), 'utf-8'));
    expect(own).toMatchObject({
      accessToken: 'own-at-1',
      refreshToken: 'own-rt-1',
      clientId: 'dcr-6f8lqqpCrfbinY9dSx3VLA',
    });
    expect(statSync(OWN_PATH()).mode & 0o777).toBe(0o600);

    // External stores must remain 100% untouched and macOS Keychain never probed
    expect(JSON.parse(readFileSync(AGY_PATH(), 'utf-8'))['https://api.suno.com/mcp'].token.refresh_token).toBe('agy-rt-live');
    expect(JSON.parse(readFileSync(CLAUDE_PATH(), 'utf-8')).mcpOAuth['suno|9790ccd281e355c4'].refreshToken).toBe('claude-rt-live');
    expect(JSON.parse(readFileSync(CODEX_PATH(), 'utf-8')).tokens.refresh_token).toBe('codex-rt-live');
    expect(securityMock.execFile).not.toHaveBeenCalled();
  });

  it('maintains continuity across back-to-back rotations and invalidates stat cache immediately', async () => {
    const customUrl = 'https://custom.suno.example/oauth/token/';
    const customServer = 'https://custom.suno.example/mcp';
    writeOwn({ tokenUrl: customUrl, serverUrl: customServer });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        tokenReply({ access_token: 'own-at-1', refresh_token: 'own-rt-1', expires_in: 900 }),
      )
      .mockResolvedValueOnce(
        tokenReply({ access_token: 'own-at-2', refresh_token: 'own-rt-2', expires_in: 900 }),
      );
    vi.stubGlobal('fetch', fetchMock);

    // Prime read cache before rotation
    expect(readSunoMcpCredentials()?.accessToken).toBe('own-at-0');

    await refreshAndPersist('suno');
    expect(readSunoMcpCredentials()?.accessToken).toBe('own-at-1');

    await refreshAndPersist('suno');
    expect(readSunoMcpCredentials()?.accessToken).toBe('own-at-2');

    const [url2, init2] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(url2).toBe(customUrl);
    const form2 = new URLSearchParams(String(init2.body));
    expect(form2.get('refresh_token')).toBe('own-rt-1');
    expect(form2.get('client_id')).toBe('dcr-6f8lqqpCrfbinY9dSx3VLA');
    expect(form2.get('resource')).toBe(customServer);
    expect(JSON.parse(readFileSync(OWN_PATH(), 'utf-8'))).toMatchObject({
      accessToken: 'own-at-2',
      refreshToken: 'own-rt-2',
      clientId: 'dcr-6f8lqqpCrfbinY9dSx3VLA',
      serverUrl: customServer,
      tokenUrl: customUrl,
    });
  });

  it('NEVER falls back to Claude Code, Antigravity, Codex, or Keychain when own token returns invalid_grant', async () => {
    writeOwn({ refreshToken: 'own-dead-rt' });
    writeExternalStores();
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    expect(await refreshAndPersist('suno')).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(securityMock.execFile).not.toHaveBeenCalled();
    expect(lastRefreshFailure('suno')).toMatchObject({
      kind: 'http',
      status: 400,
      errorCode: 'invalid_grant',
    });
    expect(JSON.parse(readFileSync(AGY_PATH(), 'utf-8'))['https://api.suno.com/mcp'].token.refresh_token).toBe('agy-rt-live');
    expect(JSON.parse(readFileSync(CLAUDE_PATH(), 'utf-8')).mcpOAuth['suno|9790ccd281e355c4'].refreshToken).toBe('claude-rt-live');
  });

  it('NEVER reads or steals external stores when ~/.quota-watch/suno-oauth.json is missing, expired, or lacks clientId', async () => {
    writeExternalStores();

    // Missing own file
    expect(readSunoMcpCredentials()).toBeNull();
    expect(await readSunoMcpCredentialsAsync()).toBeNull();
    expect(resolveCliTokens('suno')).toBeNull();
    expect(await resolveCliTokensAsync('suno')).toBeNull();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect(await refreshAndPersist('suno')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(securityMock.execFile).not.toHaveBeenCalled();
    expect(lastRefreshFailure('suno')?.kind).toBe('no_refresh_token');

    // Missing clientId fails explicitly without falling back to Claude Code's clientId
    mkdirSync(join(testHome.value, '.quota-watch'), { recursive: true });
    writeFileSync(
      OWN_PATH(),
      JSON.stringify({ accessToken: 'own-no-cid', refreshToken: 'own-rt-no-cid', expiresAt: Date.now() - 10_000 }),
    );
    expect(await refreshAndPersist('suno')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lastRefreshFailure('suno')?.message).toContain('clientId');

    // Expired own file: credential reader returns own file only (never shadows with external stores)
    writeOwn({ accessToken: 'own-old-at', refreshToken: 'own-old-rt', expiresAt: Date.now() - 60_000 });
    expect(readSunoMcpCredentials()?.accessToken).toBe('own-old-at');
    expect((await readSunoMcpCredentialsAsync())?.accessToken).toBe('own-old-at');
    expect(securityMock.execFile).not.toHaveBeenCalled();
  });

  it('enforces strict CAS on mid-flight replacement, deletion, truncated JSON, and cleared refreshToken', async () => {
    // 1. Mid-flight replacement
    writeOwn({ refreshToken: 'own-rt-0' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        writeOwn({ accessToken: 'fresh-at', refreshToken: 'fresh-rt', clientId: 'dcr-new' });
        return tokenReply({ access_token: 'own-at-1', refresh_token: 'own-rt-1', expires_in: 900 });
      }),
    );
    expect((await refreshAndPersist('suno'))?.accessToken).toBe('own-at-1');
    expect(JSON.parse(readFileSync(OWN_PATH(), 'utf-8'))).toMatchObject({
      accessToken: 'fresh-at',
      refreshToken: 'fresh-rt',
      clientId: 'dcr-new',
    });

    // 2. Mid-flight deletion: must NOT resurrect deleted file
    writeOwn({ refreshToken: 'own-rt-del' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        unlinkSync(OWN_PATH());
        return tokenReply({ access_token: 'own-at-del', refresh_token: 'own-rt-del-next', expires_in: 900 });
      }),
    );
    expect((await refreshAndPersist('suno'))?.accessToken).toBe('own-at-del');
    expect(existsSync(OWN_PATH())).toBe(false);

    // 3. Mid-flight truncated/partial JSON: must NOT clobber concurrent rewrite
    writeOwn({ refreshToken: 'own-rt-trunc' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        writeFileSync(OWN_PATH(), '{"refreshToken":');
        return tokenReply({ access_token: 'own-at-trunc', refresh_token: 'own-rt-trunc-next', expires_in: 900 });
      }),
    );
    expect((await refreshAndPersist('suno'))?.accessToken).toBe('own-at-trunc');
    expect(readFileSync(OWN_PATH(), 'utf-8')).toBe('{"refreshToken":');

    // 4. Mid-flight cleared refreshToken: must NOT overwrite
    writeOwn({ refreshToken: 'own-rt-clear' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        writeOwn({ refreshToken: '' });
        return tokenReply({ access_token: 'own-at-clear', refresh_token: 'own-rt-clear-next', expires_in: 900 });
      }),
    );
    expect((await refreshAndPersist('suno'))?.accessToken).toBe('own-at-clear');
    expect(JSON.parse(readFileSync(OWN_PATH(), 'utf-8')).refreshToken).toBe('');
  });

  it('normalizes snake_case-seeded files, strips stale aliases, and prevents empty camelCase shadowing', async () => {
    mkdirSync(join(testHome.value, '.quota-watch'), { recursive: true });
    writeFileSync(
      OWN_PATH(),
      JSON.stringify({
        accessToken: '',
        access_token: 'snake-at-0',
        refreshToken: '',
        refresh_token: 'snake-rt-0',
        expires_at: Math.floor((Date.now() + 60_000) / 1000),
        expires_in: 900,
        clientId: '',
        client_id: 'dcr-snake-client',
        server_url: 'https://api.suno.com/mcp',
        token_url: 'https://studio-api-prod.suno.com/api/v2/external/oauth/token/',
        note: 'keep-custom-field',
      }),
    );
    const resolved = readSunoMcpCredentials();
    expect(resolved).toMatchObject({
      accessToken: 'snake-at-0',
      refreshToken: 'snake-rt-0',
      extra: {
        clientId: 'dcr-snake-client',
        serverUrl: 'https://api.suno.com/mcp',
        tokenUrl: 'https://studio-api-prod.suno.com/api/v2/external/oauth/token/',
      },
    });

    const fetchMock = vi.fn(async () =>
      tokenReply({ access_token: 'snake-at-1', refresh_token: 'snake-rt-1', expires_in: 900 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const refreshed = await refreshAndPersist('suno');
    expect(refreshed).toMatchObject({ accessToken: 'snake-at-1', refreshToken: 'snake-rt-1' });
    const form = new URLSearchParams(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
    expect(form.get('client_id')).toBe('dcr-snake-client');

    const onDisk = JSON.parse(readFileSync(OWN_PATH(), 'utf-8')) as Record<string, unknown>;
    expect(onDisk).toMatchObject({
      accessToken: 'snake-at-1',
      refreshToken: 'snake-rt-1',
      clientId: 'dcr-snake-client',
      serverUrl: 'https://api.suno.com/mcp',
      note: 'keep-custom-field',
    });
    for (const stale of ['access_token', 'refresh_token', 'expires_at', 'expiry', 'expires_in', 'client_id', 'server_url', 'token_url']) {
      expect(onDisk[stale]).toBeUndefined();
    }
  });

  it('classifies TimeoutError, HTTP 502, non-JSON 200, and preserves refresh_token on empty rotation', async () => {
    writeOwn();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }),
    );
    expect(await refreshAndPersist('suno')).toBeNull();
    expect(lastRefreshFailure('suno')).toMatchObject({ kind: 'timeout' });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('Bad Gateway', { status: 502 })));
    expect(await refreshAndPersist('suno')).toBeNull();
    expect(lastRefreshFailure('suno')).toMatchObject({ kind: 'http', status: 502 });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>oops</html>', { status: 200 })));
    expect(await refreshAndPersist('suno')).toBeNull();
    expect(lastRefreshFailure('suno')?.kind).toBe('invalid_response');

    // Empty refresh_token string must not wipe the existing refresh token
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => tokenReply({ access_token: 'own-at-kept', refresh_token: '', expires_in: 900 })),
    );
    const kept = await refreshAndPersist('suno');
    expect(kept).toMatchObject({ accessToken: 'own-at-kept', refreshToken: 'own-rt-0' });
    expect(JSON.parse(readFileSync(OWN_PATH(), 'utf-8')).refreshToken).toBe('own-rt-0');
  });
});
