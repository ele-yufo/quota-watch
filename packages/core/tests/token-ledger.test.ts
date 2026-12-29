import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  QuotaDB,
  attributeClaudeLogProvider,
  canonicalHostName,
  ingestLocalTokenLogs,
  normalizeProjectName,
  parseAntigravityLine,
  parseClaudeLine,
  parseCodexLine,
  parseGrokUsageFile,
  resolveRangeWindow,
  sanitizeIngestPayload,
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

  it('anchors "today" and "7d" to caller local midnight and enforces upper bound', () => {
    // 2026-12-29T16:00:00Z is 2026-12-30 01:00:00+09:00 (JST)
    const nowMs = Date.parse('2026-12-29T16:00:00Z');
    const win = resolveRangeWindow('today', 540, nowMs);
    expect(win.since).toBe('2026-12-29T15:00:00.000Z'); // 2026-12-30 00:00 JST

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
});
