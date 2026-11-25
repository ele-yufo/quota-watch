import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { QuotaDB } from '@quota-watch/core';
import type { ProviderConfig, UsageSnapshot } from '@quota-watch/core';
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
  ): void {
    const now = new Date().toISOString();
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
          timestamp: now,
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
    db.recordPoll(id, 'ok');
  }

  async function call<T>(name: 'recommend_channel' | 'get_quota_overview'): Promise<T> {
    const res = await client.callTool({ name, arguments: {} });
    const text = (res.content as Array<{ type: string; text: string }>).find(
      (c) => c.type === 'text',
    )!.text;
    return JSON.parse(text) as T;
  }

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
});
