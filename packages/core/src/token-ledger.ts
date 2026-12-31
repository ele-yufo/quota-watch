/**
 * token-ledger.ts — incremental local & multi-host LLM token usage ledger.
 *
 * Scans local CLI/agent session logs into SQLite (`token_events` +
 * `token_ingest_state`) with universal non-overlapping token accounting:
 *
 *   totalTokens = inputTokens (fresh) + cacheReadTokens + cacheWriteTokens + outputTokens
 *   (reasoningTokens is recorded separately as an informational subset of outputTokens)
 *
 * Supported local sources:
 *   1. Claude Code & Claude Code wrappers (~/.claude/projects/**\/*.jsonl)
 *      Attributes each turn by `message.model`:
 *        claude-*              → claude
 *        glm-* / chatglm*      → glm-cn
 *        k3.* / k2.* / kimi-*  → kimi
 *        deepseek/*            → commandcode (wrapper overflow backend)
 *        deepseek-*            → opencode-go (wrapper primary backend)
 *        muse-* / minimax*     → opencode-go
 *        meta/* / qwen/* / * / → openrouter
 *   2. OpenAI Codex (~/.codex/sessions/**\/rollout-*.jsonl)
 *      Uses `token_count` `last_token_usage` per-turn deltas + `turn_context`/`session_meta`.
 *   3. Antigravity (~/.gemini/antigravity-cli/brain/*\/.system_generated/logs/transcript.jsonl)
 *      Reads `PLANNER_RESPONSE` steps (`input_tokens`, `cache_read_tokens`, `output_tokens`).
 *   4. Grok CLI (~/.grok/sessions/**\/usage.json)
 *      Reads per-turn per-model authoritative usage records.
 */
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import type { EventEmitter } from "node:events";
import { basename, dirname, join } from "node:path";
import { homedir, hostname } from "node:os";
import type { QuotaDB } from "./db.js";
import { PROVIDER_AUTH_META } from "./auth/provider-meta.js";

export type TokenRange = "today" | "7d" | "30d" | "all";

export interface TokenEvent {
  sourceId: string;
  host: string;
  provider: string;
  /** Normalized UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS.sssZ`). */
  timestamp: string;
  model: string | null;
  project: string | null;
  /** Fresh (non-cached) input tokens. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Informational subset of outputTokens (never added on top of totalTokens). */
  reasoningTokens: number;
  totalTokens: number;
}

export interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  /** Cost-normalized standard equivalent tokens ($1.00 / 1M eq. tok). */
  equivalentTokens: number;
  /** Estimated public API list-price equivalent (USD). */
  estimatedCostUsd: number;
  calls: number;
}

export interface TokenProviderBreakdown extends TokenTotals {
  provider: string;
  displayName: string;
}

export interface TokenModelBreakdown extends TokenTotals {
  provider: string;
  model: string;
}

export interface TokenDayBucket extends TokenTotals {
  /** Local date `YYYY-MM-DD`. */
  day: string;
  byProvider: Record<string, number>;
  byProviderEquivalent: Record<string, number>;
}

export interface TokenProjectBreakdown extends TokenTotals {
  project: string;
  providers: string[];
}

export interface TokenHostBreakdown extends TokenTotals {
  host: string;
  lastEventAt: string | null;
}

/** Usage of one stretch of time, per provider. */
export interface TokenSlot {
  /** Start of the stretch. The first and the last one can be incomplete. */
  at: string;
  tokens: Record<string, number>;
  equivalent: Record<string, number>;
  calls: Record<string, number>;
}

export interface TokenUsageSummary {
  range: TokenRange;
  since: string | null;
  until: string;
  tzOffsetMin: number;
  totals: TokenTotals;
  byProvider: TokenProviderBreakdown[];
  byModel: TokenModelBreakdown[];
  byDay: TokenDayBucket[];
  byProject: TokenProjectBreakdown[];
  byHost: TokenHostBreakdown[];
  hosts: string[];
  /** Only with `slots: true`: equal stretches over the whole range, gaps included. */
  slots?: { stepMin: number; list: TokenSlot[] };
}

export interface TokenQueryOptions {
  range?: TokenRange;
  provider?: string;
  host?: string;
  /** Local UTC offset in minutes (e.g. +540 for JST / +480 for CST). */
  tzOffsetMin?: number;
  nowMs?: number;
  /** Also return usage over time in finer steps than days. */
  slots?: boolean;
}

const SLOT_MINUTES = [15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080, 20160, 43200];
/** Equal slots from local midnight, or from a whole step of it: the finest of
 *  which 32 or fewer cover the time between the two. */
export function slotGrid(fromMs: number, untilMs: number, tzOffsetMin: number) {
  const tz = tzOffsetMin * 60_000;
  const grid = (minutes: number) => {
    const ms = minutes * 60_000;
    const unit = Math.min(ms, 86_400_000);
    const start = Math.floor((fromMs + tz) / unit) * unit - tz;
    return { ms, start, count: Math.floor((untilMs - start) / ms) + 1 };
  };
  return SLOT_MINUTES.map(grid).find((g) => g.count <= 32) ?? grid(86400);
}

export interface TokenIngestState {
  filePath: string;
  offset: number;
  mtimeMs: number;
  fileSize: number;
  meta: Record<string, string>;
}

export interface TokenIngestResult {
  host: string;
  filesScanned: number;
  filesSkipped: number;
  eventsParsed: number;
  inserted: number;
  updated: number;
}

const KNOWN_HOSTS: Record<string, string> = {
  "yufo-ministation-01-2080ti": "2080TI",
  "yufo-ministation-02-r7-255": "R7H255",
  "yufo-zflow13": "ZFlow13",
  "yufo-major-station": "4090D",
};

const PROVIDER_DISPLAY_NAME = new Map<string, string>([
  ...PROVIDER_AUTH_META.map((m): [string, string] => [m.slug, m.displayName]),
  ["qwen", "Qwen"],
  ["other", "Other"],
]);

export function providerDisplayName(slug: string): string {
  return PROVIDER_DISPLAY_NAME.get(slug) ?? slug;
}

/** Canonical short host identifier for multi-machine attribution. */
export function canonicalHostName(raw?: string): string {
  const fromEnv = raw === undefined ? process.env.QUOTA_WATCH_HOST?.trim() : undefined;
  const candidate = (fromEnv || raw || hostname() || "local").trim();
  const stripped = candidate.replace(/\.local$/i, "");
  const lower = stripped.toLowerCase();
  if (KNOWN_HOSTS[lower]) return KNOWN_HOSTS[lower]!;
  if (lower.includes("macbook-pro") || lower.includes("macbookpro")) return "MacBook-Pro";
  if (lower.includes("mac-mini") || lower.includes("macmini")) return "Mac-Mini";
  return stripped || "local";
}

/** Normalize a timestamp string to UTC ISO-8601 (`...Z`), or null if invalid. */
export function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let s = value.trim();
  // Treat timezone-less ISO datetimes as UTC (matching Python's push-tokens.py)
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)) {
    s = `${s.replace(" ", "T")}Z`;
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

/** Turn a local workspace cwd into a concise cross-machine project label. */
export function normalizeProjectName(cwd: unknown): string | null {
  if (typeof cwd !== "string") return null;
  let cleaned = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleaned) return null;

  // Ephemeral / scratch directories (moa worktrees, pytest tmpdirs, etc.)
  if (
    /^\/(?:private\/)?(?:tmp|var\/folders)\b/i.test(cleaned) ||
    cleaned.includes("/.gemini/antigravity/brain/") ||
    cleaned.includes("/.gemini/antigravity-cli/brain/")
  ) {
    return "(scratch)";
  }

  // Strip OS home prefix so MacBook-Pro (/Users/yufo/...) and Linux (/home/yufo/...)
  // merge identically under the same project name.
  const homeMatch = /^\/(?:Users|home)\/[^/]+(?:\/(.*))?$/.exec(cleaned);
  if (homeMatch) {
    cleaned = homeMatch[1] ?? "";
  } else if (cleaned.startsWith("/opt/Projects/")) {
    cleaned = cleaned.slice("/opt/Projects/".length);
  } else if (cleaned.startsWith("/opt/")) {
    cleaned = cleaned.slice("/opt/".length);
  }

  if (!cleaned) return "(home)";

  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length === 0) return "(home)";

  // Drop leading "Projects" container so Projects/quota-watch → quota-watch
  // and Projects/Video_Production/Scripts → Video_Production/Scripts.
  const trimmed =
    parts[0] === "Projects" && parts.length >= 2 ? parts.slice(1) : parts;

  if (trimmed.length === 1) return trimmed[0]!;
  // Keep up to 2 segments so nested workspaces stay grouped cleanly
  // (e.g. Media/Drama, GreatWall/Video_Production, Video_Production/Scripts).
  return `${trimmed[0]}/${trimmed[1]}`;
}

