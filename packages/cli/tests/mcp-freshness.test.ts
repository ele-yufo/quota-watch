import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { QuotaDB } from '@quota-watch/core';
import type { PollStatus, ProviderConfig, UsageSnapshot } from '@quota-watch/core';
import { createMcpServer } from '../src/mcp-server.js';

/**
 * What lets `recommend_channel` keep vouching for a channel it cannot read
 * right now. All three were found by the independent review of 2026-12-08 and
 * are pinned here against the real database layer:
 *   - a throttled channel's reading was dated by its newest snapshot row —
 *     change-only, so when the VALUE last moved. A channel idle at the same
 *     figure all day left the ranking the moment it was first throttled;
 *   - a throttled channel was exempt from "has the daemon polled lately", so a
 *     dead daemon kept recommending its last reading for two hours;
 *   - a dead login was never excluded, though the tool's contract says so.
 */

interface Ranked {
  providerId: string;
  score: number | null;
  reasons: string[];
}

let dir: string;
let db: QuotaDB;
let client: Client;
let server: ReturnType<typeof createMcpServer>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'quota-watch-mcp-freshness-'));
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

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type PollScript = { status?: PollStatus; at?: number; lastOkAt?: number };

function setColumn(column: 'last_poll_at' | 'last_ok_at', id: string, agoMs: number): void {
  const raw = db as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } };
  raw.db.prepare(`UPDATE provider_poll_state SET ${column} = ? WHERE provider_id = ?`).run(
    new Date(Date.now() - agoMs).toISOString(),
    id,
  );
}

function addChannel(id: string, opts: { usedAt?: number; poll: PollScript }): void {
  const now = new Date().toISOString();
  const config: ProviderConfig = {
    id,
    provider: 'claude',
    displayName: id,
    credentials: {},
    enabled: true,
    createdAt: now,
    updatedAt: now,
  };
  db.upsertProvider(config);
  const snap: UsageSnapshot = {
    timestamp: new Date(Date.now() - (opts.usedAt ?? 0)).toISOString(),
    provider: 'claude',
    account: id,
    windowName: 'session (5h)',
    windowKind: 'session',
    used: 0,
    total: 100,
    unit: 'percent',
    resetAt: null,
  };
  db.insertSnapshot(snap, id);
  db.recordPoll(id, 'ok');
  if (opts.poll.lastOkAt !== undefined) setColumn('last_ok_at', id, opts.poll.lastOkAt);
  if (opts.poll.status) db.recordPoll(id, opts.poll.status, 'HTTP 429');
  if (opts.poll.at !== undefined) setColumn('last_poll_at', id, opts.poll.at);
}

async function rank(): Promise<Ranked | undefined> {
  const res = await client.callTool({ name: 'recommend_channel', arguments: {} });
  const text = (res.content as Array<{ type: string; text: string }>).find((c) => c.type === 'text')!.text;
  const { ranking } = JSON.parse(text) as { ranking: Ranked[] };
  return ranking[0];
}

describe('recommend_channel — how far a reading can be trusted', () => {
  it('a channel idle at the same figure all day is not "ten hours stale" when it is first throttled', () => {
    // the value has not moved for 10h (so the row is 10h old); the daemon
    // confirmed it 10 minutes ago, and was throttled on the poll after that
    addChannel('claude-idle', { usedAt: 10 * HOUR, poll: { lastOkAt: 10 * MINUTE, status: 'rate_limited' } });

    return rank().then((claude) => {
      expect(claude?.score).toBe(100);
      expect(claude?.reasons.join(' | ')).toMatch(/upstream rate limit — reading is 10m old/);
    });
  });

  it('…and still is excluded once the last good reading really is too old', async () => {
    addChannel('claude-gone', { usedAt: 3 * HOUR, poll: { lastOkAt: 3 * HOUR, status: 'rate_limited' } });
    const claude = await rank();
    expect(claude?.score).toBeNull();
    expect(claude?.reasons.join(' | ')).toMatch(/last reading 3\.0h old — excluded/);
  });

  it('a throttled channel is not vouched for by a daemon that has stopped polling it', async () => {
    // reading is recent, the wait is on — but nobody has polled for 95 minutes
    addChannel('claude-orphan', { usedAt: 5 * MINUTE, poll: { lastOkAt: 95 * MINUTE, status: 'rate_limited', at: 95 * MINUTE } });
    const claude = await rank();
    expect(claude?.score).toBeNull();
    expect(claude?.reasons.join(' | ')).toMatch(/daemon hasn't polled since/);
  });

  it('a dead login is excluded, and says what to do about it', async () => {
    addChannel('claude-dead', { usedAt: 0, poll: { status: 'auth_expired' } });
    db.recordPoll('claude-dead', 'auth_expired', 'Anthropic keeps rejecting this login — run `claude` to log in again');
    const claude = await rank();
    expect(claude?.score).toBeNull();
    expect(claude?.reasons.join(' | ')).toMatch(/login expired — sign in again \(.*run `claude` to log in again\)/);
  });

  it('channels with no successful poll on record yet date their reading by the rows, as before', async () => {
    addChannel('claude-legacy', { usedAt: 30 * MINUTE, poll: { status: 'rate_limited' } });
    // a database from before the reading time was recorded
    (db as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db
      .prepare('UPDATE provider_poll_state SET last_ok_at = NULL WHERE provider_id = ?')
      .run('claude-legacy');
    const claude = await rank();
    expect(claude?.score).toBe(100);
    expect(claude?.reasons.join(' | ')).toMatch(/reading is 30m old/);
  });
});
