import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { ensureTlsConfig } from '../src/certs.js';
import { QuotaDB } from '../src/db.js';
import { QuotaScheduler } from '../src/scheduler.js';
import { ProviderRegistry } from '../src/providers/registry.js';
import { startApiServer } from '../src/api-server.js';
import { getProviderCategory, PROVIDER_AUTH_META } from '../src/auth/provider-meta.js';
import { quotaOk, percentWindow } from '../src/providers/base.js';
import type { ProviderConfig } from '../src/types.js';

let dir: string;
let db: QuotaDB;
let scheduler: QuotaScheduler;
let server: Server;
let basePort: number;
let caPem: string;

const PROVIDER: ProviderConfig = {
  id: 'test-1',
  provider: 'fake',
  displayName: 'Fake',
  credentials: {},
  enabled: true,
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
};

const fakeAdapter = {
  id: 'fake',
  displayName: 'Fake',
  fetchQuota: vi.fn(async () =>
    quotaOk('fake', 'test-1', 'test-plan', [
      percentWindow('weekly (7d)', 'week', 20, null),
      percentWindow('session (5h)', 'session', 10, null),
    ]),
  ),
};

async function listen(
  token: string | null,
  hiddenWindows?: Record<string, string[]>,
): Promise<void> {
  const tls = ensureTlsConfig(join(dir, 'certs'));
  caPem = readFileSync(tls.caPath, 'utf-8');
  server = await startApiServer({
    db,
    scheduler,
    host: '127.0.0.1',
    port: 0,
    token,
    hiddenWindows,
    tls: { certPath: tls.certPath, keyPath: tls.keyPath, caPath: tls.caPath },
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  basePort = addr.port;
}

/** HTTPS request pinned to the daemon's own CA — Node's fetch can't take a ca option. */
function api(
  path: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; json(): Promise<unknown> }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: basePort,
        path,
        method: init?.method ?? 'GET',
        ca: caPem,
        headers: init?.headers,
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, json: async () => (body ? JSON.parse(body) : null) }),
        );
      },
    );
    req.on('error', reject);
    req.end(init?.body);
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'qw-api-'));
  db = new QuotaDB(join(dir, 'data.db'));
  db.upsertProvider(PROVIDER);
  const registry = new ProviderRegistry();
  registry.register(fakeAdapter);
  scheduler = new QuotaScheduler({ registry, db });
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  scheduler.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('daemon API server', () => {
  it('GET /health reports providers and poll intervals', async () => {
    await listen(null);
    const res = await api('/health');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(body.pid).toBe(process.pid);
    expect(body.providers).toHaveLength(1);
    expect(body.providers[0].id).toBe('test-1');
    expect(body.providers[0].pollIntervalMs).toBeGreaterThan(0);
  });

  it('POST /poll triggers an immediate fetch and /quota returns kind-sorted windows', async () => {
    await listen(null);
    const poll = await api('/poll', { method: 'POST' });
    expect(poll.status).toBe(200);
    expect(fakeAdapter.fetchQuota).toHaveBeenCalled();

    const res = await api('/quota');
    const body = await res.json();
    expect(body).toHaveLength(1);
    expect(body[0].providerId).toBe('test-1');
    // session before week regardless of insert order
    expect(body[0].windows.map((w: { windowKind: string }) => w.windowKind)).toEqual([
      'session',
      'week',
    ]);
  });

  it('GET /quota attaches live poll state so stale snapshots are detectable', async () => {
    await listen(null);
    await api('/poll', { method: 'POST' });
    db.recordPoll('test-1', 'ok');

    const res = await api('/quota');
    const body = (await res.json()) as Array<{
      providerId: string;
      poll: { lastPollAt: string; lastStatus: string; lastError: string | null; plan: string | null } | null;
    }>;
    expect(body[0]!.poll).not.toBeNull();
    expect(body[0]!.poll!.lastStatus).toBe('ok');
    expect(Date.parse(body[0]!.poll!.lastPollAt)).not.toBeNaN();

    // a failing provider must surface status=error while keeping old windows
    db.recordPoll('test-1', 'error', 'auth cookie likely expired');
    const res2 = await api('/quota');
    const body2 = (await res2.json()) as Array<{
      poll: { lastStatus: string; lastError: string | null; plan: string | null };
      windows: unknown[];
    }>;
    expect(body2[0]!.poll.lastStatus).toBe('error');
    expect(body2[0]!.poll.lastError).toContain('cookie');
    expect(body2[0]!.windows.length).toBeGreaterThan(0);
  });

  it('GET /quota flags a failed poll that died on the network path, and only that', async () => {
    await listen(null);
    const read = async () =>
      (
        (await (await api('/quota')).json()) as Array<{
          poll: { lastError: string | null; network?: boolean };
        }>
      )[0]!.poll;

    // proxy node switch, DNS, route: the channel is fine, the path to it broke
    db.recordPoll('test-1', 'error', 'fetch failed (ECONNRESET)');
    expect(await read()).toMatchObject({ lastError: 'fetch failed (ECONNRESET)', network: true });
    db.recordPoll('test-1', 'error', 'GET /x failed: fetch failed (UND_ERR_CONNECT_TIMEOUT)');
    expect((await read()).network).toBe(true);

    // the upstream answering (HTTP status, auth) is not a network failure
    db.recordPoll('test-1', 'error', 'HTTP 500: Internal Server Error');
    expect((await read()).network).toBeUndefined();
    db.recordPoll('test-1', 'error', 'dreamina user_credit failed: Command failed: dreamina user_credit');
    expect((await read()).network).toBeUndefined();

    // a healthy poll carries no flag at all
    db.recordPoll('test-1', 'ok');
    expect(await read()).toMatchObject({ lastStatus: 'ok' });
    expect((await read()).network).toBeUndefined();
  });

  it('POST /poll?provider=x polls only that provider', async () => {
    await listen(null);
    const res = await api('/poll?provider=test-1', { method: 'POST' });
    expect((await res.json()).polled).toBe('test-1');
  });

  it('POST /poll?provider=x refreshes a newly re-enabled provider immediately', async () => {
    // Seed a stale pre-pause snapshot (0% remaining) while the provider is paused
    db.upsertProvider({ ...PROVIDER, id: 'p-paused', displayName: 'Paused', enabled: false });
    db.insertSnapshot(
      {
        timestamp: '2026-12-10T00:00:00.000Z',
        provider: 'fake',
        account: 'p-paused',
        windowName: 'session (5h)',
        windowKind: 'session',
        used: 100,
        total: 100,
        unit: 'percent',
        resetAt: null,
      },
      'p-paused',
    );
    scheduler.start();
    await listen(null);

    // Re-enable in DB and poke /poll?provider=p-paused (exact web PATCH flow)
    db.upsertProvider({ ...PROVIDER, id: 'p-paused', displayName: 'Paused', enabled: true });
    const poll = await api('/poll?provider=p-paused', { method: 'POST' });
    expect(poll.status).toBe(200);

    const body = (await (await api('/quota')).json()) as Array<{
      providerId: string;
      windows: Array<{ windowName: string; remainingPct: number }>;
    }>;
    const paused = body.find((p) => p.providerId === 'p-paused');
    const session = paused?.windows.find((w) => w.windowName === 'session (5h)');
    expect(session?.remainingPct).toBe(90); // refreshed from fakeAdapter (10% used)
  });

  it('GET /quota leaves out a window the app config hides — and only that one', async () => {
    await listen(null, { fake: ['weekly (7d)'] });
    await api('/poll', { method: 'POST' });

    const body = (await (await api('/quota')).json()) as Array<{
      windows: Array<{ windowName: string }>;
    }>;
    expect(body).toHaveLength(1);
    expect(body[0]!.windows.map((w) => w.windowName)).toEqual(['session (5h)']);
  });

  it('a hiddenWindows rule for another provider hides nothing', async () => {
    await listen(null, { antigravity: ['weekly (7d)'] });
    await api('/poll', { method: 'POST' });

    const body = (await (await api('/quota')).json()) as Array<{
      windows: Array<{ windowName: string }>;
    }>;
    expect(body[0]!.windows.map((w) => w.windowName)).toEqual(['session (5h)', 'weekly (7d)']);
  });

  it('GET /quota tags every provider with its dashboard category (llm vs media vs gpu)', async () => {
    db.upsertProvider({ ...PROVIDER, id: 'p-claude', provider: 'claude', displayName: 'Claude' });
    db.upsertProvider({ ...PROVIDER, id: 'p-flow', provider: 'flow', displayName: 'Google Flow' });
    db.upsertProvider({ ...PROVIDER, id: 'p-suno', provider: 'suno', displayName: 'Suno' });
    db.upsertProvider({ ...PROVIDER, id: 'p-elevenlabs', provider: 'elevenlabs', displayName: 'ElevenLabs' });
    db.upsertProvider({ ...PROVIDER, id: 'p-libtv', provider: 'libtv', displayName: 'LibTV' });
    db.upsertProvider({ ...PROVIDER, id: 'p-dreamina', provider: 'dreamina', displayName: 'Dreamina' });
    db.upsertProvider({ ...PROVIDER, id: 'p-colab', provider: 'colab', displayName: 'Google Colab' });
    db.upsertProvider({ ...PROVIDER, id: 'p-autodl', provider: 'autodl', displayName: 'AutoDL' });
    await listen(null);

    const body = (await (await api('/quota')).json()) as Array<{
      providerId: string;
      category: string;
    }>;
    const byId = new Map(body.map((p) => [p.providerId, p.category]));
    expect(byId.get('test-1')).toBe('llm'); // unknown slug defaults to llm
    expect(byId.get('p-claude')).toBe('llm');
    expect(byId.get('p-flow')).toBe('media');
    expect(byId.get('p-suno')).toBe('media');
    expect(byId.get('p-elevenlabs')).toBe('media');
    expect(byId.get('p-libtv')).toBe('media');
    expect(byId.get('p-dreamina')).toBe('media');
    expect(byId.get('p-colab')).toBe('gpu');
    expect(byId.get('p-autodl')).toBe('gpu');

    // Every registered provider maps cleanly to one of the three dashboard tabs
    for (const meta of PROVIDER_AUTH_META) {
      expect(['llm', 'media', 'gpu']).toContain(getProviderCategory(meta.slug));
    }
  });

  it('unknown routes return 404', async () => {
    await listen(null);
    const res = await api('/nope');
    expect(res.status).toBe(404);
  });

  it('loopback requests skip token auth when no token is configured', async () => {
    await listen(null);
    const res = await api('/health');
    expect(res.status).toBe(200);
  });

  it('token auth applies to loopback too when a token is set', async () => {
    // Behind an frp tunnel the daemon sees every connection as 127.0.0.1, so a
    // loopback exemption with a token configured would expose the public
    // internet unauthenticated — token mode is strict everywhere.
    await listen('secret-token');
    const res = await api('/health');
    expect(res.status).toBe(401);
    const authed = await api('/health', {
      headers: { Authorization: 'Bearer secret-token' },
    });
    expect(authed.status).toBe(200);
  });

  it('POST /tokens/ingest persists remote events and GET /tokens aggregates them', async () => {
    await listen('secret-token');
    const authHeaders = {
      Authorization: 'Bearer secret-token',
      'Content-Type': 'application/json',
    };
    const now = new Date().toISOString();

    const bad = await api('/tokens/ingest', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ events: [] }),
    });
    expect(bad.status).toBe(400);

    const push = await api('/tokens/ingest', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        host: 'yufo-ministation-01-2080ti',
        events: [
          {
            sourceId: 'claude:m1',
            provider: 'claude',
            timestamp: now,
            model: 'claude-opus-5-6',
            project: 'quota-watch',
            inputTokens: 1000,
            outputTokens: 300,
            cacheReadTokens: 4000,
          },
          {
            sourceId: 'agy:c1:s1',
            provider: 'antigravity',
            timestamp: now,
            model: 'gemini-4-neon-xhigh',
            project: 'quota-watch',
            inputTokens: 500,
            outputTokens: 200,
            cacheReadTokens: 2000,
          },
        ],
      }),
    });
    expect(push.status).toBe(200);
    expect(await push.json()).toMatchObject({
      ok: true,
      host: '2080TI',
      accepted: 2,
      inserted: 2,
      updated: 0,
    });

    const summaryRes = await api('/tokens?range=7d&host=2080TI', {
      headers: { Authorization: 'Bearer secret-token' },
    });
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as {
      totals: { totalTokens: number; calls: number };
      byProvider: Array<{ provider: string; totalTokens: number }>;
      hosts: string[];
    };
    expect(summary.totals).toMatchObject({ totalTokens: 8000, calls: 2 });
    expect(summary.hosts).toEqual(['2080TI']);
    expect(summary.byProvider.map((p) => p.provider)).toEqual(['claude', 'antigravity']);
  });
});