/** Map a model ID found in ~/.claude/projects JSONL to its real quota-watch provider. */
export function attributeClaudeLogProvider(model: string | null): string | null {
  if (!model || !model.trim()) return "claude";
  const m = model.trim().toLowerCase();
  if (m === "<synthetic>" || m.startsWith("<")) return null;
  if (m.startsWith("claude-") || m.startsWith("claude_")) return "claude";
  if (m.startsWith("glm-") || m.startsWith("chatglm")) return "glm-cn";
  if (
    m.startsWith("k3.") ||
    m.startsWith("k2.") ||
    m.startsWith("kimi-") ||
    m.startsWith("moonshot")
  ) {
    return "kimi";
  }
  if (m.startsWith("deepseek/")) return "commandcode";
  if (m.startsWith("deepseek-") || m === "deepseek") return "opencode-go";
  if (m.startsWith("muse-") || m.startsWith("minimax") || m.startsWith("mimo")) {
    return "opencode-go";
  }
  if (m.startsWith("grok-")) return "grok";
  if (m.startsWith("gemini-")) return "antigravity";
  if (m.includes("/")) return "openrouter";
  if (m.startsWith("qwen")) return "qwen";
  return "claude";
}

const MAX_SAFE_TOKEN_COUNT = 1_000_000_000_000_000; // 1e15, well below SQLite INT64 & IEEE-754 safe int

function posInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 && v <= MAX_SAFE_TOKEN_COUNT
    ? Math.round(v)
    : 0;
}

/** Resolve time window for a query range.
 *  - `today`: anchored to caller's local midnight (00:00) through now.
 *  - `7d` / `30d`: exact rolling 7×24h / 30×24h windows ending at now (matches
 *    weekly provider quotas and never truncates nearly a full day at 00:05 AM).
 *  - `all`: unbounded start through now. */
export function resolveRangeWindow(
  range: TokenRange = "7d",
  tzOffsetMin: number = -new Date().getTimezoneOffset(),
  nowMs: number = Date.now(),
): { since: string | null; until: string; tzOffsetMin: number } {
  const safeTz =
    Number.isFinite(tzOffsetMin) && Math.abs(tzOffsetMin) <= 14 * 60
      ? Math.round(tzOffsetMin)
      : 0;
  const until = new Date(nowMs).toISOString();
  if (range === "all") return { since: null, until, tzOffsetMin: safeTz };

  if (range === "today") {
    const offsetMs = safeTz * 60_000;
    const localNow = new Date(nowMs + offsetMs);
    const localMidnightUtcMs =
      Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()) -
      offsetMs;
    return { since: new Date(localMidnightUtcMs).toISOString(), until, tzOffsetMin: safeTz };
  }

  const windowDays = range === "7d" ? 7 : 30;
  const since = new Date(nowMs - windowDays * 86_400_000).toISOString();
  return { since, until, tzOffsetMin: safeTz };
}

// ── Line / file parsers (pure, unit-tested) ────────────────────────────

/** Claude Code (and wrapper) JSONL line → TokenEvent, or null if non-billable. */
export function parseClaudeLine(
  line: string,
  host: string,
  fallbackSourceId: string,
  projectFallback: string | null = null,
): TokenEvent | null {
  if (!line.includes('"usage"')) return null;
  let d: unknown;
  try {
    d = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof d !== "object" || d === null) return null;
  const rec = d as Record<string, unknown>;
  const message = rec.message as Record<string, unknown> | undefined;
  const usage = message?.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== "object") return null;

  const timestamp = normalizeIsoTimestamp(rec.timestamp);
  if (!timestamp) return null;

  const model = typeof message?.model === "string" && message.model.trim() ? message.model.trim() : null;
  const provider = attributeClaudeLogProvider(model);
  if (!provider) return null;

  let inputTokens = posInt(usage.input_tokens);
  let outputTokens = posInt(usage.output_tokens);
  let cacheReadTokens = posInt(usage.cache_read_input_tokens);
  let cacheWriteTokens = posInt(usage.cache_creation_input_tokens);

  // When Claude falls back or compacts server-side, usage.iterations[] holds
  // every iteration while top-level usage only reflects the final iteration.
  const iterations = usage.iterations;
  if (Array.isArray(iterations) && iterations.length > 1) {
    let itIn = 0;
    let itOut = 0;
    let itCr = 0;
    let itCw = 0;
    for (const it of iterations) {
      if (!it || typeof it !== "object") continue;
      const ir = it as Record<string, unknown>;
      itIn += posInt(ir.input_tokens);
      itOut += posInt(ir.output_tokens);
      itCr += posInt(ir.cache_read_input_tokens);
      itCw += posInt(ir.cache_creation_input_tokens);
    }
    inputTokens = Math.max(inputTokens, itIn);
    outputTokens = Math.max(outputTokens, itOut);
    cacheReadTokens = Math.max(cacheReadTokens, itCr);
    cacheWriteTokens = Math.max(cacheWriteTokens, itCw);
  }

  const outDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
  const reasoningTokens = posInt(outDetails?.thinking_tokens ?? outDetails?.reasoning_tokens);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (totalTokens === 0) return null;

  const msgId = typeof message?.id === "string" && message.id.trim() ? message.id.trim() : null;
  const sourceId = msgId ? `${host}:claude:${msgId}` : `${host}:${fallbackSourceId}`;
  const project = normalizeProjectName(rec.cwd) ?? projectFallback;

  return {
    sourceId,
    host,
    provider,
    timestamp,
    model,
    project,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
  };
}

export interface CodexStreamContext {
  model: string | null;
  project: string | null;
  /** Cumulative total_token_usage signature from the previous accepted event,
   *  used to drop back-to-back duplicate token_count emissions from codex-rs. */
  lastTotalSig: string | null;
}

/** Codex rollout JSONL line → updates context & returns TokenEvent on token_count. */
export function parseCodexLine(
  line: string,
  host: string,
  sourceKey: string,
  ctx: CodexStreamContext,
): TokenEvent | null {
  if (
    !line.includes('"token_count"') &&
    !line.includes('"session_meta"') &&
    !line.includes('"turn_context"')
  ) {
    return null;
  }
  let d: unknown;
  try {
    d = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof d !== "object" || d === null) return null;
  const rec = d as Record<string, unknown>;
  const payload = rec.payload as Record<string, unknown> | undefined;
  if (!payload || typeof payload !== "object") return null;

  if (rec.type === "session_meta" || rec.type === "turn_context") {
    if (typeof payload.model === "string" && payload.model.trim()) {
      ctx.model = payload.model.trim();
    }
    const proj = normalizeProjectName(payload.cwd);
    if (proj) ctx.project = proj;
    return null;
  }

  if (rec.type !== "event_msg" || payload.type !== "token_count") return null;
  const timestamp = normalizeIsoTimestamp(rec.timestamp);
  if (!timestamp) return null;

  const info = payload.info as Record<string, unknown> | undefined;
  // Deduplicate repeated token_count events carrying unchanged cumulative
  // total_token_usage (codex-rs emits these on rate-limit & turn notifications).
  // Compute & check signature first, but only commit ctx.lastTotalSig after
  // validating last_token_usage so empty/null events cannot poison dedup state.
  const cum = info?.total_token_usage as Record<string, unknown> | undefined;
  let nextSig: string | null = null;
  if (cum && typeof cum === "object") {
    const sig = `${posInt(cum.input_tokens)}:${posInt(cum.cached_input_tokens)}:${posInt(cum.output_tokens)}:${posInt(cum.total_tokens)}`;
    if (sig !== "0:0:0:0") {
      if (ctx.lastTotalSig === sig) return null;
      nextSig = sig;
    }
  }

  // Strictly use per-turn delta (`last_token_usage`); never fall back to
  // cumulative `total_token_usage` which would grow quadratically.
  const last = info?.last_token_usage as Record<string, unknown> | undefined;
  if (!last || typeof last !== "object") return null;

  const rawInput = posInt(last.input_tokens);
  const rawCached = posInt(last.cached_input_tokens);
  const cacheReadTokens = Math.min(rawCached, rawInput);
  const inputTokens = Math.max(0, rawInput - cacheReadTokens);
  const outputTokens = posInt(last.output_tokens);
  const reasoningTokens = posInt(last.reasoning_output_tokens);
  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  if (totalTokens === 0) return null;
  if (nextSig !== null) ctx.lastTotalSig = nextSig;

  return {
    sourceId: `${host}:${sourceKey}`,
    host,
    provider: "codex",
    timestamp,
    model: ctx.model,
    project: ctx.project,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens: 0,
    reasoningTokens,
    totalTokens,
  };
}

