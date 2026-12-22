import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const testHome = vi.hoisted(() => ({ value: '' }));

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  homedir: () => testHome.value,
  platform: () => 'darwin',
  userInfo: () => ({ username: 'yufo' }),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFileSync: () => {
    throw new Error('no keychain in test');
  },
}));

const { refreshAndPersist } = await import('../src/auth/refresh.js');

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
});
