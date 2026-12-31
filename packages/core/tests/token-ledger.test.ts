import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  QuotaDB,
  attributeClaudeLogProvider,
  canonicalHostName,
  ingestLocalTokenLogs,
  ingestLocalTokenLogsAsync,
  normalizeCodexSourceId,
  normalizeProjectName,
  parseAntigravityLine,
  parseClaudeLine,
  parseCodexLine,
  parseGrokUsageFile,
  resolveRangeWindow,
  sanitizeIngestPayload,
  slotGrid,
} from '../src/index.js';

describe('attributeClaudeLogProvider', () => {
  it('routes Claude Code wrapper models to their real providers and drops synthetic stubs', () => {
    expect(attributeClaudeLogProvider('claude-opus-5-6')).toBe('claude');
    expect(attributeClaudeLogProvider('glm-5.4')).toBe('glm-cn');
    expect(attributeClaudeLogProvider('glm-5.3-flash')).toBe('glm-cn');
    expect(attributeClaudeLogProvider('k3.2-flash')).toBe('kimi');
    expect(attributeClaudeLogProvider('kimi-for-coding')).toBe('kimi');
    expect(attributeClaudeLogProvider('deepseek-v4.1-flash')).toBe('opencode-go');
    expect(attributeClaudeLogProvider('deepseek/deepseek-v4.1-flash')).toBe('commandcode');
    expect(attributeClaudeLogProvider('muse-ember-1.1-free')).toBe('opencode-go');
    expect(attributeClaudeLogProvider('meta/muse-spark-1.3-contributor')).toBe('openrouter');
    expect(attributeClaudeLogProvider('qwen/qwen3.8-flash')).toBe('openrouter');
    expect(attributeClaudeLogProvider('qwen3.8-max')).toBe('qwen');
    expect(attributeClaudeLogProvider('<synthetic>')).toBeNull();
  });
});

describe('normalizeProjectName & canonicalHostName', () => {
  it('merges macOS and Linux home paths into identical project names and isolates scratch dirs', () => {
    expect(normalizeProjectName('/Users/yufo/Projects/quota-watch')).toBe('quota-watch');
    expect(normalizeProjectName('/home/yufo/Projects/quota-watch')).toBe('quota-watch');
    expect(normalizeProjectName('/Users/yufo/Projects/Video_Production/Scripts')).toBe('Video_Production/Scripts');
    expect(normalizeProjectName('/home/yufo/Media/Drama/Drama_Stations/001')).toBe('Media/Drama');
    expect(normalizeProjectName('/private/tmp/moa-grok-123/workspace')).toBe('(scratch)');
    expect(normalizeProjectName('/Users/yufo')).toBe('(home)');
  });

  it('maps fleet hostnames to short canonical host labels', () => {
    expect(canonicalHostName('yufo-ministation-01-2080ti')).toBe('2080TI');
    expect(canonicalHostName('yufo-ministation-02-R7-255')).toBe('R7H255');
    expect(canonicalHostName('yufo-zflow13')).toBe('ZFlow13');
    expect(canonicalHostName('yufo-major-station')).toBe('4090D');
    expect(canonicalHostName('Yufos-MacBook-Pro.local')).toBe('MacBook-Pro');
  });
});