export interface AntigravityStreamContext {
  project: string | null;
  model?: string | null;
}

/** Extract workspace directory hint from Antigravity step 0 USER_INPUT / SYSTEM_MESSAGE. */
function extractAntigravityProject(content: unknown): string | null {
  if (typeof content !== "string") return null;
  const dirMatch = /(?:^|\n)Directory:\s*([^\n\r]+)/.exec(content);
  if (dirMatch?.[1]) return normalizeProjectName(dirMatch[1]);
  const wsMatch = /Active Workspaces:\s*\n-\s*([^\n\r]+)/.exec(content);
  if (wsMatch?.[1]) return normalizeProjectName(wsMatch[1]);
  const cwdMatch = /Command Working Directory:\s*([^\n\r]+)/.exec(content);
  if (cwdMatch?.[1]) return normalizeProjectName(cwdMatch[1]);
  return null;
}

/** Antigravity transcript.jsonl line → TokenEvent on PLANNER_RESPONSE or CHECKPOINT with token counts. */
export function parseAntigravityLine(
  line: string,
  host: string,
  conversationId: string,
  fallbackSourceKey: string,
  ctx: AntigravityStreamContext,
): TokenEvent | null {
  const isBillable = line.includes('"PLANNER_RESPONSE"') || line.includes('"CHECKPOINT"');
  const needsProject =
    !ctx.project &&
    (line.includes("Directory:") ||
      line.includes("Workspaces:") ||
      line.includes("Command Working Directory:"));
  if (!isBillable && !needsProject) {
    return null;
  }
  let d: unknown;
  try {
    d = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof d !== "object" || d === null) return null;
  const rec = d as Record<string, unknown>;

  if (!ctx.project && typeof rec.content === "string") {
    const found = extractAntigravityProject(rec.content);
    if (found) ctx.project = found;
  }

  if (rec.type !== "PLANNER_RESPONSE" && rec.type !== "CHECKPOINT") return null;
  const timestamp = normalizeIsoTimestamp(rec.created_at);
  if (!timestamp) return null;

  const rawModel = typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : null;
  if (rawModel) ctx.model = rawModel;

  // Antigravity's input_tokens is already fresh (uncached) input, separate
  // from cache_read_tokens (verified live: cache_read_tokens is often 10-20x input_tokens).
  const inputTokens = posInt(rec.input_tokens);
  const cacheReadTokens = posInt(rec.cache_read_tokens);
  const outputTokens = posInt(rec.output_tokens);
  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  if (totalTokens === 0) return null;

  const model = rawModel ?? ctx.model ?? null;
  const stepIdx = typeof rec.step_index === "number" && Number.isFinite(rec.step_index)
    ? rec.step_index
    : null;
  const sourceId =
    stepIdx !== null
      ? `${host}:agy:${conversationId}:s${stepIdx}`
      : `${host}:${fallbackSourceKey}`;

  return {
    sourceId,
    host,
    provider: "antigravity",
    timestamp,
    model,
    project: ctx.project,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens,
  };
}

/** Decode URL-encoded cwd folder name under ~/.grok/sessions/<encoded>/<sid>/usage.json. */
function decodeGrokProjectFromPath(filePath: string): string | null {
  const sessionDir = dirname(filePath);
  const cwdEncoded = basename(dirname(sessionDir));
  if (!cwdEncoded || cwdEncoded === "sessions") return null;
  try {
    return normalizeProjectName(decodeURIComponent(cwdEncoded));
  } catch {
    return null;
  }
}

/** Grok CLI usage.json → per-turn per-model TokenEvents, or null if JSON is malformed/truncated. */
export function parseGrokUsageFile(
  rawJson: string,
  host: string,
  filePath: string,
): TokenEvent[] | null {
  let d: unknown;
  try {
    d = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (typeof d !== "object" || d === null) return null;
  const rec = d as Record<string, unknown>;
  const sessionId =
    typeof rec.sessionId === "string" && rec.sessionId.trim()
      ? rec.sessionId.trim()
      : basename(dirname(filePath));
  const fallbackTs = normalizeIsoTimestamp(rec.updatedAt);
  const project = decodeGrokProjectFromPath(filePath);
  const events: TokenEvent[] = [];

  const pushUsage = (
    key: string,
    ts: string,
    model: string | null,
    u: Record<string, unknown>,
  ) => {
    // OpenAI/xAI semantics: inputTokens includes cachedReadTokens + cacheCreationTokens.
    const rawInput = posInt(u.inputTokens);
    const rawCached = posInt(u.cachedReadTokens);
    const rawCacheWrite = posInt(u.cacheCreationTokens);
    const cacheReadTokens = Math.min(rawCached, rawInput);
    const cacheWriteTokens = Math.min(rawCacheWrite, Math.max(0, rawInput - cacheReadTokens));
    const inputTokens = Math.max(0, rawInput - cacheReadTokens - cacheWriteTokens);
    const outputTokens = posInt(u.outputTokens);
    const reasoningTokens = posInt(u.reasoningTokens);
    const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
    if (totalTokens === 0) return;

    events.push({
      sourceId: `${host}:grok:${sessionId}:${key}`,
      host,
      provider: "grok",
      timestamp: ts,
      model,
      project,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
    });
  };

  const turns = Array.isArray(rec.turns) ? rec.turns : [];
  if (turns.length > 0) {
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      if (!turn || typeof turn !== "object") continue;
      const t = turn as Record<string, unknown>;
      const turnNum = typeof t.turnNumber === "number" ? t.turnNumber : i + 1;
      const ts = normalizeIsoTimestamp(t.endedAt) ?? normalizeIsoTimestamp(t.startedAt) ?? fallbackTs;
      if (!ts) continue;
      const mu = t.modelUsage as Record<string, unknown> | undefined;
      if (mu && typeof mu === "object" && Object.keys(mu).length > 0) {
        for (const [modelName, usageObj] of Object.entries(mu)) {
          if (!usageObj || typeof usageObj !== "object") continue;
          pushUsage(`t${turnNum}:${modelName}`, ts, modelName || null, usageObj as Record<string, unknown>);
        }
      } else {
        const primary = typeof t.primaryModelId === "string" ? t.primaryModelId : null;
        pushUsage(`t${turnNum}`, ts, primary, t);
      }
    }
    return events;
  }

  // Fallback for session-only usage.json without turns[]
  const session = rec.session as Record<string, unknown> | undefined;
  if (session && typeof session === "object" && fallbackTs) {
    const mu = session.modelUsage as Record<string, unknown> | undefined;
    if (mu && typeof mu === "object" && Object.keys(mu).length > 0) {
      for (const [modelName, usageObj] of Object.entries(mu)) {
        if (!usageObj || typeof usageObj !== "object") continue;
        pushUsage(`s:${modelName}`, fallbackTs, modelName || null, usageObj as Record<string, unknown>);
      }
    } else {
      const primary = typeof session.primaryModelId === "string" ? session.primaryModelId : null;
      pushUsage("s", fallbackTs, primary, session);
    }
  }
  return events;
}

// ── File discovery & bounded incremental reader ────────────────────────

const CHUNK_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const FLUSH_BATCH = 500;
const YIELD_EVERY_BYTES = 2 * 1024 * 1024;
const ZST_TIMEOUT_MS = 120_000;
const ZST_SYNC_MAX_BUFFER = 512 * 1024 * 1024;

const yieldTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

let cachedZstdBin: string | null | undefined;

function resolveZstdBin(): string | null {
  if (cachedZstdBin !== undefined) return cachedZstdBin;
  for (const p of ["/opt/homebrew/bin/zstd", "/usr/bin/zstd", "/usr/sbin/zstd", "/usr/local/bin/zstd"]) {
    try {
      accessSync(p, fsConstants.X_OK);
      cachedZstdBin = p;
      return p;
    } catch {
      /* try next candidate */
    }
  }
  const probe = spawnSync("zstd", ["--version"], { stdio: "ignore", timeout: 5_000 });
  cachedZstdBin = !probe.error && probe.status === 0 ? "zstd" : null;
  return cachedZstdBin;
}

/** Normalize legacy path-prefixed Codex source_ids
 *  (`<host>:codex:2026/12/29/rollout-...jsonl:<off>`) to canonical basename
 *  (`<host>:codex:rollout-...jsonl:<off>`), stripping any subdir and `.zst`. */
