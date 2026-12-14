import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { QuotaDB } from '@quota-watch/core';
import type { HiddenWindows, ProviderConfig, UsageSnapshot } from '@quota-watch/core';
import { createMcpServer } from '../src/mcp-server.js';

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
});