describe('line & file parsers (universal non-overlapping token accounting)', () => {
  it('parses Claude Code / wrapper assistant line and attributes provider by model', () => {
    const line = JSON.stringify({
      timestamp: '2026-12-29T10:00:00.000Z',
      cwd: '/Users/yufo/Projects/quota-watch',
      message: {
        id: 'msg_01abc',
        model: 'deepseek/deepseek-v4.1-flash',
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 800,
          cache_creation_input_tokens: 200,
          output_tokens_details: { thinking_tokens: 12 },
        },
      },
    });
    const ev = parseClaudeLine(line, 'MacBook-Pro', 'fallback', null);
    expect(ev).toEqual({
      sourceId: 'MacBook-Pro:claude:msg_01abc',
      host: 'MacBook-Pro',
      provider: 'commandcode',
      timestamp: '2026-12-29T10:00:00.000Z',
      model: 'deepseek/deepseek-v4.1-flash',
      project: 'quota-watch',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 800,
      cacheWriteTokens: 200,
      reasoningTokens: 12,
      totalTokens: 1150,
    });
  });

  it('parses Codex session_meta + turn_context + token_count without double-counting cached input or duplicate events', () => {
    const ctx = {
      model: null as string | null,
      project: null as string | null,
      lastTotalSig: null as string | null,
    };
    parseCodexLine(
      JSON.stringify({ type: 'session_meta', payload: { cwd: '/home/yufo/Projects/ops' } }),
      '2080TI',
      'k0',
      ctx,
    );
    parseCodexLine(
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
      '2080TI',
      'k1',
      ctx,
    );
    const tokenLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-29T12:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1000,
            cached_input_tokens: 750,
            output_tokens: 200,
            reasoning_output_tokens: 60,
          },
          total_token_usage: {
            input_tokens: 1000,
            cached_input_tokens: 750,
            output_tokens: 200,
            total_tokens: 1200,
          },
        },
      },
    });
    const ev = parseCodexLine(tokenLine, '2080TI', 'codex:r.jsonl:100', ctx);
    expect(ev).toEqual({
      sourceId: '2080TI:codex:r.jsonl:100',
      host: '2080TI',
      provider: 'codex',
      timestamp: '2026-12-29T12:00:00.000Z',
      model: 'gpt-6.3-astra',
      project: 'ops',
      inputTokens: 250,
      outputTokens: 200,
      cacheReadTokens: 750,
      cacheWriteTokens: 0,
      reasoningTokens: 60,
      totalTokens: 1200,
    });
    // Back-to-back duplicate token_count carrying identical cumulative total_token_usage -> skipped
    expect(parseCodexLine(tokenLine, '2080TI', 'codex:r.jsonl:400', ctx)).toBeNull();
  });

  it('parses Antigravity PLANNER_RESPONSE even when input_tokens is omitted (cache/output only)', () => {
    const ctx = { project: 'quota-watch' as string | null };
    const ev = parseAntigravityLine(
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-29T14:25:00Z',
        model: 'gemini-4-neon-xhigh',
        cache_read_tokens: 12000,
        output_tokens: 300,
      }),
      'MacBook-Pro',
      'conv-2',
      'fb5',
      ctx,
    );
    expect(ev).toMatchObject({
      sourceId: 'MacBook-Pro:agy:conv-2:s5',
      inputTokens: 0,
      cacheReadTokens: 12000,
      outputTokens: 300,
      totalTokens: 12300,
    });
  });

  it('returns null on malformed/mid-write Grok usage.json so bookmarks do not advance', () => {
    expect(parseGrokUsageFile('{"sessionId": "cut', 'MacBook-Pro', '/a/b/usage.json')).toBeNull();
  });

  it('parses Antigravity transcript step 0 project + PLANNER_RESPONSE tokens', () => {
    const ctx = { project: null as string | null };
    parseAntigravityLine(
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: 'Conversation: Test\nDirectory: /Users/yufo/Projects/quota-watch\n',
      }),
      'MacBook-Pro',
      'conv-1',
      'fb0',
      ctx,
    );
    const ev = parseAntigravityLine(
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-29T14:23:23Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 2000,
        cache_read_tokens: 50000,
        output_tokens: 400,
      }),
      'MacBook-Pro',
      'conv-1',
      'fb3',
      ctx,
    );
    expect(ev).toEqual({
      sourceId: 'MacBook-Pro:agy:conv-1:s3',
      host: 'MacBook-Pro',
      provider: 'antigravity',
      timestamp: '2026-12-29T14:23:23.000Z',
      model: 'gemini-4-neon-xhigh',
      project: 'quota-watch',
      inputTokens: 2000,
      outputTokens: 400,
      cacheReadTokens: 50000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 52400,
    });
  });

  it('parses Grok usage.json turns without double-counting cachedReadTokens inside inputTokens', () => {
    const raw = JSON.stringify({
      sessionId: 'sess-99',
      updatedAt: '2026-12-29T15:00:00+00:00',
      turns: [
        {
          turnNumber: 1,
          endedAt: '2026-12-29T15:00:00+00:00',
          modelUsage: {
            'grok-4.7-build': {
              inputTokens: 200000,
              cachedReadTokens: 160000,
              cacheCreationTokens: 10000,
              outputTokens: 4000,
              reasoningTokens: 2500,
            },
          },
        },
      ],
    });
    const fp = '/home/yufo/.grok/sessions/%2Fhome%2Fyufo%2FProjects%2Fquota-watch/sess-99/usage.json';
    const evs = parseGrokUsageFile(raw, 'R7H255', fp);
    expect(evs).toEqual([
      {
        sourceId: 'R7H255:grok:sess-99:t1:grok-4.7-build',
        host: 'R7H255',
        provider: 'grok',
        timestamp: '2026-12-29T15:00:00.000Z',
        model: 'grok-4.7-build',
        project: 'quota-watch',
        inputTokens: 30000,
        outputTokens: 4000,
        cacheReadTokens: 160000,
        cacheWriteTokens: 10000,
        reasoningTokens: 2500,
        totalTokens: 204000,
      },
    ]);
  });
});