export function normalizeCodexSourceId(sourceId: string): string {
  const marker = ":codex:";
  const idx = sourceId.indexOf(marker);
  if (idx < 0) return sourceId;
  const prefix = sourceId.slice(0, idx + marker.length);
  const rest = sourceId.slice(idx + marker.length);
  const lastColon = rest.lastIndexOf(":");
  if (lastColon <= 0) return sourceId;
  const rawPath = rest.slice(0, lastColon);
  const offsetPart = rest.slice(lastColon + 1);
  if (!/^\d+$/.test(offsetPart)) return sourceId;
  const slashIdx = Math.max(rawPath.lastIndexOf("/"), rawPath.lastIndexOf("\\"));
  const base = (slashIdx >= 0 ? rawPath.slice(slashIdx + 1) : rawPath).replace(/\.zst$/, "");
  if (!base) return sourceId;
  return `${prefix}${base}:${offsetPart}`;
}

function scanBufferLines(
  buf: Buffer,
  onLine: (line: string, lineStartOffset: number) => void,
): void {
  let segStart = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      const len = i - segStart;
      if (len > 0 && len <= MAX_LINE_BYTES) {
        onLine(buf.subarray(segStart, i).toString("utf-8"), segStart);
      }
      segStart = i + 1;
    }
  }
  if (segStart < buf.length) {
    const len = buf.length - segStart;
    if (len > 0 && len <= MAX_LINE_BYTES) {
      onLine(buf.subarray(segStart).toString("utf-8"), segStart);
    }
  }
}

/** Decompress a .jsonl.zst file synchronously via `zstd -dc`, feeding
 *  complete lines with uncompressed byte offsets (matching the original .jsonl
 *  offsets so compressed & archived rollouts deduplicate cleanly). */
function readZstLinesSync(
  filePath: string,
  onLine: (line: string, lineStartOffset: number) => void,
): boolean {
  const bin = resolveZstdBin();
  if (!bin) return false;
  const res = spawnSync(bin, ["-dc", "--", filePath], {
    maxBuffer: ZST_SYNC_MAX_BUFFER,
    timeout: ZST_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.error || res.status !== 0 || !res.stdout) return false;
  scanBufferLines(res.stdout as Buffer, onLine);
  return true;
}

/** True streaming decompression of a .jsonl.zst file via `zstd -dc`:
 *  constant O(chunk) memory regardless of uncompressed size, cooperative yields,
 *  hard per-file timeout, and safe error propagation without uncaught events. */
async function readZstLinesAsync(
  filePath: string,
  onLine: (line: string, lineStartOffset: number) => void,
): Promise<boolean> {
  const bin = resolveZstdBin();
  if (!bin) return false;
  const child = spawn(bin, ["-dc", "--", filePath], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const stdout = child.stdout;
  if (!stdout) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    return false;
  }

  let spawnError = false;
  let timedOut = false;
  let exitCode: number | null = null;
  let exited = false;

  const exitPromise = new Promise<void>((resolve) => {
    const ee = child as unknown as EventEmitter;
    ee.once("error", () => {
      spawnError = true;
      exited = true;
      resolve();
    });
    ee.once("close", (code: number | null) => {
      exitCode = code;
      exited = true;
      resolve();
    });
  });

  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }, ZST_TIMEOUT_MS);
  timer.unref?.();

  let pos = 0;
  let bytesSinceYield = 0;
  let carryParts: Buffer[] = [];
  let carryBytes = 0;
  let lineTooLong = false;
  let lineAbsStart = 0;

  try {
    for await (const rawChunk of stdout as AsyncIterable<Buffer | Uint8Array | string>) {
      if (timedOut || spawnError) break;
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      const n = buf.length;
      if (n === 0) continue;

      let segStart = 0;
      for (let i = 0; i < n; i++) {
        if (buf[i] === 0x0a) {
          if (!lineTooLong) {
            const tailLen = i - segStart;
            if (carryBytes + tailLen <= MAX_LINE_BYTES && carryBytes + tailLen > 0) {
              const lineStr =
                carryParts.length === 0
                  ? buf.subarray(segStart, i).toString("utf-8")
                  : Buffer.concat([...carryParts, buf.subarray(segStart, i)]).toString("utf-8");
              onLine(lineStr, lineAbsStart);
            }
          }
          carryParts = [];
          carryBytes = 0;
          lineTooLong = false;
          segStart = i + 1;
          lineAbsStart = pos + segStart;
        }
      }

      if (segStart < n) {
        const remLen = n - segStart;
        if (!lineTooLong) {
          if (carryBytes + remLen > MAX_LINE_BYTES) {
            carryParts = [];
            carryBytes = 0;
            lineTooLong = true;
          } else {
            carryParts.push(Buffer.from(buf.subarray(segStart, n)));
            carryBytes += remLen;
          }
        }
      }

      pos += n;
      bytesSinceYield += n;
      if (bytesSinceYield >= YIELD_EVERY_BYTES) {
        bytesSinceYield = 0;
        await yieldTick();
      }
    }

    await exitPromise;
    if (spawnError || timedOut || exitCode !== 0) return false;

    if (!lineTooLong && carryBytes > 0 && carryBytes <= MAX_LINE_BYTES) {
      const lineStr =
        carryParts.length === 1
          ? carryParts[0]!.toString("utf-8")
          : Buffer.concat(carryParts).toString("utf-8");
      onLine(lineStr, lineAbsStart);
    }
    return true;
  } catch (err) {
    if (spawnError || timedOut) return false;
    throw err;
  } finally {
    clearTimeout(timer);
    if (!exited) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      stdout.destroy();
      await exitPromise;
    }
  }
}

function codexRolloutFiles(home: string): string[] {
  const roots = [
    join(home, ".codex", "sessions"),
    join(home, ".codex", "archived_sessions"),
  ];
  const isRollout = (_full: string, name: string) =>
    name.startsWith("rollout-") && (name.endsWith(".jsonl") || name.endsWith(".jsonl.zst"));
  return roots.flatMap((r) => walkFiles(r, isRollout, 6));
}

function codexCanonicalName(filePath: string): string {
  return basename(filePath).replace(/\.zst$/, "");
}

function antigravityBrainRoots(home: string): string[] {
  const bases = [
    join(home, ".gemini", "antigravity-cli"),
    join(home, ".gemini", "antigravity"),
  ];
  const roots: string[] = [];
  for (const base of bases) {
    const brain = join(base, "brain");
    if (existsSync(brain)) roots.push(brain);
    const gcArchive = join(base, "gc-archive");
    if (existsSync(gcArchive)) {
      let runs: string[] = [];
      try {
        runs = readdirSync(gcArchive);
      } catch {
        runs = [];
      }
      for (const run of runs) {
        const archivedBrain = join(gcArchive, run, "brain");
        if (existsSync(archivedBrain)) roots.push(archivedBrain);
      }
    }
  }
  return roots;
}

function normalizeWorkspaceUri(raw: string): string | null {
  let cleaned = raw.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith("file://")) {
    cleaned = cleaned.slice("file://".length);
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      /* keep raw */
    }
    // Windows file:///C:/... → C:/...
    if (/^\/[A-Za-z]:\//.test(cleaned)) cleaned = cleaned.slice(1);
  }
  return normalizeProjectName(cleaned);
}

/** Load conversation_id → project name map from Antigravity conversation_summaries.db
 *  (covers CLI + Desktop IDE + parent-inherited subagent conversations). */
