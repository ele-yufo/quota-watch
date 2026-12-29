import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { QuotaDB, clearLibtvCatalogCache } from '@quota-watch/core';
import type { HiddenWindows, ProviderConfig, UsageSnapshot } from '@quota-watch/core';
import { createMcpServer, type CreateMcpServerOptions } from '../src/mcp-server.js';

// ── recommend_channel ───────────────────────────────────────────────────

interface Ranked {
  providerId: string;
  score: number | null;
  reasons: string[];
}

describe('recommend_channel', () => {
  let dir: string;
  let db: QuotaDB;
  let client: Client;
  let server: ReturnType<typeof createMcpServer>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'quota-watch-mcp-'));
    db = new QuotaDB(join(dir, 'data.db'));
    server = createMcpServer(db);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function addProvider(
    id: string,
    provider: string,
    windows: Array<{ name: string; kind: UsageSnapshot['windowKind']; used: number }>,
    opts: {
      pollStatus?: 'ok' | 'error' | 'rate_limited';
      pollError?: string;
      /** how old the stored reading is (default: just now) */
      readingAgeMs?: number;
    } = {},
  ): void {
    const now = new Date().toISOString();
    const readAt = new Date(Date.now() - (opts.readingAgeMs ?? 0)).toISOString();
    const config: ProviderConfig = {
      id,
      provider,
      displayName: id,
      credentials: {},
      enabled: true,
      createdAt: now,
      updatedAt: now,
    };
    db.upsertProvider(config);
    for (const w of windows) {
      db.insertSnapshot(
        {
          timestamp: readAt,
          provider,
          account: id,
          windowName: w.name,
          windowKind: w.kind,
          used: w.used,
          total: 100,
          unit: 'percent',
          resetAt: null,
        },
        id,
      );
    }
    db.recordPoll(id, opts.pollStatus ?? 'ok', opts.pollError);
  }

  async function call<T>(name: 'recommend_channel' | 'get_quota_overview'): Promise<T> {
    const res = await client.callTool({ name, arguments: {} });
    const text = (res.content as Array<{ type: string; text: string }>).find(
      (c) => c.type === 'text',
    )!.text;
    return JSON.parse(text) as T;
  }

  /** Swap in a server built with hide rules — they are read when the server is built. */
  async function hide(rules: HiddenWindows): Promise<void> {
    await client.close();
    await server.close();
    server = createMcpServer(db, rules);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
  }

  // ── Hidden windows are out of every answer ───────────────────────────
  //
  // A family the user stopped watching must not show up in the overview, and
  // must not drag its channel's dispatch score down as a phantom constraint.

  const GPT_FAMILY = { antigravity: ['Claude+GPT (5h)', 'Claude+GPT (weekly)'] };

  it('a hidden family is left out of the overview', async () => {
    addProvider('ag-main', 'antigravity', [
      { name: 'Gemini (5h)', kind: 'session', used: 20 },
      { name: 'Claude+GPT (5h)', kind: 'session', used: 90 },
    ]);
    await hide(GPT_FAMILY);

    const overview = await call<Array<{ windows: Array<{ windowName: string }> }>>(
      'get_quota_overview',
    );
    expect(overview[0]!.windows.map((w) => w.windowName)).toEqual(['Gemini (5h)']);
  });

  it('…and no longer drags its channel down the ranking', async () => {
    addProvider('ag-main', 'antigravity', [
      { name: 'Gemini (5h)', kind: 'session', used: 20 },
      { name: 'Claude+GPT (5h)', kind: 'session', used: 90 },
    ]);
    await hide(GPT_FAMILY);

    const { ranking } = await call<{ ranking: Ranked[] }>('recommend_channel');
    // with the family visible the worst 5h bucket (10% left) would be the anchor
    expect(ranking.find((r) => r.providerId === 'ag-main')!.score).toBe(80);
  });

  it('a rule for another provider hides nothing', async () => {
    addProvider('ag-main', 'antigravity', [
      { name: 'Gemini (5h)', kind: 'session', used: 20 },
      { name: 'Claude+GPT (5h)', kind: 'session', used: 90 },
    ]);
    await hide({ kimi: ['Claude+GPT (5h)'] });

    const { ranking } = await call<{ ranking: Ranked[] }>('recommend_channel');
    expect(ranking.find((r) => r.providerId === 'ag-main')!.score).toBe(10);
  });

  it('excludes media-generation credits instead of ranking their period window', async () => {
    // LibTV's month-kind grant sits at 100% — as a time window it would
    // outrank every coding plan in this table.
    addProvider('libtv-main', 'libtv', [{ name: 'member credits (1mo)', kind: 'month', used: 0 }]);
    addProvider('kimi-main', 'kimi', [{ name: 'session (5h)', kind: 'session', used: 60 }]);

    const { recommendation, ranking } = await call<{
      recommendation: string | null;
      ranking: Ranked[];
    }>('recommend_channel');

    const libtv = ranking.find((r) => r.providerId === 'libtv-main')!;
    expect(libtv.score).toBeNull();
    expect(libtv.reasons).toEqual([
      'not a model-dispatch channel — quota is media-generation credits',
    ]);
    // the coding plans rank on as before
    expect(ranking.find((r) => r.providerId === 'kimi-main')!.score).toBe(40);
    expect(recommendation).toBe('kimi-main');
  });

  it('still reports the excluded channel’s windows in get_quota_overview', async () => {
    addProvider('libtv-main', 'libtv', [{ name: 'member credits (1mo)', kind: 'month', used: 0 }]);

    const overview = await call<Array<{ providerId: string; windows: Array<{ windowName: string }> }>>(
      'get_quota_overview',
    );

    expect(overview.find((p) => p.providerId === 'libtv-main')!.windows.map((w) => w.windowName)).toEqual([
      'member credits (1mo)',
    ]);
  });

  it('excludes Colab compute units from recommend_channel while keeping get_quota_overview', async () => {
    addProvider('colab-main', 'colab', [{ name: 'balance (CU)', kind: 'balance', used: 0 }]);
    addProvider('kimi-main', 'kimi', [{ name: 'session (5h)', kind: 'session', used: 30 }]);

    const { recommendation, ranking } = await call<{
      recommendation: string | null;
      ranking: Ranked[];
    }>('recommend_channel');
    const colab = ranking.find((r) => r.providerId === 'colab-main')!;
    expect(colab.score).toBeNull();
    expect(colab.reasons).toEqual(['not a model-dispatch channel — quota is Colab compute units']);
    expect(recommendation).toBe('kimi-main');

    const overview = await call<Array<{ providerId: string; windows: Array<{ windowName: string }> }>>(
      'get_quota_overview',
    );
    expect(overview.find((p) => p.providerId === 'colab-main')!.windows.map((w) => w.windowName)).toEqual([
      'balance (CU)',
    ]);
  });

  it('excludes Google Flow credits from recommend_channel while keeping get_quota_overview', async () => {
    addProvider('flow-main', 'flow', [
      { name: 'balance (credits)', kind: 'balance', used: 0 },
      { name: 'ultra #27', kind: 'balance', used: 0 },
    ]);
    addProvider('kimi-main', 'kimi', [{ name: 'session (5h)', kind: 'session', used: 30 }]);

    const { recommendation, ranking } = await call<{
      recommendation: string | null;
      ranking: Ranked[];
    }>('recommend_channel');
    const flow = ranking.find((r) => r.providerId === 'flow-main')!;
    expect(flow.score).toBeNull();
    expect(flow.reasons).toEqual([
      'not a model-dispatch channel — quota is Google Flow generation credits',
    ]);
    expect(recommendation).toBe('kimi-main');

    const overview = await call<Array<{ providerId: string; windows: Array<{ windowName: string }> }>>(
      'get_quota_overview',
    );
    expect(overview.find((p) => p.providerId === 'flow-main')!.windows.map((w) => w.windowName)).toEqual([
      'balance (credits)',
      'ultra #27',
    ]);
  });

  it('excludes Suno music/download credits from recommend_channel while keeping get_quota_overview', async () => {
    addProvider('suno-main', 'suno', [
      { name: 'credits (1mo)', kind: 'month', used: 0 },
      { name: 'downloads', kind: 'balance', used: 0 },
    ]);
    addProvider('kimi-main', 'kimi', [{ name: 'session (5h)', kind: 'session', used: 30 }]);

    const { recommendation, ranking } = await call<{
      recommendation: string | null;
      ranking: Ranked[];
    }>('recommend_channel');
    const suno = ranking.find((r) => r.providerId === 'suno-main')!;
    expect(suno.score).toBeNull();
    expect(suno.reasons).toEqual([
      'not a model-dispatch channel — quota is Suno music generation & download credits',
    ]);
    expect(recommendation).toBe('kimi-main');

    const overview = await call<Array<{ providerId: string; windows: Array<{ windowName: string }> }>>(
      'get_quota_overview',
    );
    expect(overview.find((p) => p.providerId === 'suno-main')!.windows.map((w) => w.windowName)).toEqual([
      'credits (1mo)',
      'downloads',
    ]);
  });

  it('excludes ElevenLabs TTS/audio credits from recommend_channel while keeping get_quota_overview', async () => {
    addProvider('elevenlabs-main', 'elevenlabs', [
      { name: 'credits (1mo)', kind: 'month', used: 14122, total: 131000, unit: 'credits' },
      { name: 'balance (credits)', kind: 'balance', used: 0, total: 116878, unit: 'credits' },
    ]);
    addProvider('kimi-main', 'kimi', [{ name: 'session (5h)', kind: 'session', used: 30 }]);

    const { recommendation, ranking } = await call<{
      recommendation: string | null;
      ranking: Ranked[];
    }>('recommend_channel');
    const el = ranking.find((r) => r.providerId === 'elevenlabs-main')!;
    expect(el.score).toBeNull();
    expect(el.reasons).toEqual([
      'not a model-dispatch channel — quota is ElevenLabs TTS/audio generation credits',
    ]);
    expect(recommendation).toBe('kimi-main');

    const overview = await call<Array<{ providerId: string; windows: Array<{ windowName: string }> }>>(
      'get_quota_overview',
    );
    expect(
      overview.find((p) => p.providerId === 'elevenlabs-main')!.windows.map((w) => w.windowName),
    ).toEqual(['balance (credits)', 'credits (1mo)']);
  });

  it('excludes AutoDL GPU balance from recommend_channel while keeping get_quota_overview', async () => {
    addProvider('autodl-main', 'autodl', [
      { name: 'balance (CNY)', kind: 'balance', used: 0, total: 1091.26, unit: 'cny' },
    ]);
    addProvider('kimi-main', 'kimi', [{ name: 'session (5h)', kind: 'session', used: 30 }]);

    const { recommendation, ranking } = await call<{
      recommendation: string | null;
      ranking: Ranked[];
    }>('recommend_channel');
    const autodl = ranking.find((r) => r.providerId === 'autodl-main')!;
    expect(autodl.score).toBeNull();
    expect(autodl.reasons).toEqual([
      'not a model-dispatch channel — quota is AutoDL GPU compute balance',
    ]);
    expect(recommendation).toBe('kimi-main');

    const overview = await call<Array<{ providerId: string; windows: Array<{ windowName: string }> }>>(
      'get_quota_overview',
    );
    expect(
      overview.find((p) => p.providerId === 'autodl-main')!.windows.map((w) => w.windowName),
    ).toEqual(['balance (CNY)']);
  });

  it('get_quota_overview follows the same display order as the dashboard', async () => {
    // Inserted in reverse of the intended display order: Claude (-50) →
    // Antigravity (-31) → GLM (-30). DB insertion order must not leak out.
    addProvider('glm-main', 'glm-cn', [{ name: 'session (5h)', kind: 'session', used: 10 }]);
    addProvider('agy-main', 'antigravity', [{ name: 'Gemini (5h)', kind: 'session', used: 10 }]);
    addProvider('claude-main', 'claude', [{ name: 'session (5h)', kind: 'session', used: 10 }]);

    const overview = await call<Array<{ providerId: string }>>('get_quota_overview');
    expect(overview.map((p) => p.providerId)).toEqual(['claude-main', 'agy-main', 'glm-main']);
  });

  it('orders channels with no reading yet by priority, like the dashboard', async () => {
    // Both are tier 2 (no snapshots); priority must still beat the name sort.
    addProvider('antigravity-main', 'antigravity', []);
    addProvider('claude-main', 'claude', []);

    const overview = await call<Array<{ providerId: string }>>('get_quota_overview');
    expect(overview.map((p) => p.providerId)).toEqual(['claude-main', 'antigravity-main']);
  });

  // ── Throttling is a wait, not a failure ──────────────────────────────
  //
  // Claude's usage endpoint throttles for up to an hour at a time. Reading
  // that as "last poll failed" dropped a healthy channel from dispatch for
  // most of every busy day.

  it('a throttled channel is still ranked on a recent reading, and says so', async () => {
    addProvider('claude-main', 'claude', [{ name: 'weekly (7d)', kind: 'week', used: 5 }], {
      pollStatus: 'rate_limited',
      pollError: 'Anthropic is rate-limiting usage reads (HTTP 429)',
      readingAgeMs: 30 * 60_000,
    });

    const { recommendation, ranking } = await call<{
      recommendation: string | null;
      ranking: Ranked[];
    }>('recommend_channel');

    const claude = ranking.find((r) => r.providerId === 'claude-main')!;
    expect(claude.score).toBe(95);
    expect(claude.reasons).toEqual([
      'weekly (7d) 95% remaining',
      'upstream rate limit — reading is 30m old (Anthropic is rate-limiting usage reads (HTTP 429))',
    ]);
    expect(recommendation).toBe('claude-main');
  });

  it('…but is excluded once the reading is too old to dispatch on', async () => {
    addProvider('claude-main', 'claude', [{ name: 'weekly (7d)', kind: 'week', used: 5 }], {
      pollStatus: 'rate_limited',
      readingAgeMs: 3 * 3600_000,
    });

    const { ranking } = await call<{ ranking: Ranked[] }>('recommend_channel');

    const claude = ranking.find((r) => r.providerId === 'claude-main')!;
    expect(claude.score).toBeNull();
    expect(claude.reasons).toEqual(['upstream rate limit; last reading 3.0h old — excluded']);
  });

  it('a real failure still excludes the channel', async () => {
    addProvider('kimi-main', 'kimi', [{ name: 'session (5h)', kind: 'session', used: 10 }], {
      pollStatus: 'error',
      pollError: 'HTTP 500',
    });

    const { ranking } = await call<{ ranking: Ranked[] }>('recommend_channel');

    const kimi = ranking.find((r) => r.providerId === 'kimi-main')!;
    expect(kimi.score).toBeNull();
    expect(kimi.reasons).toEqual(['last poll failed: HTTP 500']);
  });

  it('get_quota_overview supports optional provider filter (type, id prefix, displayName)', async () => {
    addProvider('libtv-main', 'libtv', [{ name: 'balance (credits)', kind: 'balance', used: 0 }]);
    addProvider('kimi-main', 'kimi', [{ name: 'session (5h)', kind: 'session', used: 10 }]);

    const byType = await client.callTool({ name: 'get_quota_overview', arguments: { provider: 'libtv' } });
    const filteredType = JSON.parse(
      (byType.content as Array<{ type: string; text: string }>).find((c) => c.type === 'text')!.text,
    ) as Array<{ providerId: string }>;
    expect(filteredType.map((p) => p.providerId)).toEqual(['libtv-main']);

    const byDisplayCase = await client.callTool({ name: 'get_quota_overview', arguments: { provider: 'KIMI-M' } });
    const filteredPrefix = JSON.parse(
      (byDisplayCase.content as Array<{ type: string; text: string }>).find((c) => c.type === 'text')!.text,
    ) as Array<{ providerId: string }>;
    expect(filteredPrefix.map((p) => p.providerId)).toEqual(['kimi-main']);
  });
});

