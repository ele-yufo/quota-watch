import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  sunoProvider,
  parseSunoAccountUsage,
  buildSunoWindows,
  extractMcpRpcEnvelope,
} from '../../src/providers/suno.js';
import { parseSunoMcpOAuthJson, parseSunoOwnTokens, pickFreshestTokens } from '../../src/auth/credential-source.js';
import { isNetworkFailure } from '../../src/providers/base.js';
import type { ProviderConfig } from '../../src/types.js';

function makeConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'suno-main',
    provider: 'suno',
    displayName: 'Suno',
    credentials: { token: 'test-token' },
    enabled: true,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
    ...overrides,
  };
}

const LIVE_PAYLOAD = {
  allowed_models: ['v6-mini', 'v6', 'v6-wild'],
  features: ['generate.custom', 'audio.download', 'generate.stems'],
  metered_features: {},
  suno_account: {
    cancel_on: '2027-12-13T16:24:38Z',
    credits_remaining: 2500,
    download_credits_remaining: 20,
    monthly_limit: 2500,
    monthly_usage: 0,
    plan: { name: 'Pro Plan', period: 'year' },
    renews_on: '2027-12-13T16:24:38Z',
    visuals_credits_remaining: 300,
  },
};

const RPC_JSON = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  result: {
    content: [{ type: 'text', text: JSON.stringify(LIVE_PAYLOAD) }],
  },
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseSunoMcpOAuthJson', () => {
  it('extracts suno entry from Claude Code credentials mcpOAuth', () => {
    const raw = JSON.stringify({
      claudeAiOauth: { accessToken: 'claude-tok' },
      mcpOAuth: {
        'other|123': { serverName: 'other', serverUrl: 'https://example.com', accessToken: 'no' },
        'suno|9790ccd281e355c4': {
          serverName: 'suno',
          serverUrl: 'https://api.suno.com/mcp',
          accessToken: 'suno-acc',
          refreshToken: 'suno-ref',
          clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
          expiresAt: 1797182008456,
        },
      },
    });
    const tokens = parseSunoMcpOAuthJson(raw);
    expect(tokens).toEqual({
      accessToken: 'suno-acc',
      refreshToken: 'suno-ref',
      expiresAt: 1797182008456,
      source: 'suno-mcp',
      extra: {
        clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
        serverUrl: 'https://api.suno.com/mcp',
      },
    });
  });

  it('extracts suno entry from Antigravity mcp_oauth_tokens.json keyed by URL', () => {
    const raw = JSON.stringify({
      'https://api.suno.com/mcp': {
        access_token: 'agy-suno-tok',
        refresh_token: 'agy-suno-ref',
        expires_at: 1800000000000,
      },
    });
    expect(parseSunoMcpOAuthJson(raw)).toEqual({
      accessToken: 'agy-suno-tok',
      refreshToken: 'agy-suno-ref',
      expiresAt: 1800000000000,
      source: 'suno-mcp',
    });
  });

  it('extracts the current nested Antigravity token shape (expiry ISO, client_id)', () => {
    const raw = JSON.stringify({
      'https://api.suno.com/mcp': {
        client_id: 'https://antigravity.google/oauth/client-metadata.json',
        token_url: 'https://studio-api-prod.suno.com/api/v2/external/oauth/token/',
        auth_style: 1,
        token: {
          access_token: 'agy-nested-at',
          token_type: 'Bearer',
          refresh_token: 'agy-nested-rt',
          expiry: '2026-12-18T17:21:44.500311+09:00',
          expires_in: 900,
        },
      },
    });
    expect(parseSunoMcpOAuthJson(raw)).toEqual({
      accessToken: 'agy-nested-at',
      refreshToken: 'agy-nested-rt',
      expiresAt: Date.parse('2026-12-18T17:21:44.500311+09:00'),
      source: 'suno-mcp',
      extra: {
        clientId: 'https://antigravity.google/oauth/client-metadata.json',
        serverUrl: 'https://api.suno.com/mcp',
      },
    });
  });

  it('parses quota-watch own durable Suno token store (including optional tokenUrl and snake_case)', () => {
    const raw = JSON.stringify({
      accessToken: 'own-at',
      refreshToken: 'own-rt',
      expiresAt: 1800000000000,
      clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
      serverUrl: 'https://api.suno.com/mcp',
    });
    expect(parseSunoOwnTokens(raw)).toEqual({
      accessToken: 'own-at',
      refreshToken: 'own-rt',
      expiresAt: 1800000000000,
      source: 'suno-mcp',
      extra: {
        clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
        serverUrl: 'https://api.suno.com/mcp',
      },
    });

    const snake = JSON.stringify({
      access_token: 'snake-at',
      refresh_token: 'snake-rt',
      expiry: '2026-12-30T14:00:00Z',
      client_id: 'dcr-123',
      token_url: 'https://custom.suno.example/oauth/token/',
    });
    expect(parseSunoOwnTokens(snake)).toEqual({
      accessToken: 'snake-at',
      refreshToken: 'snake-rt',
      expiresAt: Date.parse('2026-12-30T14:00:00Z'),
      source: 'suno-mcp',
      extra: {
        clientId: 'dcr-123',
        tokenUrl: 'https://custom.suno.example/oauth/token/',
      },
    });
  });

  it('returns null when no suno entry is present', () => {
    expect(parseSunoMcpOAuthJson(JSON.stringify({ claudeAiOauth: { accessToken: 'x' } }))).toBeNull();
  });
});