function loadAntigravityProjects(home: string): Map<string, string> {
  const direct = new Map<string, string>();
  const parents = new Map<string, string>();
  const dbPaths = [
    join(home, ".gemini", "antigravity-cli", "conversation_summaries.db"),
    join(home, ".gemini", "antigravity", "conversation_summaries.db"),
  ];
  for (const dbPath of dbPaths) {
    if (!existsSync(dbPath)) continue;
    let ext: Database.Database | null = null;
    try {
      ext = new Database(dbPath, { readonly: true, fileMustExist: true });
      ext.pragma("busy_timeout = 500");
      const cols = new Set(
        (ext.pragma("table_info(conversation_summaries)") as Array<{ name: string }>).map((c) => c.name),
      );
      if (!cols.has("conversation_id") || !cols.has("workspace_uris")) continue;
      const hasParent = cols.has("parent_conversation_id");
      const hasSpawner = cols.has("spawner_conversation_id");
      const sql = `SELECT conversation_id, workspace_uris${hasParent ? ", parent_conversation_id" : ", NULL AS parent_conversation_id"}${hasSpawner ? ", spawner_conversation_id" : ", NULL AS spawner_conversation_id"} FROM conversation_summaries`;
      const rows = ext.prepare(sql).all() as Array<{
        conversation_id: string;
        workspace_uris: string | null;
        parent_conversation_id: string | null;
        spawner_conversation_id: string | null;
      }>;
      for (const r of rows) {
        if (!r.conversation_id) continue;
        const p = r.parent_conversation_id?.trim() || r.spawner_conversation_id?.trim() || "";
        if (p && !parents.has(r.conversation_id)) parents.set(r.conversation_id, p);
        if (r.workspace_uris && !direct.has(r.conversation_id)) {
          try {
            const arr = JSON.parse(r.workspace_uris);
            if (Array.isArray(arr)) {
              for (const item of arr) {
                if (typeof item === "string") {
                  const proj = normalizeWorkspaceUri(item);
                  if (proj) {
                    direct.set(r.conversation_id, proj);
                    break;
                  }
                }
              }
            }
          } catch {
            /* ignore malformed JSON */
          }
        }
      }
    } catch {
      /* best-effort external DB lookup */
    } finally {
      try {
        ext?.close();
      } catch {
        /* ignore */
      }
    }
  }

  const resolved = new Map<string, string>(direct);
  for (const cid of parents.keys()) {
    if (resolved.has(cid)) continue;
    let cur: string | undefined = cid;
    for (let depth = 0; depth < 6 && cur; depth++) {
      const hit = direct.get(cur);
      if (hit) {
        resolved.set(cid, hit);
        break;
      }
      cur = parents.get(cur);
    }
  }
  return resolved;
}

/** Attribute a ZCode `model_usage` row to its canonical quota-watch provider. */
function attributeZcodeProvider(modelId: string | null, providerId: string | null): string | null {
  const m = (modelId ?? "").trim().toLowerCase();
  if (m === "<synthetic>" || m.startsWith("<")) return null;
  const p = (providerId ?? "").trim().toLowerCase();
  // Explicit proxy/aggregator provider_id takes precedence over bare model prefix
  // (e.g. OpenRouter serving claude-* or glm-*), while wire-protocol names like
  // "anthropic" still defer to explicit model families (e.g. GLM-5.2 via Anthropic API).
  if (p.includes("openrouter")) return "openrouter";
  if (p.includes("commandcode")) return "commandcode";
  if (p.includes("opencode")) return "opencode-go";

  const bare = m.includes("/") ? m.slice(m.lastIndexOf("/") + 1) : m;
  if (bare.startsWith("glm-") || bare.startsWith("chatglm")) return "glm-cn";
  if (bare.startsWith("k3.") || bare.startsWith("k2.") || bare.startsWith("kimi-") || bare.startsWith("moonshot")) {
    return "kimi";
  }
  if (m.startsWith("deepseek/")) return "commandcode";
  if (bare.startsWith("deepseek-") || bare === "deepseek") return "opencode-go";
  if (bare.startsWith("muse-") || bare.startsWith("minimax") || bare.startsWith("mimo")) return "opencode-go";
  if (bare.startsWith("claude-") || bare.startsWith("claude_")) return "claude";
  if (bare.startsWith("grok-")) return "grok";
  if (bare.startsWith("gemini-")) return "antigravity";
  if (bare.startsWith("gpt-") || bare.startsWith("o1") || bare.startsWith("o3") || bare.startsWith("o4")) {
    return "codex";
  }
  if (bare.startsWith("qwen")) return "qwen";

  if (p.includes("bigmodel") || p.includes("zhipu") || p.includes("glm")) return "glm-cn";
  if (p.includes("kimi") || p.includes("moonshot")) return "kimi";
  if (p.includes("openai") || p.includes("codex")) return "codex";
  if (p.includes("grok") || p.includes("xai")) return "grok";
  if (p.includes("google") || p.includes("gemini") || p.includes("antigravity")) return "antigravity";
  if (p.includes("anthropic")) return "claude";
  if (m.includes("/")) return "openrouter";
  return "glm-cn";
}

interface ZcodeUsageRow {
  rowid: number;
  id: string;
  provider_id: string | null;
  model_id: string | null;
  status: string | null;
  started_at: number | null;
  completed_at: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  computed_total_tokens: number | null;
  directory: string | null;
}

/** Read new rows from `~/.zcode/cli/db/db.sqlite` (`model_usage` JOIN `session`). */
function scanZcodeSqlite(
  home: string,
  host: string,
  db: QuotaDB,
  pushEvent: (ev: TokenEvent | null) => void,
  flush: () => void,
): { scanned: number; skipped: number } {
  const zcodeDbPath = join(home, ".zcode", "cli", "db", "db.sqlite");
  if (!existsSync(zcodeDbPath)) return { scanned: 0, skipped: 0 };
  let st;
  try {
    st = statSync(zcodeDbPath);
  } catch {
    return { scanned: 0, skipped: 0 };
  }
  // Include WAL mtime & size in the change fingerprint so uncheckpointed WAL writes aren't missed.
  let mtimeMs = st.mtimeMs;
  let totalSize = st.size;
  const walPath = `${zcodeDbPath}-wal`;
  try {
    if (existsSync(walPath)) {
      const wst = statSync(walPath);
      mtimeMs = Math.max(mtimeMs, wst.mtimeMs);
      totalSize += wst.size;
    }
  } catch {
    /* ignore */
  }

  const prev = db.getTokenIngestState(zcodeDbPath);
  if (prev && prev.mtimeMs === mtimeMs && prev.fileSize === totalSize) {
    return { scanned: 0, skipped: 1 };
  }

  let rows: ZcodeUsageRow[] | null = null;
  let startRowId = 0;
  let ext: Database.Database | null = null;
  try {
    ext = new Database(zcodeDbPath, { readonly: true, fileMustExist: true });
    ext.pragma("busy_timeout = 500");
    const maxRow = ext.prepare(`SELECT COALESCE(MAX(rowid), 0) AS mx FROM model_usage`).get() as
      | { mx: number }
      | undefined;
    const maxRowId = maxRow?.mx ?? 0;
    startRowId = prev && maxRowId >= prev.offset ? prev.offset : 0;

    rows = ext
      .prepare(
        `SELECT m.rowid AS rowid, m.id, m.provider_id, m.model_id, m.status,
                m.started_at, m.completed_at, m.input_tokens, m.output_tokens,
                m.reasoning_tokens, m.cache_read_input_tokens,
                m.cache_creation_input_tokens, m.computed_total_tokens,
                s.directory
         FROM model_usage m
         LEFT JOIN session s ON s.id = m.session_id
         WHERE m.rowid > ?
         ORDER BY m.rowid ASC`,
      )
      .all(startRowId) as ZcodeUsageRow[];
  } catch {
    return { scanned: 0, skipped: 0 };
  } finally {
    try {
      ext?.close();
    } catch {
      /* ignore */
    }
  }

  // Emit & flush OUTSIDE the external DB try/catch so QuotaDB write errors
  // propagate cleanly and ZCode's DB is never held open across QuotaDB writes.
  let committedRowId = startRowId;
  let sawInFlight = false;
  const nowMs = Date.now();
  for (const r of rows) {
    const rawIn = posInt(r.input_tokens);
    const out = posInt(r.output_tokens);
    const rawCr = posInt(r.cache_read_input_tokens);
    const rawCw = posInt(r.cache_creation_input_tokens);
    const reasoning = posInt(r.reasoning_tokens);
    const computed = posInt(r.computed_total_tokens);
    const rawTs = r.completed_at || r.started_at;
    const rawMs = typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs > 0
      ? (rawTs < 1e11 ? rawTs * 1000 : rawTs)
      : null;
    const tsMs =
      rawMs !== null && rawMs > 946_684_800_000 && rawMs < 4_102_444_800_000
        ? rawMs
        : null;

    // Don't advance bookmark past a recent (<30m) in-flight row;
    // abandoned older rows won't finish and must not cause perpetual rescans.
    const normStatus = (r.status ?? "").trim().toLowerCase();
    const isTerminal =
      normStatus === "completed" ||
      normStatus === "error" ||
      normStatus === "cancelled" ||
      normStatus === "canceled" ||
      normStatus === "failed";
    if (
      !r.completed_at &&
      !isTerminal &&
      tsMs !== null &&
      nowMs - tsMs < 30 * 60_000
    ) {
      sawInFlight = true;
      continue;
    }

    const model = typeof r.model_id === "string" && r.model_id.trim() ? r.model_id.trim() : null;
    const provider = attributeZcodeProvider(model, r.provider_id);

    const explicitNonOverlapping =
      computed > 0 && rawCr + rawCw > 0 && computed === rawIn + out + rawCr + rawCw;
    const isOpenAiSemantics =
      provider !== "claude" &&
      !explicitNonOverlapping &&
      rawIn >= rawCr + rawCw &&
      (computed === 0 || computed === rawIn + out || computed === rawIn + out + reasoning);
    let inputTokens: number;
    let cacheReadTokens: number;
    let cacheWriteTokens: number;
    if (isOpenAiSemantics) {
      cacheReadTokens = Math.min(rawCr, rawIn);
      cacheWriteTokens = Math.min(rawCw, Math.max(0, rawIn - cacheReadTokens));
      inputTokens = Math.max(0, rawIn - cacheReadTokens - cacheWriteTokens);
    } else {
      inputTokens = rawIn;
      cacheReadTokens = rawCr;
      cacheWriteTokens = rawCw;
    }
    const totalTokens = inputTokens + out + cacheReadTokens + cacheWriteTokens;
    const timestamp = tsMs ? new Date(tsMs).toISOString() : null;

    if (totalTokens > 0 && timestamp && provider && r.id) {
      pushEvent({
        sourceId: `${host}:zcode:${r.id}`,
        host,
        provider,
        timestamp,
        model,
        project: normalizeProjectName(r.directory),
        inputTokens,
        outputTokens: out,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens: reasoning,
        totalTokens,
      });
    }
    if (!sawInFlight) committedRowId = r.rowid;
  }

  flush();
  db.setTokenIngestState({
    filePath: zcodeDbPath,
    offset: committedRowId,
    mtimeMs: sawInFlight ? 0 : mtimeMs,
    fileSize: totalSize,
    meta: {},
  });
  return { scanned: 1, skipped: 0 };
}