describe('ingestLocalTokenLogs + QuotaDB token queries', () => {
  let tmp: string;
  let db: QuotaDB;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'qw-tokens-test-'));
    db = new QuotaDB(join(tmp, 'data.db'));
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('incrementally scans all 4 local sources, updates rewritten Claude messages, and aggregates accurately', () => {
    const home = join(tmp, 'home');
    // 1. Claude + GLM + OpenCode Go in ~/.claude/projects
    const claudeDir = join(home, '.claude', 'projects', '-Users-yufo-Projects-quota-watch');
    mkdirSync(claudeDir, { recursive: true });
    const claudeLog = join(claudeDir, 's1.jsonl');
    writeFileSync(
      claudeLog,
      [
        // Streaming stub for msg_1 (output_tokens=1)
        JSON.stringify({
          timestamp: '2026-12-29T06:00:00Z',
          cwd: '/Users/yufo/Projects/quota-watch',
          message: { id: 'msg_1', model: 'claude-opus-5-6', usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 900 } },
        }),
        // Final rewritten msg_1 (output_tokens=500) -> must supersede stub
        JSON.stringify({
          timestamp: '2026-12-29T06:00:05Z',
          cwd: '/Users/yufo/Projects/quota-watch',
          message: { id: 'msg_1', model: 'claude-opus-5-6', usage: { input_tokens: 100, output_tokens: 500, cache_read_input_tokens: 900 } },
        }),
        JSON.stringify({
          timestamp: '2026-12-29T07:00:00Z',
          cwd: '/Users/yufo/Projects/quota-watch',
          message: { id: 'msg_2', model: 'glm-5.4', usage: { input_tokens: 300, output_tokens: 200 } },
        }),
        JSON.stringify({
          timestamp: '2026-12-29T08:00:00Z',
          cwd: '/Users/yufo/Projects/quota-watch',
          message: { id: 'msg_3', model: 'deepseek-v4.1-flash', usage: { input_tokens: 400, output_tokens: 100 } },
        }),
      ].join('\n') + '\n',
    );

    // 2. Codex session
    const codexDir = join(home, '.codex', 'sessions', '2026', '12', '29');
    mkdirSync(codexDir, { recursive: true });
    const codexLog = join(codexDir, 'rollout-2026-12-29.jsonl');
    writeFileSync(
      codexLog,
      [
        JSON.stringify({ type: 'turn_context', payload: { cwd: '/Users/yufo/Projects/ops', model: 'gpt-6.3-astra' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-29T09:00:00Z',
          payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 200 } } },
        }),
      ].join('\n') + '\n',
    );

    // 3. Antigravity transcript
    const agyDir = join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-a', '.system_generated', 'logs');
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(
      join(agyDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Directory: /Users/yufo/Projects/quota-watch' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-29T10:00:00Z', model: 'gemini-4-neon-xhigh', input_tokens: 1000, cache_read_tokens: 5000, output_tokens: 300 }),
      ].join('\n') + '\n',
    );

    // 4. Grok usage.json
    const grokDir = join(home, '.grok', 'sessions', '%2FUsers%2Fyufo%2FProjects%2Fquota-watch', 'g1');
    mkdirSync(grokDir, { recursive: true });
    writeFileSync(
      join(grokDir, 'usage.json'),
      JSON.stringify({
        sessionId: 'g1',
        updatedAt: '2026-12-29T11:00:00Z',
        turns: [{ turnNumber: 1, endedAt: '2026-12-29T11:00:00Z', modelUsage: { 'grok-4.7-build': { inputTokens: 800, cachedReadTokens: 500, outputTokens: 200 } } }],
      }),
    );

    const first = ingestLocalTokenLogs(db, { homeDir: home, host: 'MacBook-Pro' });
    expect(first.filesScanned).toBe(4);
    expect(first.inserted).toBe(6);
    expect(first.updated).toBe(1); // msg_1 updated from stub(1) -> final(500)

    // Re-running with unchanged files skips all 4 cleanly
    const second = ingestLocalTokenLogs(db, { homeDir: home, host: 'MacBook-Pro' });
    expect(second.filesScanned).toBe(0);
    expect(second.filesSkipped).toBe(4);

    // Append a new Codex turn (must remember model & project from persisted meta!)
    appendFileSync(
      codexLog,
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-29T12:00:00Z',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 100 } } },
      }) + '\n',
    );
    const future = new Date(Date.now() + 5000);
    utimesSync(codexLog, future, future);
    const third = ingestLocalTokenLogs(db, { homeDir: home, host: 'MacBook-Pro' });
    expect(third.filesScanned).toBe(1);
    expect(third.inserted).toBe(1);

    // Remote host push via sanitizeIngestPayload
    const remote = sanitizeIngestPayload({
      host: 'yufo-ministation-01-2080ti',
      events: [
        {
          sourceId: 'claude:remote_1',
          provider: 'kimi',
          timestamp: '2026-12-29T13:00:00Z',
          model: 'k3.2-flash',
          project: 'quota-watch',
          inputTokens: 2000,
          outputTokens: 500,
          cacheReadTokens: 1000,
        },
      ],
    });
    expect(remote.ok).toBe(true);
    if (remote.ok) {
      expect(remote.host).toBe('2080TI');
      db.upsertTokenEvents(remote.events);
    }

    const summary = db.queryTokenSummary({
      range: '7d',
      tzOffsetMin: 540,
      nowMs: Date.parse('2026-12-30T01:00:00Z'),
    });
    expect(summary.totals.calls).toBe(8);
    expect(summary.totals.totalTokens).toBe(
      1500 + 500 + 500 + 1200 + 600 + 6300 + 1000 + 3500,
    );
    expect(summary.hosts).toEqual(['2080TI', 'MacBook-Pro']);
    expect(summary.byProvider.map((p) => p.provider)).toContain('antigravity');
    expect(summary.byProvider.map((p) => p.provider)).toContain('kimi');
    expect(summary.byProvider.map((p) => p.provider)).toContain('glm-cn');
    expect(summary.byProvider.map((p) => p.provider)).toContain('opencode-go');
    expect(summary.byProvider.map((p) => p.provider)).toContain('grok');
    // Second Codex turn kept model 'gpt-6.3-astra' and project 'ops' from bookmark meta
    const codexModel = summary.byModel.find((m) => m.provider === 'codex');
    expect(codexModel).toMatchObject({ model: 'gpt-6.3-astra', calls: 2, totalTokens: 1800 });

    // Host filter isolates 2080TI cleanly while keeping full hosts list for UI filter pills
    const hostOnly = db.queryTokenSummary({
      range: '7d',
      host: '2080TI',
      tzOffsetMin: 540,
      nowMs: Date.parse('2026-12-30T01:00:00Z'),
    });
    expect(hostOnly.totals.totalTokens).toBe(3500);
    expect(hostOnly.hosts).toEqual(['2080TI', 'MacBook-Pro']);
  });

  it('anchors "today" to local midnight, uses exact rolling 7d/30d windows, and enforces upper bound', () => {
    // 2026-12-29T16:00:00Z is 2026-12-30 01:00:00+09:00 (JST)
    const nowMs = Date.parse('2026-12-29T16:00:00Z');
    const winToday = resolveRangeWindow('today', 540, nowMs);
    expect(winToday.since).toBe('2026-12-29T15:00:00.000Z'); // 2026-12-30 00:00 JST
    const win7d = resolveRangeWindow('7d', 540, nowMs);
    expect(win7d.since).toBe('2026-12-22T16:00:00.000Z'); // exact rolling 168h, not 6.04d
    const win30d = resolveRangeWindow('30d', 540, nowMs);
    expect(win30d.since).toBe('2026-11-29T16:00:00.000Z'); // exact rolling 720h

    // Backfill metadata even when incoming totalTokens is smaller, and exclude events past until
    db.upsertTokenEvents([
      {
        sourceId: 'MacBook-Pro:claude:meta-1',
        host: 'MacBook-Pro',
        provider: 'claude',
        timestamp: '2026-12-29T15:30:00.000Z',
        model: null,
        project: null,
        inputTokens: 500,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 600,
      },
      {
        sourceId: 'MacBook-Pro:claude:future-1',
        host: 'MacBook-Pro',
        provider: 'claude',
        timestamp: '2026-12-29T18:00:00.000Z',
        model: 'claude-opus-5-6',
        project: 'quota-watch',
        inputTokens: 9999,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 10000,
      },
    ]);
    db.upsertTokenEvents([
      {
        sourceId: 'MacBook-Pro:claude:meta-1',
        host: 'MacBook-Pro',
        provider: 'claude',
        timestamp: '2026-12-29T15:30:00.000Z',
        model: 'claude-opus-5-6',
        project: 'quota-watch',
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 110,
      },
    ]);
    const s = db.queryTokenSummary({ range: 'today', tzOffsetMin: 540, nowMs });
    expect(s.totals.totalTokens).toBe(600); // future-1 excluded, larger count preserved
    expect(s.byModel[0]?.model).toBe('claude-opus-5-6'); // metadata backfilled
    expect(s.byProject[0]?.project).toBe('quota-watch');
  });

  it('splits a range into equal slots from local midnight, gaps included, that add up to the totals', () => {
    const nowMs = Date.parse('2026-12-30T01:20:00Z'); // 10:20 JST
    const event = (sourceId: string, provider: string, timestamp: string, inputTokens: number) => ({
      sourceId,
      host: 'MacBook-Pro',
      provider,
      timestamp,
      model: provider === 'claude' ? 'claude-opus-5-6' : 'gpt-6.3-astra',
      project: 'quota-watch',
      inputTokens,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: inputTokens + 10,
    });
    db.upsertTokenEvents([
      event('s:1', 'claude', '2026-12-23T02:00:00.000Z', 90), // 23rd 11:00 JST, in the first slot
      event('s:2', 'claude', '2026-12-28T14:59:59.000Z', 190), // 28th 23:59:59
      event('s:3', 'codex', '2026-12-28T15:00:00.000Z', 290), // 29th 00:00
      event('s:4', 'codex', '2026-12-30T01:10:00.000Z', 390),
    ]);
    const week = db.queryTokenSummary({ range: '7d', tzOffsetMin: 540, nowMs, slots: true });
    const { stepMin, list } = week.slots!;
    expect(stepMin).toBe(360);
    expect(list[0]!.at).toBe('2026-12-22T21:00:00.000Z'); // 23rd 06:00 JST
    expect(list).toHaveLength(29);
    expect(list.at(-1)!.at).toBe('2026-12-29T21:00:00.000Z'); // 30th 06:00 JST
    expect(list[0]!.tokens).toEqual({ claude: 100 });
    expect(list.find((s) => s.at === '2026-12-28T09:00:00.000Z')!.tokens).toEqual({ claude: 200 });
    expect(list.find((s) => s.at === '2026-12-28T15:00:00.000Z')!.tokens).toEqual({ codex: 300 });
    expect(list[4]).toMatchObject({ tokens: {}, equivalent: {}, calls: {} });
    const sum = (key: 'tokens' | 'equivalent' | 'calls') =>
      list.reduce((n, s) => n + Object.values(s[key]).reduce((a, b) => a + b, 0), 0);
    expect(sum('tokens')).toBe(week.totals.totalTokens);
    expect(sum('calls')).toBe(week.totals.calls);
    expect(Math.abs(sum('equivalent') - week.totals.equivalentTokens)).toBeLessThan(4);
    // The finer grouping leaves everything else as it was.
    const { slots, ...rest } = week;
    expect(slots).toBeDefined();
    expect(rest).toEqual(db.queryTokenSummary({ range: '7d', tzOffsetMin: 540, nowMs }));

    const today = db.queryTokenSummary({ range: 'today', tzOffsetMin: 540, nowMs, slots: true });
    expect(today.slots!.stepMin).toBe(30);
    expect(today.slots!.list[0]!.at).toBe('2026-12-29T15:00:00.000Z');
    expect(today.slots!.list.at(-1)!.tokens).toEqual({ codex: 400 });
    const all = db.queryTokenSummary({ range: 'all', tzOffsetMin: 540, nowMs, slots: true });
    expect(all.slots!.list[0]!.tokens).toEqual({ claude: 100 });
    const none = db.queryTokenSummary({ range: 'all', host: 'nowhere', nowMs, slots: true });
    expect(none.slots!.list).toHaveLength(1);

    // A host whose clock runs ahead: what counts in the totals is in the slots too.
    db.upsertTokenEvents([{ ...event('s:9', 'kimi', '2026-12-30T04:30:00.000Z', 7), host: 'ahead' }]);
    const add = (s: ReturnType<typeof db.queryTokenSummary>) =>
      s.slots!.list.reduce((n, x) => n + Object.values(x.tokens).reduce((a, b) => a + b, 0), 0);
    vi.useFakeTimers({ now: nowMs });
    try {
      for (const host of ['ahead', undefined]) {
        const open = db.queryTokenSummary({ range: 'all', tzOffsetMin: 540, host, slots: true });
        expect(open.totals.totalTokens).toBeGreaterThan(0);
        expect(add(open)).toBe(open.totals.totalTokens);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('covers any span with 32 slots or fewer, from local midnight', () => {
    const day = 86_400_000;
    const now = Date.parse('2026-12-30T03:07:00.000Z');
    const steps = [day / 12, day, 7 * day, 30 * day, 60 * day, 400 * day].map((span) => {
      const g = slotGrid(now - span, now, 540);
      expect(g.count).toBeLessThanOrEqual(32);
      expect(g.start).toBeLessThanOrEqual(now - span);
      expect(g.start + g.count * g.ms).toBeGreaterThan(now);
      expect((g.start + 540 * 60_000) % Math.min(g.ms, day)).toBe(0);
      return g.ms / 60_000;
    });
    expect(steps).toEqual([15, 60, 360, 1440, 2880, 20160]);
    // 32 steps long, but starting between two of them.
    expect(slotGrid(now - 8 * 3_600_000, now, 540)).toMatchObject({ ms: 30 * 60_000, count: 17 });
  });

  it('scans Codex archived_sessions & Antigravity Desktop brain without double-counting moved rollouts', async () => {
    const home = join(tmp, 'home-arch');
    const sessDir = join(home, '.codex', 'sessions', '2026', '12', '29');
    const archDir = join(home, '.codex', 'archived_sessions');
    mkdirSync(sessDir, { recursive: true });
    mkdirSync(archDir, { recursive: true });

    const rolloutContent =
      [
        JSON.stringify({ type: 'turn_context', payload: { cwd: '/home/yufo/Projects/ops', model: 'gpt-6.3-astra' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-29T10:00:00Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 },
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, total_tokens: 1100 },
            },
          },
        }),
      ].join('\n') + '\n';

    const name = 'rollout-2026-12-29T10-00-00-01a2-test.jsonl';
    const livePath = join(sessDir, name);
    writeFileSync(livePath, rolloutContent);

    // Also place an already-archived rollout + an Antigravity Desktop transcript
    writeFileSync(
      join(archDir, 'rollout-2026-12-28T09-00-00-01a2-arch.jsonl'),
      rolloutContent.replace('2026-12-29T10:00:00Z', '2026-12-28T09:00:00Z'),
    );
    const deskAgyDir = join(home, '.gemini', 'antigravity', 'brain', 'desk-1', '.system_generated', 'logs');
    mkdirSync(deskAgyDir, { recursive: true });
    writeFileSync(
      join(deskAgyDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-29T11:00:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 500,
        cache_read_tokens: 2000,
        output_tokens: 100,
      }) + '\n',
    );

    ingestLocalTokenLogs(db, { homeDir: home, host: 'ZFlow13' });
    const before = db.queryTokenSummary({ range: 'all' });
    expect(before.byProvider.find((p) => p.provider === 'codex')?.totalTokens).toBe(2200);
    expect(before.byProvider.find((p) => p.provider === 'antigravity')?.totalTokens).toBe(2600);

    // Simulate Codex archiving the live session from sessions/ -> archived_sessions/:
    // canonical basename source_id must prevent double-counting!
    const { renameSync } = await import('node:fs');
    renameSync(livePath, join(archDir, name));
    ingestLocalTokenLogs(db, { homeDir: home, host: 'ZFlow13' });
    const after = db.queryTokenSummary({ range: 'all' });
    expect(after.byProvider.find((p) => p.provider === 'codex')?.totalTokens).toBe(2200);
    expect(after.byProvider.find((p) => p.provider === 'codex')?.calls).toBe(2);
  });

  it('streams .jsonl.zst rollouts (sync + async) with exact offset parity to .jsonl', async () => {
    const zstdProbe = spawnSync('zstd', ['--version'], { stdio: 'ignore' });
    if (zstdProbe.error || zstdProbe.status !== 0) return;

    const home = join(tmp, 'home-zst');
    const sessDir = join(home, '.codex', 'sessions', '2026', '12', '29');
    const archDir = join(home, '.codex', 'archived_sessions');
    mkdirSync(sessDir, { recursive: true });
    mkdirSync(archDir, { recursive: true });

    const rolloutContent =
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { cwd: '/home/yufo/Projects/quota-watch', model: 'gpt-5.4' },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-29T10:00:00Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 1500, cached_input_tokens: 1000, output_tokens: 200 },
              total_token_usage: { input_tokens: 1500, cached_input_tokens: 1000, output_tokens: 200, total_tokens: 1700 },
            },
          },
        }),
      ].join('\n'); // intentionally omit trailing newline on the .zst source to test EOF flush

    const baseName = 'rollout-2026-12-29T10-00-00-01a2-zst.jsonl';
    const rawPath = join(sessDir, baseName);
    writeFileSync(rawPath, rolloutContent + '\n');

    // Compress an identical copy (without trailing \n) into archived_sessions/*.jsonl.zst
    const zstSrcPath = join(tmp, 'no-trailing-nl.jsonl');
    writeFileSync(zstSrcPath, rolloutContent);
    const zstPath = join(archDir, `${baseName}.zst`);
    const comp = spawnSync('zstd', ['-q', '-f', '-o', zstPath, zstSrcPath], { stdio: 'ignore' });
    expect(comp.status).toBe(0);

    // 1. Ingest uncompressed + .jsonl.zst together via sync -> exact offset parity prevents double-counting
    ingestLocalTokenLogs(db, { homeDir: home, host: 'MacBook-Pro' });
    const afterPlain = db.queryTokenSummary({ range: 'all' });
    expect(afterPlain.byProvider.find((p) => p.provider === 'codex')?.totalTokens).toBe(1700);
    expect(afterPlain.byProvider.find((p) => p.provider === 'codex')?.calls).toBe(1);

    // 2. Remove the uncompressed file and test fresh async streaming ingestion from .jsonl.zst only
    rmSync(rawPath);
    const db2 = new QuotaDB(join(tmp, 'zst-only.db'));
    try {
      const res = await ingestLocalTokenLogsAsync(db2, { homeDir: home, host: 'MacBook-Pro' });
      expect(res.inserted).toBe(1);
      const sum = db2.queryTokenSummary({ range: 'all' });
      expect(sum.byProvider.find((p) => p.provider === 'codex')?.totalTokens).toBe(1700);
      expect(sum.byProvider.find((p) => p.provider === 'codex')?.calls).toBe(1);
    } finally {
      db2.close();
    }
  });

  it('migrates v11 legacy path-prefixed Codex source_ids in-place without losing remote history', () => {
    const v11Path = join(tmp, 'v11-mig.db');
    // Let QuotaDB create schema, then rewind to v11 and insert legacy rows
    const initDb = new QuotaDB(v11Path);
    initDb.close();

    const raw = new Database(v11Path);
    raw.exec(`DELETE FROM token_events; PRAGMA user_version = 11;`);
    const ins = raw.prepare(
      `INSERT INTO token_events (
        source_id, host, provider, timestamp, model, project,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // Remote host Unix path
    ins.run(
      'ZFlow13:codex:2026/12/29/rollout-2026-12-29T10-00-00-abc.jsonl:4096',
      'ZFlow13', 'codex', '2026-12-29T10:00:00.000Z', 'gpt-5.4', 'quota-watch',
      200, 100, 800, 0, 0, 1100,
    );
    // Windows backslash path
    ins.run(
      'WinBox:codex:2026\\12\\29\\rollout-2026-12-29T11-00-00-def.jsonl:512',
      'WinBox', 'codex', '2026-12-29T11:00:00.000Z', 'gpt-5.4', 'quota-watch',
      300, 50, 0, 0, 0, 350,
    );
    // Collision: both legacy and canonical exist for same turn
    ins.run(
      'MacBook-Pro:codex:2026/12/29/rollout-2026-12-29T12-00-00-dup.jsonl:100',
      'MacBook-Pro', 'codex', '2026-12-29T12:00:00.000Z', 'gpt-5.4', 'quota-watch',
      500, 100, 400, 0, 0, 1000,
    );
    ins.run(
      'MacBook-Pro:codex:rollout-2026-12-29T12-00-00-dup.jsonl:100',
      'MacBook-Pro', 'codex', '2026-12-29T12:00:00.000Z', 'gpt-5.4', 'quota-watch',
      500, 100, 400, 0, 0, 1000,
    );
    // Non-codex row untouched
    ins.run(
      'ZFlow13:claude:msg_keep',
      'ZFlow13', 'claude', '2026-12-29T12:00:00.000Z', 'claude-opus-5-6', 'quota-watch',
      100, 50, 0, 0, 0, 150,
    );
    raw.close();

    const upgraded = new QuotaDB(v11Path);
    try {
      const check = new Database(v11Path, { readonly: true });
      expect(check.pragma('user_version', { simple: true })).toBe(12);
      const ids = (
        check.prepare(`SELECT source_id FROM token_events ORDER BY source_id`).all() as Array<{ source_id: string }>
      ).map((r) => r.source_id);
      check.close();

      expect(ids).toEqual([
        'MacBook-Pro:codex:rollout-2026-12-29T12-00-00-dup.jsonl:100',
        'WinBox:codex:rollout-2026-12-29T11-00-00-def.jsonl:512',
        'ZFlow13:claude:msg_keep',
        'ZFlow13:codex:rollout-2026-12-29T10-00-00-abc.jsonl:4096',
      ]);
    } finally {
      upgraded.close();
    }
  });

  it('normalizes legacy Codex sourceIds in normalizeCodexSourceId and sanitizeIngestPayload', () => {
    expect(normalizeCodexSourceId('ZFlow13:codex:2026/12/29/rollout-a.jsonl:4096')).toBe(
      'ZFlow13:codex:rollout-a.jsonl:4096',
    );
    expect(normalizeCodexSourceId('Win:codex:2026\\12\\29\\rollout-b.jsonl.zst:128')).toBe(
      'Win:codex:rollout-b.jsonl:128',
    );
    const sanitized = sanitizeIngestPayload({
      host: 'ZFlow13',
      events: [
        {
          sourceId: 'codex:2026/12/29/rollout-c.jsonl:999',
          provider: 'codex',
          timestamp: '2026-12-29T10:00:00Z',
          inputTokens: 10,
          outputTokens: 5,
        },
      ],
    });
    expect(sanitized.ok).toBe(true);
    if (sanitized.ok) {
      expect(sanitized.events[0]?.sourceId).toBe('ZFlow13:codex:rollout-c.jsonl:999');
    }
  });

  it('captures Claude multi-iteration usage, streaming output upgrades, Antigravity gc-archive/CHECKPOINT/summaries.db, and ZCode sqlite', () => {
    // 1. Claude usage.iterations[] summation
    const iterEv = parseClaudeLine(
      JSON.stringify({
        timestamp: '2026-12-29T10:00:00Z',
        cwd: '/Users/yufo/Projects/quota-watch',
        message: {
          id: 'msg_iter_1',
          model: 'claude-opus-5',
          usage: {
            input_tokens: 2,
            output_tokens: 296,
            cache_read_input_tokens: 52654,
            cache_creation_input_tokens: 0,
            iterations: [
              { input_tokens: 2, output_tokens: 0, cache_read_input_tokens: 52817, cache_creation_input_tokens: 0 },
              { input_tokens: 2, output_tokens: 296, cache_read_input_tokens: 52654, cache_creation_input_tokens: 0 },
            ],
          },
        },
      }),
      'MacBook-Pro',
      'fallback:0',
    );
    expect(iterEv).toMatchObject({
      inputTokens: 4,
      outputTokens: 296,
      cacheReadTokens: 105471,
      totalTokens: 105771,
    });

    // 2. upsertTokenEvents updates streaming stub when outputTokens grows even if totalTokens dips slightly
    db.upsertTokenEvents([
      {
        sourceId: 'MacBook-Pro:claude:msg_cc_1',
        host: 'MacBook-Pro',
        provider: 'commandcode',
        timestamp: '2026-12-29T10:00:00.000Z',
        model: 'deepseek/deepseek-v4.1-flash',
        project: 'quota-watch',
        inputTokens: 89660,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 89660,
      },
    ]);
    const upd = db.upsertTokenEvents([
      {
        sourceId: 'MacBook-Pro:claude:msg_cc_1',
        host: 'MacBook-Pro',
        provider: 'commandcode',
        timestamp: '2026-12-29T10:00:01.000Z',
        model: 'deepseek/deepseek-v4.1-flash',
        project: 'quota-watch',
        inputTokens: 500,
        outputTokens: 800,
        cacheReadTokens: 88300,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 89600,
      },
    ]);
    expect(upd.updated).toBe(1);

    // Degraded tiny-total event with higher outputTokens must NOT overwrite an existing large turn
    const badUpd = db.upsertTokenEvents([
      {
        sourceId: 'MacBook-Pro:claude:msg_cc_1',
        host: 'MacBook-Pro',
        provider: 'commandcode',
        timestamp: '2026-12-29T10:00:02.000Z',
        model: 'deepseek/deepseek-v4.1-flash',
        project: 'quota-watch',
        inputTokens: 0,
        outputTokens: 900,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 900,
      },
    ]);
    expect(badUpd.updated).toBe(0);

    // 3. Antigravity gc-archive + CHECKPOINT + conversation_summaries.db (including parent inheritance) + ZCode SQLite
    const home = join(tmp, 'home-audit');
    const agyBase = join(home, '.gemini', 'antigravity-cli');
    mkdirSync(agyBase, { recursive: true });
    const csDb = new Database(join(agyBase, 'conversation_summaries.db'));
    csDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        workspace_uris TEXT,
        parent_conversation_id TEXT
      );
      INSERT INTO conversation_summaries VALUES
        ('parent-conv', '["file:///Users/yufo/Media/Dreamcore-Studio"]', ''),
        ('child-conv', '', 'parent-conv');
    `);
    csDb.close();

    // Active child transcript with PLANNER_RESPONSE + CHECKPOINT (no Directory: text)
    const childLogs = join(agyBase, 'brain', 'child-conv', '.system_generated', 'logs');
    mkdirSync(childLogs, { recursive: true });
    writeFileSync(
      join(childLogs, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-29T10:00:00Z',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 1000,
          cache_read_tokens: 9000,
          output_tokens: 200,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'CHECKPOINT',
          created_at: '2026-12-29T10:05:00Z',
          input_tokens: 50000,
          cache_read_tokens: 0,
          output_tokens: 500,
        }),
      ].join('\n') + '\n',
    );

    // gc-archive transcript
    const gcLogs = join(agyBase, 'gc-archive', '20261229-010000', 'brain', 'parent-conv', '.system_generated', 'logs');
    mkdirSync(gcLogs, { recursive: true });
    writeFileSync(
      join(gcLogs, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-29T09:00:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 500,
        cache_read_tokens: 4500,
        output_tokens: 100,
      }) + '\n',
    );

    // ZCode db.sqlite (both OpenAI semantics row AND Anthropic semantics row where rawIn < rawCr)
    const zcodeDir = join(home, '.zcode', 'cli', 'db');
    mkdirSync(zcodeDir, { recursive: true });
    const zDb = new Database(join(zcodeDir, 'db.sqlite'));
    zDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
      CREATE TABLE model_usage (
        id TEXT PRIMARY KEY, session_id TEXT, provider_id TEXT, model_id TEXT,
        status TEXT, started_at INTEGER, completed_at INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
        cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
        computed_total_tokens INTEGER
      );
      INSERT INTO session VALUES ('s1', '/Users/yufo/Projects/quota-watch');
      INSERT INTO model_usage VALUES (
        'mu1', 's1', 'bigmodel-coding-plan', 'glm-5.4', 'completed',
        1798538400000, 1798538405000, 26330, 778, 0, 22912, 0, 27108
      );
      INSERT INTO model_usage VALUES (
        'mu2', 's1', 'anthropic', 'claude-opus-5-6', 'completed',
        1798538500000, 1798538505000, 3, 400, 0, 50000, 5000, 403
      );
    `);
    zDb.close();

    const dbAudit = new QuotaDB(join(tmp, 'audit.db'));
    try {
      const r1 = ingestLocalTokenLogs(dbAudit, { homeDir: home, host: 'MacBook-Pro' });
      expect(r1.inserted).toBe(5); // PLANNER + CHECKPOINT + gc-archive + 2 zcode rows
      const sum = dbAudit.queryTokenSummary({ range: 'all' });
      const agy = sum.byProvider.find((p) => p.provider === 'antigravity');
      expect(agy).toMatchObject({ totalTokens: 10200 + 50500 + 5100, calls: 3 });
      // CHECKPOINT inherited gemini-4-neon-xhigh model & child inherited parent workspace project
      const agyModel = sum.byModel.find((m) => m.provider === 'antigravity' && m.model === 'gemini-4-neon-xhigh');
      expect(agyModel?.calls).toBe(3);
      const agyProj = sum.byProject.find((p) => p.project === 'Media/Dreamcore-Studio');
      expect(agyProj?.calls).toBe(3);

      // ZCode OpenAI semantics: fresh input = 26330 - 22912 = 3418, total = 27108 (not double-counted!)
      const glm = sum.byProvider.find((p) => p.provider === 'glm-cn');
      expect(glm).toMatchObject({
        inputTokens: 3418,
        cacheReadTokens: 22912,
        outputTokens: 778,
        totalTokens: 27108,
        calls: 1,
      });

      // ZCode Anthropic semantics: rawIn=3 < rawCr=50000 must NOT clamp cache_read even when computed == rawIn + out
      const claudeZc = sum.byProvider.find((p) => p.provider === 'claude');
      expect(claudeZc).toMatchObject({
        inputTokens: 3,
        cacheReadTokens: 50000,
        cacheWriteTokens: 5000,
        outputTokens: 400,
        totalTokens: 55403,
        calls: 1,
      });

      // Re-scanning skips unchanged ZCode DB & Antigravity transcripts cleanly
      const r2 = ingestLocalTokenLogs(dbAudit, { homeDir: home, host: 'MacBook-Pro' });
      expect(r2.filesScanned).toBe(0);
      expect(r2.filesSkipped).toBe(3);

      // Case-insensitive host filter
      expect(dbAudit.queryTokenSummary({ range: 'all', host: 'macbook-pro' }).totals.calls).toBe(5);
    } finally {
      dbAudit.close();
    }

    // Re-ingesting the original 0-output stub must NEVER revert the completed Command Code turn
    const revertAttempt = db.upsertTokenEvents([
      {
        sourceId: 'MacBook-Pro:claude:msg_cc_1',
        host: 'MacBook-Pro',
        provider: 'commandcode',
        timestamp: '2026-12-29T10:00:00.000Z',
        model: 'deepseek/deepseek-v4.1-flash',
        project: 'quota-watch',
        inputTokens: 89660,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 89660,
      },
    ]);
    expect(revertAttempt.updated).toBe(0);

    // parseCodexLine: null last_token_usage must NOT poison ctx.lastTotalSig
    const codexCtx = { model: 'gpt-6.3-astra', project: 'quota-watch', lastTotalSig: null };
    expect(
      parseCodexLine(
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-29T10:00:00Z',
          payload: {
            type: 'token_count',
            info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, total_tokens: 1050 } },
          },
        }),
        'ZFlow13',
        'codex:r.jsonl:100',
        codexCtx,
      ),
    ).toBeNull();
    expect(codexCtx.lastTotalSig).toBeNull();
    const validAfterNull = parseCodexLine(
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-29T10:00:01Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, total_tokens: 1050 },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 },
          },
        },
      }),
      'ZFlow13',
      'codex:r.jsonl:200',
      codexCtx,
    );
    expect(validAfterNull?.totalTokens).toBe(1050);

    // sanitizeIngestPayload rejects float overflow (1e308) and hashes >240-char sourceIds without losing uniqueness
    const overflowRes = sanitizeIngestPayload({
      host: 'ZFlow13',
      events: [
        {
          sourceId: 'claude:overflow',
          provider: 'claude',
          timestamp: '2026-12-29T10:00:00Z',
          inputTokens: 1e308,
          outputTokens: 1e308,
        },
        {
          sourceId: `claude-f:${'a'.repeat(240)}/subagents/agent-1.jsonl:100`,
          provider: 'claude',
          timestamp: '2026-12-29T10:00:00Z',
          inputTokens: 10,
          outputTokens: 5,
        },
        {
          sourceId: `claude-f:${'a'.repeat(240)}/subagents/agent-1.jsonl:200`,
          provider: 'claude',
          timestamp: '2026-12-29T10:00:01Z',
          inputTokens: 10,
          outputTokens: 5,
        },
      ],
    });
    expect(overflowRes.ok).toBe(true);
    if (overflowRes.ok) {
      expect(overflowRes.events).toHaveLength(2);
      expect(overflowRes.events[0]!.sourceId).not.toBe(overflowRes.events[1]!.sourceId);
      expect(overflowRes.events[0]!.sourceId.length).toBeLessThanOrEqual(240);
    }
  });
});