describe('extractMcpRpcEnvelope & parseSunoAccountUsage', () => {
  it('parses plain JSON-RPC response', () => {
    const parsed = parseSunoAccountUsage(RPC_JSON);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.usage).toEqual({
      planName: 'Pro Plan',
      planPeriod: 'year',
      creditsRemaining: 2500,
      monthlyLimit: 2500,
      monthlyUsage: 0,
      downloadCreditsRemaining: 20,
      renewsOn: '2027-12-13T16:24:38.000Z',
    });
  });

  it('parses SSE event-stream JSON-RPC response', () => {
    const sse = `event: message\ndata: ${RPC_JSON}\n\n`;
    expect(extractMcpRpcEnvelope(sse)).not.toBeNull();
    const parsed = parseSunoAccountUsage(sse);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.usage.downloadCreditsRemaining).toBe(20);
  });

  it('flags auth errors inside JSON-RPC error envelopes', () => {
    const errBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32001, message: 'Unauthorized: token expired' },
    });
    const parsed = parseSunoAccountUsage(errBody);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.authError).toBe(true);
  });
});

describe('buildSunoWindows', () => {
  it('builds monthly credits window (null resetAt on yearly plan) and downloads balance window', () => {
    const windows = buildSunoWindows({
      planName: 'Pro Plan',
      planPeriod: 'year',
      creditsRemaining: 1750,
      monthlyLimit: 2500,
      monthlyUsage: 750,
      downloadCreditsRemaining: 14,
      renewsOn: '2027-12-13T16:24:38.000Z',
    });
    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      name: 'credits (1mo)',
      kind: 'month',
      used: 750,
      total: 2500,
      remaining: 1750,
      remainingPct: 70,
      unit: 'credits',
      resetAt: null,
    });
    expect(windows[1]).toMatchObject({
      name: 'downloads',
      kind: 'balance',
      used: 0,
      total: 14,
      remaining: 14,
      remainingPct: 100,
      unit: 'credits',
      resetAt: null,
    });
  });

  it('uses renewsOn as resetAt for monthly billing period and marks 0 downloads as 0%', () => {
    const windows = buildSunoWindows({
      planName: 'Pro Plan',
      planPeriod: 'month',
      creditsRemaining: 500,
      monthlyLimit: 2500,
      monthlyUsage: 2000,
      downloadCreditsRemaining: 0,
      renewsOn: '2027-01-13T16:24:38.000Z',
    });
    expect(windows[0]!.resetAt).toBe('2027-01-13T16:24:38.000Z');
    expect(windows[1]!.remaining).toBe(0);
    expect(windows[1]!.remainingPct).toBe(0);
  });
});

describe('sunoProvider.fetchQuota', () => {
  it('returns not_configured when token is missing', async () => {
    const res = await sunoProvider.fetchQuota(makeConfig({ credentials: {} }));
    expect(res.status).toBe('not_configured');
    expect(res.windows).toEqual([]);
  });

  it('returns ok with credits (1mo) and downloads windows on HTTP 200', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(RPC_JSON, { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    const res = await sunoProvider.fetchQuota(makeConfig());
    expect(res.status).toBe('ok');
    expect(res.plan).toBe('Pro Plan (year)');
    expect(res.windows.map((w) => [w.name, w.remaining, w.total])).toEqual([
      ['credits (1mo)', 2500, 2500],
      ['downloads', 20, 20],
    ]);
  });

  it('proactively flags an expiry-recorded token before the MCP call', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await sunoProvider.fetchQuota(
      makeConfig({
        credentials: {
          token: 'stale-token',
          tokenExpiresAt: String(Date.now() - 1000),
        },
      }),
    );
    expect(res.status).toBe('auth_expired');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns auth_expired on HTTP 401 so TokenManager refreshes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Unauthorized', { status: 401, statusText: 'Unauthorized' }),
    );
    const res = await sunoProvider.fetchQuota(makeConfig());
    expect(res.status).toBe('auth_expired');
  });

  it('returns rate_limited on HTTP 429', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '60' } }),
    );
    const res = await sunoProvider.fetchQuota(makeConfig());
    expect(res.status).toBe('rate_limited');
    expect(res.retryAt).toBeTruthy();
  });

  it('classifies socket errors as network failures', async () => {
    const err = Object.assign(new Error('fetch failed'), {
      cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
    });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(err);
    const res = await sunoProvider.fetchQuota(makeConfig());
    expect(res.status).toBe('error');
    expect(isNetworkFailure(res.error)).toBe(true);
  });
});

describe('pickFreshestTokens', () => {
  it('prefers the fresher keychain token over an older stale credentials file', () => {
    const staleFile = { accessToken: 'old-tok', expiresAt: Date.parse('2026-11-16T02:06:05Z'), source: 'suno-mcp' as const };
    const freshKeychain = { accessToken: 'new-tok', expiresAt: Date.parse('2026-12-13T17:13:28Z'), source: 'suno-mcp' as const };
    expect(pickFreshestTokens([staleFile, freshKeychain])?.accessToken).toBe('new-tok');
    expect(pickFreshestTokens([freshKeychain, staleFile])?.accessToken).toBe('new-tok');
  });

  it('breaks ties in caller preference order and ignores nulls', () => {
    const first = { accessToken: 'first', expiresAt: 1000, source: 'suno-mcp' as const };
    const second = { accessToken: 'second', expiresAt: 1000, source: 'suno-mcp' as const };
    expect(pickFreshestTokens([null, first, second, undefined])?.accessToken).toBe('first');
    expect(pickFreshestTokens([null, undefined])).toBeNull();
  });
});