function walkFiles(
  root: string,
  match: (fullPath: string, name: string) => boolean,
  maxDepth = 8,
): string[] {
  if (!existsSync(root)) return [];
  const results: string[] = [];
  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "node_modules" || ent.name === ".git") continue;
        visit(full, depth + 1);
      } else if (ent.isFile() && match(full, ent.name)) {
        results.push(full);
      }
    }
  };
  visit(root, 0);
  return results;
}

/**
 * Incrementally read complete newline-terminated lines from `filePath`
 * starting at `startOffset` in bounded 64KB chunks with O(N) carry buffering.
 * Lines exceeding MAX_LINE_BYTES (e.g. embedded base64 media blobs) are skipped
 * cleanly without OOM. Returns the byte offset right after the last newline.
 */
function readNewLinesChunked(
  filePath: string,
  startOffset: number,
  fileSize: number,
  onLine: (line: string, lineStartOffset: number) => void,
): number {
  if (startOffset >= fileSize) return startOffset;
  const fd = openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  let pos = startOffset;
  let carryParts: Buffer[] = [];
  let carryBytes = 0;
  let lineTooLong = false;
  let lineAbsStart = startOffset;
  let lastCommittedOffset = startOffset;

  try {
    while (pos < fileSize) {
      const toRead = Math.min(CHUNK_BYTES, fileSize - pos);
      const n = readSync(fd, buf, 0, toRead, pos);
      if (n <= 0) break;

      let segStart = 0;
      for (let i = 0; i < n; i++) {
        if (buf[i] === 0x0a) {
          if (!lineTooLong) {
            const tailLen = i - segStart;
            if (carryBytes + tailLen <= MAX_LINE_BYTES && carryBytes + tailLen > 0) {
              const lineStr =
                carryParts.length === 0
                  ? buf.subarray(segStart, i).toString("utf-8")
                  : Buffer.concat([...carryParts, buf.subarray(segStart, i)]).toString("utf-8");
              onLine(lineStr, lineAbsStart);
            }
          }
          carryParts = [];
          carryBytes = 0;
          lineTooLong = false;
          segStart = i + 1;
          lastCommittedOffset = pos + segStart;
          lineAbsStart = lastCommittedOffset;
        }
      }

      if (segStart < n) {
        const remLen = n - segStart;
        if (!lineTooLong) {
          if (carryBytes + remLen > MAX_LINE_BYTES) {
            carryParts = [];
            carryBytes = 0;
            lineTooLong = true;
          } else {
            carryParts.push(Buffer.from(buf.subarray(segStart, n)));
            carryBytes += remLen;
          }
        }
      }
      pos += n;
    }
  } finally {
    closeSync(fd);
  }
  return lastCommittedOffset;
}

async function readNewLinesChunkedAsync(
  filePath: string,
  startOffset: number,
  fileSize: number,
  onLine: (line: string, lineStartOffset: number) => void,
): Promise<number> {
  if (startOffset >= fileSize) return startOffset;
  const fd = openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  let pos = startOffset;
  let bytesSinceYield = 0;
  let carryParts: Buffer[] = [];
  let carryBytes = 0;
  let lineTooLong = false;
  let lineAbsStart = startOffset;
  let lastCommittedOffset = startOffset;

  try {
    while (pos < fileSize) {
      const toRead = Math.min(CHUNK_BYTES, fileSize - pos);
      const n = readSync(fd, buf, 0, toRead, pos);
      if (n <= 0) break;

      let segStart = 0;
      for (let i = 0; i < n; i++) {
        if (buf[i] === 0x0a) {
          if (!lineTooLong) {
            const tailLen = i - segStart;
            if (carryBytes + tailLen <= MAX_LINE_BYTES && carryBytes + tailLen > 0) {
              const lineStr =
                carryParts.length === 0
                  ? buf.subarray(segStart, i).toString("utf-8")
                  : Buffer.concat([...carryParts, buf.subarray(segStart, i)]).toString("utf-8");
              onLine(lineStr, lineAbsStart);
            }
          }
          carryParts = [];
          carryBytes = 0;
          lineTooLong = false;
          segStart = i + 1;
          lastCommittedOffset = pos + segStart;
          lineAbsStart = lastCommittedOffset;
        }
      }

      if (segStart < n) {
        const remLen = n - segStart;
        if (!lineTooLong) {
          if (carryBytes + remLen > MAX_LINE_BYTES) {
            carryParts = [];
            carryBytes = 0;
            lineTooLong = true;
          } else {
            carryParts.push(Buffer.from(buf.subarray(segStart, n)));
            carryBytes += remLen;
          }
        }
      }
      pos += n;
      bytesSinceYield += n;
      if (bytesSinceYield >= YIELD_EVERY_BYTES) {
        bytesSinceYield = 0;
        await yieldTick();
      }
    }
  } finally {
    closeSync(fd);
  }
  return lastCommittedOffset;
}

/** Decode fallback project from ~/.claude/projects/<encoded-dir>/... when cwd missing. */
function claudeFallbackProject(projectsRoot: string, filePath: string): string | null {
  const rel = filePath.slice(projectsRoot.length).replace(/^[/\\]+/, "");
  const topDir = rel.split(/[/\\]/)[0];
  if (!topDir) return null;
  // Encoded dirs look like "-Users-yufo-Projects-quota-watch"
  const parts = topDir.replace(/^-+/, "").split("-").filter(Boolean);
  const pIdx = parts.indexOf("Projects");
  if (pIdx >= 0 && pIdx + 1 < parts.length) {
    return parts.slice(pIdx + 1).join("-");
  }
  return parts.length > 2 ? parts.slice(2).join("-") : topDir;
}

/**
 * Incrementally scan all supported local CLI/agent logs into SQLite.
 * Safe to call repeatedly (daemon startup + periodic timer + CLI `--scan`).
 */