// ── quote_libtv ─────────────────────────────────────────────────────────

describe('quote_libtv', () => {
  let dir: string;
  let db: QuotaDB;
  let client: Client | undefined;
  let server: ReturnType<typeof createMcpServer> | undefined;

  async function mount(opts?: CreateMcpServerOptions) {
    if (client) {
      await client.close();
      client = undefined;
    }
    if (server) {
      await server.close();
      server = undefined;
    }
    server = createMcpServer(db, undefined, opts);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
  }

  async function callQuoteRaw<T>(args: Record<string, unknown>): Promise<{ data: T; isError: boolean }> {
    const res = await client!.callTool({ name: 'quote_libtv', arguments: args });
    const text = (res.content as Array<{ type: string; text: string }>).find((c) => c.type === 'text')!.text;
    return { data: JSON.parse(text) as T, isError: Boolean(res.isError) };
  }

  async function callQuote<T>(args: Record<string, unknown>): Promise<T> {
    return (await callQuoteRaw<T>(args)).data;
  }

  function seedLibtvCachedBalance(usable = 29) {
    const now = new Date().toISOString();
    db.upsertProvider({
      id: 'libtv-main',
      provider: 'libtv',
      displayName: 'LibTV',
      credentials: {},
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });
    db.insertSnapshot(
      {
        timestamp: now,
        provider: 'libtv',
        account: 'libtv-main',
        windowName: 'balance (credits)',
        windowKind: 'balance',
        used: 0,
        total: usable,
        unit: 'credits',
        resetAt: null,
      },
      'libtv-main',
    );
    db.recordPoll('libtv-main', 'ok', undefined, '至尊版VIP');
  }

  function mockLibtvFetch(opts: { liveBalanceOk?: boolean; usable?: number } = {}) {
    const usable = opts.usable ?? 29;
    const liveOk = opts.liveBalanceOk ?? true;
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://api.liblib.tv/api/tool_spec/list') {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: '',
            data: {
              tools: [
                {
                  type: 'video',
                  toolKey: 'star-video2.6',
                  metadata: JSON.stringify({
                    modelKey: 'star-video2.6',
                    modelName: 'Seedance 2.6',
                    modelVendor: 'star-video2.6',
                    properties: {
                      resolution: { default: '720p', enum: ['720p', '1080p', '4k'], originalField: 'resolution' },
                      duration: { default: 5, min: 4, max: 30, originalField: 'duration' },
                    },
                    config: {
                      settings: {
                        text2video: ['resolution', 'duration'],
                        mixed2video: ['resolution', 'duration'],
                      },
                    },
                  }),
                },
                {
                  type: 'video',
                  toolKey: 'wanx3.0',
                  metadata: JSON.stringify({
                    modelKey: 'wanx3.0',
                    modelName: 'Wan 3.0',
                    modelVendor: 'Wan',
                    properties: {
                      resolution: { default: '720P', enum: ['480P', '720P'], originalField: 'resolution' },
                      duration: { default: 5, min: 4, max: 15, originalField: 'duration' },
                    },
                    config: {
                      settings: {
                        text2video: ['resolution', 'duration'],
                        mixed2video: ['resolution', 'duration'],
                      },
                    },
                  }),
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/landing-activities/getById?id=182')) {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: null,
            data: {
              linkUrl: JSON.stringify({
                video: [
                  { modelKey: 'star-video2.6', modelName: 'Seedance 2.6', platform: ['web'], vip: true },
                  { modelKey: 'wanx3.0', modelName: 'Wan 3.0', platform: ['web'], vip: false },
                ],
              }),
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://api.liblib.tv/api/task/generation/power/calculator') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; params?: { resolution?: string } };
        const power = body.model === 'wanx3.0' ? 40 : body.params?.resolution === '4k' ? 1040 : 260;
        const originalPrice = body.model === 'wanx3.0' ? 50 : power;
        return new Response(
          JSON.stringify({
            code: 0,
            msg: '',
            data: { power, originalPrice, discountRatio: power / originalPrice },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://api2.liblib.art/api/www/member/memberPower/list') {
        if (!liveOk) return new Response('upstream down', { status: 502 });
        return new Response(
          JSON.stringify({
            code: 0,
            msg: '',
            data: {
              list: [
                {
                  packageName: '至尊版VIP',
                  currentPower: { total: 92000, balance: 9, nextResetTime: 1800115200 },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://api2.liblib.art/api/www/member/account') {
        if (!liveOk) return new Response('upstream down', { status: 502 });
        return new Response(
          JSON.stringify({
            code: 0,
            msg: '',
            data: {
              accountLevelName: '至尊版VIP',
              attr: { usablePower: usable, totalPower: 159320, freeUsablePower: Math.max(0, usable - 9), rechargeUsablePower: 0 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  beforeEach(async () => {
    clearLibtvCatalogCache();
    dir = mkdtempSync(join(tmpdir(), 'quota-watch-mcp-libtv-'));
    db = new QuotaDB(join(dir, 'data.db'));
    await mount({ resolveLibtvCredentials: () => ({ token: 'tok-test', webid: 'wid-test' }) });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (client) {
      await client.close();
      client = undefined;
    }
    if (server) {
      await server.close();
      server = undefined;
    }
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns isError=true and not_configured when LibTV credentials are missing', async () => {
    await mount({ resolveLibtvCredentials: () => null });
    const { data, isError } = await callQuoteRaw<{ ok: boolean; status: string }>({ model: 'Seedance 2.6' });
    expect(isError).toBe(true);
    expect(data.ok).toBe(false);
    expect(data.status).toBe('not_configured');
  });

  it('quotes a single model with live balance and affordability', async () => {
    mockLibtvFetch({ usable: 500 });
    const { data: res, isError } = await callQuoteRaw<{
      ok: boolean;
      mode: string;
      modelKey: string;
      quote: { credits: number };
      balance: { source: string; usableCredits: number };
      affordability: { affordable: boolean; maxRunsWithBalance: number };
      supportedOptions: { resolutions: string[] };
    }>({ model: 'Seedance 2.6', resolution: '720p', duration: 5 });

    expect(isError).toBe(false);
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('single');
    expect(res.modelKey).toBe('star-video2.6');
    expect(res.quote.credits).toBe(260);
    expect(res.balance.source).toBe('live');
    expect(res.balance.usableCredits).toBe(500);
    expect(res.affordability).toEqual({
      affordable: true,
      remainingAfterRun: 240,
      maxRunsWithBalance: 1,
    });
    expect(res.supportedOptions.resolutions).toEqual(['720p', '1080p', '4k']);
  });

  it('falls back to cached DB balance when live balance fails or live_balance=false', async () => {
    seedLibtvCachedBalance(29);
    const fetchMock = mockLibtvFetch({ liveBalanceOk: false });

    const resFallback = await callQuote<{
      ok: boolean;
      balance: { source: string; usableCredits: number };
      balanceNote?: string;
      affordability: { affordable: boolean; maxRunsWithBalance: number };
    }>({ model: 'Seedance 2.6' });
    expect(resFallback.ok).toBe(true);
    expect(resFallback.balance.source).toBe('cached_db');
    expect(resFallback.balance.usableCredits).toBe(29);
    expect(resFallback.balanceNote).toContain('cached DB balance');
    expect(resFallback.affordability.affordable).toBe(false);

    fetchMock.mockClear();
    const resCachedOnly = await callQuote<{
      ok: boolean;
      balance: { source: string; usableCredits: number };
    }>({ model: 'Seedance 2.6', live_balance: false });
    expect(resCachedOnly.ok).toBe(true);
    expect(resCachedOnly.balance.source).toBe('cached_db');
    expect(
      fetchMock.mock.calls.some(([u]) => String(u).includes('/member/account')),
    ).toBe(false);
  });

  it('compares models sorted by price with per-model affordability and skipped entries', async () => {
    mockLibtvFetch({ usable: 100 });
    const res = await callQuote<{
      ok: boolean;
      mode: string;
      models: Array<{ modelKey: string; quote: { credits: number; discounted: boolean }; affordability: { affordable: boolean; maxRunsWithBalance: number } }>;
      skipped?: Array<{ modelKey: string }>;
    }>({ type: 'video', sort_by: 'price' });

    expect(res.ok).toBe(true);
    expect(res.mode).toBe('compare');
    expect(res.models.map((m) => m.modelKey)).toEqual(['wanx3.0', 'star-video2.6']);
    expect(res.models[0]!.quote.discounted).toBe(true);
    expect(res.models[0]!.affordability).toEqual({
      affordable: true,
      remainingAfterRun: 60,
      maxRunsWithBalance: 2,
    });
    expect(res.models[1]!.affordability.affordable).toBe(false);

    // Passing 4k skips Wan 3.0 (only supports 480P/720P) while quoting Seedance 2.6
    const res4k = await callQuote<{
      ok: boolean;
      models: Array<{ modelKey: string; quote: { credits: number } }>;
      skipped?: Array<{ modelKey: string; reason: string }>;
    }>({ type: 'video', resolution: '4k' });
    expect(res4k.ok).toBe(true);
    expect(res4k.models.map((m) => m.modelKey)).toEqual(['star-video2.6']);
    expect(res4k.skipped?.map((s) => s.modelKey)).toEqual(['wanx3.0']);

    // Combining model + models compares them together
    const combined = await callQuote<{
      ok: boolean;
      mode: string;
      models: Array<{ modelKey: string }>;
    }>({ model: 'Seedance 2.6', models: ['Wan 3.0'] });
    expect(combined.ok).toBe(true);
    expect(combined.mode).toBe('compare');
    expect(combined.models.map((m) => m.modelKey)).toEqual(['star-video2.6', 'wanx3.0']);
  });

  it('sets isError=true and preserves balanceNote on quote errors (model_not_found, invalid_params)', async () => {
    seedLibtvCachedBalance(29);
    mockLibtvFetch({ liveBalanceOk: false });

    const notFound = await callQuoteRaw<{
      ok: boolean;
      status: string;
      balance?: { source: string; usableCredits: number };
      balanceNote?: string;
    }>({ model: 'nonexistent-model' });
    expect(notFound.isError).toBe(true);
    expect(notFound.data.status).toBe('model_not_found');
    expect(notFound.data.balance?.source).toBe('cached_db');
    expect(notFound.data.balanceNote).toContain('cached DB balance');

    const badRes = await callQuoteRaw<{ ok: boolean; status: string }>({
      model: 'Wan 3.0',
      resolution: '4k',
    });
    expect(badRes.isError).toBe(true);
    expect(badRes.data.status).toBe('invalid_params');
  });

  it('forwards reference video URLs, image count, and audio duration to calculator and rejects non-http/empty ref_video_urls', async () => {
    const fetchMock = mockLibtvFetch({ usable: 500 });
    const { data, isError } = await callQuoteRaw<{
      ok: boolean;
      effectiveParams: {
        modeType: string;
        refVideoCount?: number;
        refVideoDurationSec?: number;
        refImageCount?: number;
        refAudioDurationSec?: number;
      };
      warnings?: string[];
    }>({
      model: 'Seedance 2.6',
      ref_video_urls: ['https://libtv-res.liblib.art/sample.mp4'],
      ref_video_duration_sec: 10,
      ref_image_count: 2,
      ref_audio_duration_sec: 4,
    });
    expect(isError).toBe(false);
    expect(data.ok).toBe(true);
    expect(data.effectiveParams.modeType).toBe('mixed2video');
    expect(data.effectiveParams.refVideoCount).toBe(1);
    expect(data.effectiveParams.refVideoDurationSec).toBe(10);
    expect(data.effectiveParams.refImageCount).toBe(2);
    expect(data.effectiveParams.refAudioDurationSec).toBe(4);
    expect(data.warnings).toBeUndefined();
    const calcCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/power/calculator'));
    const body = JSON.parse(String((calcCall?.[1] as RequestInit | undefined)?.body ?? '{}')) as {
      params?: { mixedList?: unknown[]; videoListV2?: unknown[]; audioListV2?: unknown[] };
    };
    expect(body.params?.mixedList).toHaveLength(4);
    expect(body.params?.videoListV2).toEqual([
      { url: 'https://libtv-res.liblib.art/sample.mp4', duration: 10 },
    ]);
    expect(body.params?.audioListV2).toEqual([
      { url: 'https://example.invalid/ref.mp3', duration: 4 },
    ]);

    // Non-http schemes & empty arrays are rejected at MCP Zod schema validation
    const fileUrlRes = await client!.callTool({
      name: 'quote_libtv',
      arguments: { type: 'video', ref_video_urls: ['file:///tmp/bad.mp4'] },
    });
    expect(fileUrlRes.isError).toBe(true);

    const emptyUrlsRes = await client!.callTool({
      name: 'quote_libtv',
      arguments: { model: 'Seedance 2.6', ref_video_urls: [] },
    });
    expect(emptyUrlsRes.isError).toBe(true);
  });

  it('falls back to DB-stored LibTV credentials when CLI credentials file is absent', async () => {
    const prevDir = process.env.LIBTV_CONFIG_DIR;
    const prevTok = process.env.LIBTV_TOKEN;
    process.env.LIBTV_CONFIG_DIR = join(dir, 'empty-libtv');
    delete process.env.LIBTV_TOKEN;
    try {
      const now = new Date().toISOString();
      db.upsertProvider({
        id: 'libtv-db',
        provider: 'libtv',
        displayName: 'LibTV',
        credentials: { token: 'db-tok', webid: 'db-wid' },
        enabled: true,
        createdAt: now,
        updatedAt: now,
      });
      mockLibtvFetch({ usable: 300 });
      await mount(); // no override — uses defaultResolveLibtvCredentials(db)

      const { data, isError } = await callQuoteRaw<{ ok: boolean; modelKey: string }>({
        model: 'Seedance 2.6',
      });
      expect(isError).toBe(false);
      expect(data.ok).toBe(true);
      expect(data.modelKey).toBe('star-video2.6');
    } finally {
      if (prevDir === undefined) delete process.env.LIBTV_CONFIG_DIR;
      else process.env.LIBTV_CONFIG_DIR = prevDir;
      if (prevTok === undefined) delete process.env.LIBTV_TOKEN;
      else process.env.LIBTV_TOKEN = prevTok;
    }
  });

  it('get_token_usage aggregates multi-host LLM tokens with provider & host filters', async () => {
    const now = new Date().toISOString();
    db.upsertTokenEvents([
      {
        sourceId: 'MacBook-Pro:claude:m1',
        host: 'MacBook-Pro',
        provider: 'claude',
        timestamp: now,
        model: 'claude-opus-5-6',
        project: 'quota-watch',
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 3000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 4500,
      },
      {
        sourceId: '2080TI:agy:c1:s1',
        host: '2080TI',
        provider: 'antigravity',
        timestamp: now,
        model: 'gemini-4-neon-xhigh',
        project: 'Video_Production/Scripts',
        inputTokens: 2000,
        outputTokens: 400,
        cacheReadTokens: 8000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 10400,
      },
    ]);
    await mount();
    const raw1 = await client!.callTool({
      name: 'get_token_usage',
      arguments: { range: '7d' },
    });
    expect(raw1.isError).not.toBe(true);
    const res = JSON.parse(
      (raw1.content as Array<{ text: string }>)[0]!.text,
    ) as {
      totals: { totalTokens: number; calls: number };
      byProvider: Array<{ provider: string; totalTokens: number }>;
      hosts: string[];
    };
    expect(res.totals).toMatchObject({ totalTokens: 14900, calls: 2 });
    expect(res.hosts).toEqual(['2080TI', 'MacBook-Pro']);
    expect(res.byProvider[0]).toMatchObject({ provider: 'antigravity', totalTokens: 10400 });

    const raw2 = await client!.callTool({
      name: 'get_token_usage',
      arguments: { range: '7d', provider: 'claude', host: 'MacBook-Pro' },
    });
    const filtered = JSON.parse(
      (raw2.content as Array<{ text: string }>)[0]!.text,
    ) as { totals: { totalTokens: number; calls: number } };
    expect(filtered.totals).toMatchObject({ totalTokens: 4500, calls: 1 });
  });
});