export function ingestLocalTokenLogs(
  db: QuotaDB,
  opts: { homeDir?: string; host?: string } = {},
): TokenIngestResult {
  const home = opts.homeDir ?? homedir();
  const host = canonicalHostName(opts.host);
  let filesScanned = 0;
  let filesSkipped = 0;
  let eventsParsed = 0;
  let inserted = 0;
  let updated = 0;

  let pending: TokenEvent[] = [];
  const flush = () => {
    if (pending.length === 0) return;
    const res = db.upsertTokenEvents(pending);
    inserted += res.inserted;
    updated += res.updated;
    pending = [];
  };
  const pushEvent = (ev: TokenEvent | null) => {
    if (!ev) return;
    eventsParsed += 1;
    pending.push(ev);
    if (pending.length >= FLUSH_BATCH) flush();
  };

  // 1. Claude Code + wrapper JSONLs (~/.claude/projects/**/*.jsonl)
  const claudeRoot = join(home, ".claude", "projects");
  const claudeFiles = walkFiles(claudeRoot, (_full, name) => name.endsWith(".jsonl"), 6);
  for (const filePath of claudeFiles) {
    let st;
    try {
      st = statSync(filePath);
    } catch {
      continue;
    }
    const prev = db.getTokenIngestState(filePath);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.fileSize === st.size) {
      filesSkipped += 1;
      continue;
    }
    filesScanned += 1;
    const startOffset = prev && st.size >= prev.offset ? prev.offset : 0;
    const fallbackProj = claudeFallbackProject(claudeRoot, filePath);
    const relKey = filePath.slice(claudeRoot.length).replace(/^[/\\]+/, "");
    let nextOffset: number;
    try {
      nextOffset = readNewLinesChunked(filePath, startOffset, st.size, (line, off) => {
        pushEvent(parseClaudeLine(line, host, `claude-f:${relKey}:${off}`, fallbackProj));
      });
    } catch {
      continue;
    }
    flush();
    db.setTokenIngestState({
      filePath,
      offset: nextOffset,
      mtimeMs: st.mtimeMs,
      fileSize: st.size,
      meta: {},
    });
  }

  // 2. OpenAI Codex (~/.codex/sessions + ~/.codex/archived_sessions, .jsonl & .jsonl.zst)
  const codexFiles = codexRolloutFiles(home);
  for (const filePath of codexFiles) {
    let st;
    try {
      st = statSync(filePath);
    } catch {
      continue;
    }
    const prev = db.getTokenIngestState(filePath);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.fileSize === st.size) {
      filesSkipped += 1;
      continue;
    }
    filesScanned += 1;
    // Key sourceId by the canonical rollout filename (without folder or .zst)
    // so moving sessions/ → archived_sessions/ or compressing never double-counts.
    const fileKey = codexCanonicalName(filePath);
    if (filePath.endsWith(".zst")) {
      const ctx: CodexStreamContext = { model: null, project: null, lastTotalSig: null };
      const fileEvents: TokenEvent[] = [];
      const ok = readZstLinesSync(filePath, (line, off) => {
        const ev = parseCodexLine(line, host, `codex:${fileKey}:${off}`, ctx);
        if (ev) fileEvents.push(ev);
      });
      if (!ok) continue;
      for (const ev of fileEvents) pushEvent(ev);
      flush();
      db.setTokenIngestState({
        filePath,
        offset: st.size,
        mtimeMs: st.mtimeMs,
        fileSize: st.size,
        meta: {},
      });
      continue;
    }
    const reset = !prev || st.size < prev.offset;
    const startOffset = reset ? 0 : prev.offset;
    const ctx: CodexStreamContext = {
      model: reset ? null : (prev.meta.model ?? null),
      project: reset ? null : (prev.meta.project ?? null),
      lastTotalSig: reset ? null : (prev.meta.lastTotalSig ?? null),
    };
    let nextOffset: number;
    try {
      nextOffset = readNewLinesChunked(filePath, startOffset, st.size, (line, off) => {
        pushEvent(parseCodexLine(line, host, `codex:${fileKey}:${off}`, ctx));
      });
    } catch {
      continue;
    }
    flush();
    const meta: Record<string, string> = {};
    if (ctx.model) meta.model = ctx.model;
    if (ctx.project) meta.project = ctx.project;
    if (ctx.lastTotalSig) meta.lastTotalSig = ctx.lastTotalSig;
    db.setTokenIngestState({
      filePath,
      offset: nextOffset,
      mtimeMs: st.mtimeMs,
      fileSize: st.size,
      meta,
    });
  }

  // 3. Antigravity (CLI + Desktop IDE + gc-archive)
  const agyProjects = loadAntigravityProjects(home);
  for (const agyRoot of antigravityBrainRoots(home)) {
    let convDirs: string[] = [];
    try {
      convDirs = readdirSync(agyRoot);
    } catch {
      convDirs = [];
    }
    for (const convId of convDirs) {
      const filePath = join(agyRoot, convId, ".system_generated", "logs", "transcript.jsonl");
      if (!existsSync(filePath)) continue;
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      const prev = db.getTokenIngestState(filePath);
      const summaryProj = agyProjects.get(convId) ?? null;
      const needsBackfill =
        !prev ||
        prev.meta.v !== "2" ||
        (!prev.meta.project && Boolean(summaryProj));
      if (!needsBackfill && prev.mtimeMs === st.mtimeMs && prev.fileSize === st.size) {
        filesSkipped += 1;
        continue;
      }
      filesScanned += 1;
      const reset = needsBackfill || st.size < prev.offset;
      const startOffset = reset ? 0 : prev.offset;
      const ctx: AntigravityStreamContext = {
        project: (reset ? null : (prev.meta.project ?? null)) ?? summaryProj,
        model: reset ? null : (prev.meta.model ?? null),
      };
      let nextOffset: number;
      try {
        nextOffset = readNewLinesChunked(filePath, startOffset, st.size, (line, off) => {
          pushEvent(parseAntigravityLine(line, host, convId, `agy:${convId}:o${off}`, ctx));
        });
      } catch {
        continue;
      }
      flush();
      const meta: Record<string, string> = { v: "2" };
      if (ctx.project) meta.project = ctx.project;
      if (ctx.model) meta.model = ctx.model;
      db.setTokenIngestState({
        filePath,
        offset: nextOffset,
        mtimeMs: st.mtimeMs,
        fileSize: st.size,
        meta,
      });
    }
  }

  // 4. Grok CLI (~/.grok/sessions/**/usage.json)
  const grokRoot = join(home, ".grok", "sessions");
  const grokFiles = walkFiles(grokRoot, (_full, name) => name === "usage.json", 4);
  for (const filePath of grokFiles) {
    let st;
    try {
      st = statSync(filePath);
    } catch {
      continue;
    }
    const prev = db.getTokenIngestState(filePath);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.fileSize === st.size) {
      filesSkipped += 1;
      continue;
    }
    filesScanned += 1;
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf-8");
    } catch {
      continue;
    }
    const parsedEvents = parseGrokUsageFile(raw, host, filePath);
    if (parsedEvents === null) {
      // Mid-write truncated JSON — skip updating bookmark so next scan retries.
      continue;
    }
    for (const ev of parsedEvents) {
      pushEvent(ev);
    }
    flush();
    db.setTokenIngestState({
      filePath,
      offset: st.size,
      mtimeMs: st.mtimeMs,
      fileSize: st.size,
      meta: {},
    });
  }

  // 5. ZCode CLI (~/.zcode/cli/db/db.sqlite model_usage)
  const zc = scanZcodeSqlite(home, host, db, pushEvent, flush);
  filesScanned += zc.scanned;
  filesSkipped += zc.skipped;

  flush();
  return { host, filesScanned, filesSkipped, eventsParsed, inserted, updated };
}

/**
 * Cooperative async counterpart of ingestLocalTokenLogs — yields between files
 * and every 2MB read so cold backfills over multi-GB logs never stall the
 * daemon's HTTP API or OAuth refresh timers.
 */
export async function ingestLocalTokenLogsAsync(
  db: QuotaDB,
  opts: { homeDir?: string; host?: string } = {},
): Promise<TokenIngestResult> {
  const home = opts.homeDir ?? homedir();
  const host = canonicalHostName(opts.host);
  let filesScanned = 0;
  let filesSkipped = 0;
  let eventsParsed = 0;
  let inserted = 0;
  let updated = 0;

  let pending: TokenEvent[] = [];
  const flush = () => {
    if (pending.length === 0) return;
    const res = db.upsertTokenEvents(pending);
    inserted += res.inserted;
    updated += res.updated;
    pending = [];
  };
  const pushEvent = (ev: TokenEvent | null) => {
    if (!ev) return;
    eventsParsed += 1;
    pending.push(ev);
    if (pending.length >= FLUSH_BATCH) flush();
  };

  // 1. Claude Code + wrapper JSONLs
  const claudeRoot = join(home, ".claude", "projects");
  const claudeFiles = walkFiles(claudeRoot, (_full, name) => name.endsWith(".jsonl"), 6);
  for (const filePath of claudeFiles) {
    let st;
    try {
      st = statSync(filePath);
    } catch {
      continue;
    }
    const prev = db.getTokenIngestState(filePath);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.fileSize === st.size) {
      filesSkipped += 1;
      continue;
    }
    filesScanned += 1;
    const startOffset = prev && st.size >= prev.offset ? prev.offset : 0;
    const fallbackProj = claudeFallbackProject(claudeRoot, filePath);
    const relKey = filePath.slice(claudeRoot.length).replace(/^[/\\]+/, "");
    let nextOffset: number;
    try {
      nextOffset = await readNewLinesChunkedAsync(filePath, startOffset, st.size, (line, off) => {
        pushEvent(parseClaudeLine(line, host, `claude-f:${relKey}:${off}`, fallbackProj));
      });
    } catch {
      continue;
    }
    flush();
    db.setTokenIngestState({
      filePath,
      offset: nextOffset,
      mtimeMs: st.mtimeMs,
      fileSize: st.size,
      meta: {},
    });
    await yieldTick();
  }

  // 2. OpenAI Codex (~/.codex/sessions + ~/.codex/archived_sessions, .jsonl & .jsonl.zst)
  const codexFiles = codexRolloutFiles(home);
  for (const filePath of codexFiles) {
    let st;
    try {
      st = statSync(filePath);
    } catch {
      continue;
    }
    const prev = db.getTokenIngestState(filePath);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.fileSize === st.size) {
      filesSkipped += 1;
      continue;
    }
    filesScanned += 1;
    const fileKey = codexCanonicalName(filePath);
    if (filePath.endsWith(".zst")) {
      const ctx: CodexStreamContext = { model: null, project: null, lastTotalSig: null };
      const fileEvents: TokenEvent[] = [];
      const ok = await readZstLinesAsync(filePath, (line, off) => {
        const ev = parseCodexLine(line, host, `codex:${fileKey}:${off}`, ctx);
        if (ev) fileEvents.push(ev);
      });
      if (!ok) continue;
      for (const ev of fileEvents) pushEvent(ev);
      flush();
      db.setTokenIngestState({
        filePath,
        offset: st.size,
        mtimeMs: st.mtimeMs,
        fileSize: st.size,
        meta: {},
      });
      await yieldTick();
      continue;
    }
    const reset = !prev || st.size < prev.offset;
    const startOffset = reset ? 0 : prev.offset;
    const ctx: CodexStreamContext = {
      model: reset ? null : (prev.meta.model ?? null),
      project: reset ? null : (prev.meta.project ?? null),
      lastTotalSig: reset ? null : (prev.meta.lastTotalSig ?? null),
    };
    let nextOffset: number;
    try {
      nextOffset = await readNewLinesChunkedAsync(filePath, startOffset, st.size, (line, off) => {
        pushEvent(parseCodexLine(line, host, `codex:${fileKey}:${off}`, ctx));
      });
    } catch {
      continue;
    }
    flush();
    const meta: Record<string, string> = {};
    if (ctx.model) meta.model = ctx.model;
    if (ctx.project) meta.project = ctx.project;
    if (ctx.lastTotalSig) meta.lastTotalSig = ctx.lastTotalSig;
    db.setTokenIngestState({
      filePath,
      offset: nextOffset,
      mtimeMs: st.mtimeMs,
      fileSize: st.size,
      meta,
    });
    await yieldTick();
  }

  // 3. Antigravity (CLI + Desktop IDE + gc-archive)
  const agyProjects = loadAntigravityProjects(home);
  for (const agyRoot of antigravityBrainRoots(home)) {
    let convDirs: string[] = [];
    try {
      convDirs = readdirSync(agyRoot);
    } catch {
      convDirs = [];
    }
    for (const convId of convDirs) {
      const filePath = join(agyRoot, convId, ".system_generated", "logs", "transcript.jsonl");
      if (!existsSync(filePath)) continue;
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      const prev = db.getTokenIngestState(filePath);
      const summaryProj = agyProjects.get(convId) ?? null;
      const needsBackfill =
        !prev ||
        prev.meta.v !== "2" ||
        (!prev.meta.project && Boolean(summaryProj));
      if (!needsBackfill && prev.mtimeMs === st.mtimeMs && prev.fileSize === st.size) {
        filesSkipped += 1;
        continue;
      }
      filesScanned += 1;
      const reset = needsBackfill || st.size < prev.offset;
      const startOffset = reset ? 0 : prev.offset;
      const ctx: AntigravityStreamContext = {
        project: (reset ? null : (prev.meta.project ?? null)) ?? summaryProj,
        model: reset ? null : (prev.meta.model ?? null),
      };
      let nextOffset: number;
      try {
        nextOffset = await readNewLinesChunkedAsync(filePath, startOffset, st.size, (line, off) => {
          pushEvent(parseAntigravityLine(line, host, convId, `agy:${convId}:o${off}`, ctx));
        });
      } catch {
        continue;
      }
      flush();
      const meta: Record<string, string> = { v: "2" };
      if (ctx.project) meta.project = ctx.project;
      if (ctx.model) meta.model = ctx.model;
      db.setTokenIngestState({
        filePath,
        offset: nextOffset,
        mtimeMs: st.mtimeMs,
        fileSize: st.size,
        meta,
      });
      await yieldTick();
    }
  }

  // 4. Grok CLI
  const grokRoot = join(home, ".grok", "sessions");
  const grokFiles = walkFiles(grokRoot, (_full, name) => name === "usage.json", 4);
  for (const filePath of grokFiles) {
    let st;
    try {
      st = statSync(filePath);
    } catch {
      continue;
    }
    const prev = db.getTokenIngestState(filePath);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.fileSize === st.size) {
      filesSkipped += 1;
      continue;
    }
    filesScanned += 1;
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf-8");
    } catch {
      continue;
    }
    const parsedEvents = parseGrokUsageFile(raw, host, filePath);
    if (parsedEvents === null) continue;
    for (const ev of parsedEvents) pushEvent(ev);
    flush();
    db.setTokenIngestState({
      filePath,
      offset: st.size,
      mtimeMs: st.mtimeMs,
      fileSize: st.size,
      meta: {},
    });
    await yieldTick();
  }

  // 5. ZCode CLI (~/.zcode/cli/db/db.sqlite model_usage)
  const zc = scanZcodeSqlite(home, host, db, pushEvent, flush);
  filesScanned += zc.scanned;
  filesSkipped += zc.skipped;

  flush();
  return { host, filesScanned, filesSkipped, eventsParsed, inserted, updated };
}

// ── Remote ingest validation (POST /tokens/ingest) ─────────────────────

const MAX_INGEST_BATCH = 5_000;

/** Validate & normalize a remote host's pushed token event batch. */
export function sanitizeIngestPayload(
  body: unknown,
): { ok: true; host: string; events: TokenEvent[] } | { ok: false; error: string } {
  if (!body || typeof body !== "object") {
    return { ok: false, error: "body must be a JSON object with { host, events }" };
  }
  const obj = body as Record<string, unknown>;
  if (typeof obj.host !== "string" || !obj.host.trim()) {
    return { ok: false, error: "host is required" };
  }
  if (!Array.isArray(obj.events)) {
    return { ok: false, error: "events must be an array" };
  }
  if (obj.events.length > MAX_INGEST_BATCH) {
    return { ok: false, error: `events batch exceeds max ${MAX_INGEST_BATCH}` };
  }

  const host = canonicalHostName(obj.host.trim().slice(0, 64));
  const maxFutureMs = Date.now() + 24 * 3600_000;
  const events: TokenEvent[] = [];

  for (const item of obj.events) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const rawId = typeof e.sourceId === "string" ? e.sourceId.trim().slice(0, 512) : "";
    const provider = typeof e.provider === "string" ? e.provider.trim().toLowerCase().slice(0, 48) : "";
    const timestamp = normalizeIsoTimestamp(e.timestamp);
    if (!rawId || !provider || !timestamp || Date.parse(timestamp) > maxFutureMs) continue;

    const inputTokens = posInt(e.inputTokens);
    const outputTokens = posInt(e.outputTokens);
    const cacheReadTokens = posInt(e.cacheReadTokens);
    const cacheWriteTokens = posInt(e.cacheWriteTokens);
    const reasoningTokens = posInt(e.reasoningTokens);
    const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
    if (totalTokens === 0) continue;

    const prefixedId = rawId.startsWith(`${host}:`) ? rawId : `${host}:${rawId}`;
    const normalizedId = provider === "codex" ? normalizeCodexSourceId(prefixedId) : prefixedId;
    const sourceId =
      normalizedId.length <= 240
        ? normalizedId
        : `${normalizedId.slice(0, 220)}#${createHash("sha256").update(normalizedId).digest("hex").slice(0, 16)}`;
    const model =
      typeof e.model === "string" && e.model.trim() ? e.model.trim().slice(0, 120) : null;
    const project =
      typeof e.project === "string" && e.project.trim()
        ? e.project.trim().slice(0, 120)
        : null;

    events.push({
      sourceId,
      host,
      provider,
      timestamp,
      model,
      project,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
    });
  }

  return { ok: true, host, events };
}
