/**
 * refresh.ts — proactive token refresh for OAuth providers whose tokens come
 * from official CLI credential files.
 *
 * Anthropic/OpenAI don't issue OAuth client_ids to third parties, so we can't
 * run our own OAuth flow. But we CAN take the refresh_token the official CLI
 * stored, exchange it at the provider's token endpoint, and write the fresh
 * tokens back to the SAME file — keeping quota-watch and the official CLI in
 * sync.
 *
 * Data-driven: each provider is a REFRESH_SPEC entry. Adding a new file-based
 * OAuth provider means appending one spec, not editing refresh/write/persist
 * in four mirrored places.
 *
 * Endpoints reverse-engineered from Claude Code 2.1.196 and Codex 0.137.0.
 */
import { homedir, platform, userInfo } from "node:os";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import {
  claudeKeychainServiceNamesAsync,
  grokTokensPath,
  invalidateClaudeKeychainCache,
  invalidateSunoKeychainCache,
  SUNO_PROACTIVE_REFRESH_WINDOW_MS,
  sunoAntigravityTokensPath,
  sunoOwnTokensPath,
} from "./credential-source.js";

/** Refresh HTTP timeout — generous enough that a slow-but-accepted rotating
 *  refresh_token exchange (Suno/Codex/Grok) is not aborted mid-flight before
 *  the rotated refresh token can be persisted, while still bounding hangs. */
const REFRESH_TIMEOUT_MS = 45_000;

export interface RefreshedTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch ms
}

export type RefreshFailureKind =
  | "http"
  | "timeout"
  | "network"
  | "no_refresh_token"
  | "invalid_response";

export interface RefreshFailure {
  kind: RefreshFailureKind;
  status?: number;
  errorCode?: string;
  message: string;
  at: number;
}

type RefreshAttempt =
  | { ok: true; tokens: RefreshedTokens }
  | { ok: false; failure: RefreshFailure };

const lastFailures = new Map<string, RefreshFailure>();

/** Why the most recent refreshAndPersist(slug) returned null — null when it
 *  succeeded or has not run yet. Never contains token material. */
export function lastRefreshFailure(providerSlug: string): RefreshFailure | null {
  return lastFailures.get(providerSlug) ?? null;
}

/** Forget any recorded refresh failure for a provider (mainly for tests). */
export function clearRefreshFailure(providerSlug: string): void {
  lastFailures.delete(providerSlug);
}

function execSecurityAsync(args: string[], timeout = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("security", args, { encoding: "utf-8", timeout }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(typeof stdout === "string" ? stdout : String(stdout));
    });
  });
}

interface RefreshSpec {
  slug: string;
  tokenUrl: string;
  clientId: string;
  /** dynamic client_id override read from the credential entry itself (e.g. MCP OAuth) */
  readClientId?: (raw: Record<string, unknown>) => string | undefined;
  /** confidential-client secret — only Google's endpoint requires one */
  clientSecret?: string;
  /** additional form/json fields (e.g. RFC 8707 `resource` for MCP OAuth) */
  extraBody?: Record<string, string>;
  /** whether macOS Claude Code Keychain fallback applies */
  usesClaudeKeychain?: boolean;
  /** request body encoding — Claude uses JSON, Codex uses form-urlencoded */
  bodyKind: "json" | "form";
  /** default access_token TTL (seconds) if the response omits expires_in */
  expiresDefaultSec: number;
  /** path to the CLI credential file; null when it can't be located (e.g. never logged in) */
  filePath: () => string | null;
  /** extract the current refresh_token from the parsed file */
  readRefreshToken: (raw: Record<string, unknown>) => string | undefined;
  /** optional expiresAt (epoch ms) so file vs Keychain picks the fresher store */
  readExpiresAt?: (raw: Record<string, unknown>) => number | undefined;
  /** merge refreshed tokens back into the parsed file object (mutates) */
  writeTokens: (raw: Record<string, unknown>, tokens: RefreshedTokens) => void;
}

function findSunoMcpEntry(
  raw: Record<string, unknown>,
): [string, Record<string, unknown>] | null {
  const mcpOAuth = raw.mcpOAuth;
  if (!mcpOAuth || typeof mcpOAuth !== "object") return null;
  for (const [k, v] of Object.entries(mcpOAuth as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const entry = v as Record<string, unknown>;
    const serverName = typeof entry.serverName === "string" ? entry.serverName : "";
    const serverUrl = typeof entry.serverUrl === "string" ? entry.serverUrl : "";
    if (
      serverName.toLowerCase() === "suno" ||
      serverUrl.includes("api.suno.com/mcp") ||
      k.toLowerCase().startsWith("suno|")
    ) {
      return [k, entry];
    }
  }
  return null;
}

// ── Suno: Antigravity's MCP OAuth token store ──────────────────────────
// Besides Claude Code's credentials, Antigravity keeps its own Suno MCP
// login in ~/.gemini/antigravity-cli/mcp_oauth_tokens.json:
//   { "https://api.suno.com/mcp": {
//       client_id, token_url, auth_style,
//       token: { access_token, refresh_token, expiry, expires_in } } }
// The flat access_token shape the reader used to expect never matched this
// file, so a valid Antigravity login was invisible and only Claude Code's
// older token was used (dead refresh token → "login expired").
const SUNO_MCP_RESOURCE = "https://api.suno.com/mcp";
const SUNO_TOKEN_URL = "https://studio-api-prod.suno.com/api/v2/external/oauth/token/";

interface SunoAntigravitySource {
  path: string;
  key: string;
  token: Record<string, unknown>;
  refreshToken: string;
  expiresAt: number;
  clientId: string;
  tokenUrl: string;
}

function readSunoAntigravitySource(): SunoAntigravitySource | null {
  const path = sunoAntigravityTokensPath();
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!key.includes("api.suno.com/mcp") || !value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    const token =
      entry.token && typeof entry.token === "object"
        ? (entry.token as Record<string, unknown>)
        : null;
    if (!token) continue;
    const refreshToken = token.refresh_token ?? token.refreshToken;
    if (typeof refreshToken !== "string" || !refreshToken) continue;
    const expiry = token.expiry ?? token.expires_at ?? token.expiresAt;
    let expiresAt = -Infinity;
    if (typeof expiry === "number" && Number.isFinite(expiry)) {
      expiresAt = expiry > 1e12 ? expiry : expiry * 1000;
    } else if (typeof expiry === "string") {
      const ms = Date.parse(expiry);
      if (Number.isFinite(ms)) expiresAt = ms;
    }
    const clientId = entry.client_id ?? entry.clientId;
    const tokenUrl = entry.token_url ?? entry.tokenUrl;
    return {
      path,
      key,
      token,
      refreshToken,
      expiresAt,
      clientId:
        typeof clientId === "string" && clientId
          ? clientId
          : "https://antigravity.google/oauth/client-metadata.json",
      tokenUrl: typeof tokenUrl === "string" && tokenUrl ? tokenUrl : SUNO_TOKEN_URL,
    };
  }
  return null;
}

/** Refresh Antigravity's Suno token and write it back into its nested
 *  `token` object, compare-and-swap on the refresh token we exchanged. */
async function refreshSunoAntigravity(
  source: SunoAntigravitySource,
  spec: RefreshSpec,
  opts: { forceMirror?: boolean } = {},
): Promise<RefreshAttempt> {
  const attempt = await refreshWithSpec(
    {
      ...spec,
      tokenUrl: source.tokenUrl,
      clientId: source.clientId,
      extraBody: { resource: SUNO_MCP_RESOURCE },
      bodyKind: "form",
    },
    source.refreshToken,
    source.clientId,
  );
  if (!attempt.ok) return attempt;
  const refreshed = attempt.tokens;
  writeSunoOwnTokens(refreshed, {
    clientId: source.clientId,
    expectedRefreshToken: source.refreshToken,
    force: opts.forceMirror,
  });

  try {
    const nowRaw = JSON.parse(readFileSync(source.path, "utf-8")) as Record<string, unknown>;
    const nowEntry = nowRaw[source.key];
    if (!nowEntry || typeof nowEntry !== "object") return attempt;
    const entry = nowEntry as Record<string, unknown>;
    const token =
      entry.token && typeof entry.token === "object"
        ? (entry.token as Record<string, unknown>)
        : null;
    if (!token || token.refresh_token !== source.refreshToken) {
      // Another process (Antigravity itself) rotated it mid-flight: keep
      // their file state; our in-memory tokens are still good for this poll.
      return attempt;
    }
    token.access_token = refreshed.accessToken;
    token.refresh_token = refreshed.refreshToken;
    token.expiry = new Date(refreshed.expiresAt).toISOString();
    if (typeof token.expires_in === "number") {
      token.expires_in = Math.max(1, Math.round((refreshed.expiresAt - Date.now()) / 1000));
    }
    const tmp = `${source.path}.qw-tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(nowRaw, null, 2), { mode: 0o600 });
    renameSync(tmp, source.path);
  } catch {
    // best effort — the refreshed token still works for this poll
  }
  return attempt;
}

// ── Suno: quota-watch's own durable token store ───────────────────────
// External stores (Claude Code file/Keychain, Antigravity) can be cleared or
// overwritten by their owners; keeping a private mirror guarantees quota-watch
// keeps the latest rotated refresh token across those events.
interface SunoOwnSource {
  path: string;
  refreshToken: string;
  expiresAt: number;
  clientId: string;
}

function parseSunoTime(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value > 1e9 ? value * 1000 : -Infinity;
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return -Infinity;
}

function readSunoOwnSource(): SunoOwnSource | null {
  const path = sunoOwnTokensPath();
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    const refreshToken = raw.refreshToken ?? raw.refresh_token;
    if (typeof refreshToken !== "string" || !refreshToken) return null;
    const clientId = raw.clientId ?? raw.client_id;
    return {
      path,
      refreshToken,
      expiresAt: parseSunoTime(raw.expiresAt ?? raw.expires_at ?? raw.expiry),
      clientId:
        typeof clientId === "string" && clientId
          ? clientId
          : "https://claude.ai/oauth/claude-code-client-metadata",
    };
  } catch {
    return null;
  }
}

/** Persist refreshed tokens into quota-watch's private Suno store (0600).
 *  Bypasses the downgrade guard when overwriting the exact refreshToken we
 *  just rotated (CAS match) or when `force` is set after an older own token
 *  failed and a fallback store recovered. */
function writeSunoOwnTokens(
  tokens: RefreshedTokens,
  meta: { clientId?: string; expectedRefreshToken?: string; force?: boolean } = {},
): void {
  const path = sunoOwnTokensPath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    let existing: Record<string, unknown> = {};
    try {
      existing = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
      const existingExp = parseSunoTime(existing.expiresAt ?? existing.expires_at ?? existing.expiry);
      const existingRt = existing.refreshToken ?? existing.refresh_token;
      const isCasMatch =
        typeof meta.expectedRefreshToken === "string" &&
        meta.expectedRefreshToken.length > 0 &&
        existingRt === meta.expectedRefreshToken;
      if (!meta.force && !isCasMatch && existingExp > tokens.expiresAt) return;
    } catch {
      // first write
    }
    const out: Record<string, unknown> = {
      ...existing,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      clientId: meta.clientId ?? existing.clientId ?? existing.client_id ?? "https://claude.ai/oauth/claude-code-client-metadata",
      serverUrl: existing.serverUrl ?? existing.server_url ?? SUNO_MCP_RESOURCE,
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${path}.qw-tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    // best effort — in-memory token still works for this poll
  }
}

async function refreshSunoOwn(
  source: SunoOwnSource,
  spec: RefreshSpec,
): Promise<RefreshAttempt> {
  const attempt = await refreshWithSpec(
    {
      ...spec,
      tokenUrl: spec.tokenUrl,
      clientId: source.clientId,
      extraBody: { resource: SUNO_MCP_RESOURCE },
      bodyKind: "form",
    },
    source.refreshToken,
    source.clientId,
  );
  if (!attempt.ok) return attempt;
  writeSunoOwnTokens(attempt.tokens, {
    clientId: source.clientId,
    expectedRefreshToken: source.refreshToken,
  });
  return attempt;
}

// NOTE: scope is intentionally NOT sent — platform.claude.com returns HTTP 400
// invalid_scope if scope is included. The refresh_token carries its own scope.
const SPECS: RefreshSpec[] = [
  {
    slug: "claude",
    tokenUrl: "https://platform.claude.com/v1/oauth/token",
    clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    usesClaudeKeychain: true,
    bodyKind: "json",
    expiresDefaultSec: 600,
    filePath: () => join(homedir(), ".claude", ".credentials.json"),
    readRefreshToken: (raw) => {
      const o = raw.claudeAiOauth as { refreshToken?: string } | undefined;
      return o?.refreshToken;
    },
    writeTokens: (raw, tokens) => {
      raw.claudeAiOauth = {
        ...(raw.claudeAiOauth as object | undefined),
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
      };
    },
  },
  {
    slug: "codex",
    tokenUrl: "https://auth.openai.com/oauth/token",
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    bodyKind: "form",
    expiresDefaultSec: 3600,
    filePath: () => join(homedir(), ".codex", "auth.json"),
    readRefreshToken: (raw) => {
      const t = raw.tokens as { refresh_token?: string } | undefined;
      return t?.refresh_token;
    },
    writeTokens: (raw, tokens) => {
      const t = (raw.tokens ?? {}) as Record<string, unknown>;
      t.access_token = tokens.accessToken;
      t.refresh_token = tokens.refreshToken;
      raw.tokens = t;
      raw.last_refresh = new Date().toISOString();
    },
  },
  {
    // xAI OAuth (grok-cli public client — the client_id is the access token's
    // JWT `aud`). Two on-disk layouts share the same account: cliproxyapi's
    // flat xai-*.json and the official CLI's keyed ~/.grok/auth.json; both
    // rotate the refresh token on every refresh (verified live 2026-08), and
    // the CAS write-back in refreshAndPersist keeps a concurrent refresher's
    // newer token from being clobbered.
    slug: "grok",
    tokenUrl: "https://auth.x.ai/oauth2/token",
    clientId: "b1a00492-073a-47ea-816f-4c329264a828",
    bodyKind: "form",
    expiresDefaultSec: 3600,
    filePath: () => grokTokensPath(),
    readRefreshToken: (raw) => {
      if (typeof raw.refresh_token === "string") return raw.refresh_token;
      for (const [k, v] of Object.entries(raw)) {
        if (!k.startsWith("https://auth.x.ai") || typeof v !== "object" || v === null) continue;
        const rt = (v as Record<string, unknown>).refresh_token;
        if (typeof rt === "string") return rt;
      }
      return undefined;
    },
    writeTokens: (raw, tokens) => {
      if ("access_token" in raw) {
        // cliproxyapi layout — `expired` is an ISO timestamp, not a boolean
        raw.access_token = tokens.accessToken;
        raw.refresh_token = tokens.refreshToken;
        raw.expired = new Date(tokens.expiresAt).toISOString();
        raw.last_refresh = new Date().toISOString();
        return;
      }
      for (const [k, v] of Object.entries(raw)) {
        if (!k.startsWith("https://auth.x.ai") || typeof v !== "object" || v === null) continue;
        const entry = v as Record<string, unknown>;
        entry.key = tokens.accessToken;
        entry.refresh_token = tokens.refreshToken;
        entry.expires_at = new Date(tokens.expiresAt).toISOString();
        return;
      }
    },
  },
  {
    // Suno official MCP OAuth (stored inside Claude Code's credentials blob
    // under mcpOAuth["suno|..."]). Token endpoint discovered from
    // https://studio-api-prod.suno.com/api/v2/external/oauth/.well-known/oauth-authorization-server;
    // RFC 8707 requires `resource=https://api.suno.com/mcp` on refresh.
    slug: "suno",
    tokenUrl: "https://studio-api-prod.suno.com/api/v2/external/oauth/token/",
    clientId: "https://claude.ai/oauth/claude-code-client-metadata",
    readClientId: (raw) => {
      const hit = findSunoMcpEntry(raw);
      return hit && typeof hit[1].clientId === "string" && hit[1].clientId
        ? hit[1].clientId
        : undefined;
    },
    extraBody: { resource: "https://api.suno.com/mcp" },
    usesClaudeKeychain: true,
    bodyKind: "form",
    expiresDefaultSec: 3600,
    filePath: () => join(homedir(), ".claude", ".credentials.json"),
    readRefreshToken: (raw) => {
      const hit = findSunoMcpEntry(raw);
      return hit && typeof hit[1].refreshToken === "string" ? hit[1].refreshToken : undefined;
    },
    readExpiresAt: (raw) => {
      const hit = findSunoMcpEntry(raw);
      return hit && typeof hit[1].expiresAt === "number" ? hit[1].expiresAt : undefined;
    },
    writeTokens: (raw, tokens) => {
      const hit = findSunoMcpEntry(raw);
      if (!hit) return;
      const [key, entry] = hit;
      const mcpOAuth = raw.mcpOAuth as Record<string, unknown>;
      mcpOAuth[key] = {
        ...entry,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
      };
    },
  },
];

function sanitizeOAuthError(status: number, bodyText: string): { errorCode?: string; message: string } {
  const trimmed = bodyText.trim().slice(0, 1024);
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: unknown; error_description?: unknown };
      const code =
        typeof parsed.error === "string"
          ? parsed.error.replace(/\s+/g, " ").trim().slice(0, 64)
          : undefined;
      const desc =
        typeof parsed.error_description === "string"
          ? parsed.error_description.replace(/\s+/g, " ").trim().slice(0, 80)
          : undefined;
      if (code) {
        return {
          errorCode: code,
          message: `refresh HTTP ${status}: ${code}${desc ? ` (${desc})` : ""}`,
        };
      }
    } catch {
      // non-JSON body
    }
  }
  return { message: `refresh HTTP ${status}` };
}

function extractNetCode(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  const own = (node: Error) => {
    const code = (node as NodeJS.ErrnoException).code;
    return typeof code === "string" ? code : null;
  };
  const cause = err.cause as { code?: unknown; errors?: unknown } | undefined;
  if (cause && typeof cause.code === "string") return cause.code;
  const code = own(err);
  if (code !== null) return code;
  if (cause && Array.isArray(cause.errors)) {
    for (const member of cause.errors) {
      if (member instanceof Error) {
        const memberCode = own(member);
        if (memberCode !== null) return memberCode;
      }
    }
  }
  return null;
}

function classifyRefreshError(err: unknown): RefreshFailure {
  const at = Date.now();
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") {
    return {
      kind: "timeout",
      message: `refresh timed out after ${REFRESH_TIMEOUT_MS}ms`,
      at,
    };
  }
  const causeCode = extractNetCode(err);
  const base = err instanceof Error ? err.message : String(err);
  const detail = (causeCode && !base.includes(causeCode) ? `${base} (${causeCode})` : base)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return {
    kind: "network",
    message: `refresh network error: ${detail || "unknown"}`,
    at,
  };
}

/** Transient transport / upstream-5xx failures that should back off briefly
 *  and should not trigger stale-store fallback probing. */
export function isTransientRefreshFailure(
  failure: RefreshFailure | null | undefined,
): boolean {
  if (!failure) return false;
  if (failure.kind === "timeout" || failure.kind === "network") return true;
  return failure.kind === "http" && failure.status !== undefined && failure.status >= 500;
}

async function refreshWithSpec(
  spec: RefreshSpec,
  refreshToken: string,
  clientIdOverride?: string,
): Promise<RefreshAttempt> {
  try {
    const body: Record<string, string> = {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientIdOverride || spec.clientId,
      ...(spec.extraBody ?? {}),
    };
    if (spec.clientSecret) body.client_secret = spec.clientSecret;
    const init: RequestInit =
      spec.bodyKind === "json"
        ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams(body).toString(),
          };
    const res = await globalThis.fetch(spec.tokenUrl, {
      ...init,
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    if (!res.ok) {
      const bodyText =
        typeof res.text === "function" ? await res.text().catch(() => "") : "";
      const info = sanitizeOAuthError(res.status, bodyText);
      return {
        ok: false,
        failure: {
          kind: "http",
          status: res.status,
          errorCode: info.errorCode,
          message: info.message,
          at: Date.now(),
        },
      };
    }
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      return {
        ok: false,
        failure: {
          kind: "invalid_response",
          message: "refresh endpoint returned invalid JSON",
          at: Date.now(),
        },
      };
    }
    const data =
      parsed && typeof parsed === "object"
        ? (parsed as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown })
        : null;
    if (!data || typeof data.access_token !== "string" || !data.access_token) {
      return {
        ok: false,
        failure: {
          kind: "invalid_response",
          message: "refresh endpoint returned no access_token",
          at: Date.now(),
        },
      };
    }
    const expiresIn =
      typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
        ? data.expires_in
        : spec.expiresDefaultSec;
    const nextRefreshToken =
      typeof data.refresh_token === "string" && data.refresh_token
        ? data.refresh_token
        : refreshToken;
    return {
      ok: true,
      tokens: {
        accessToken: data.access_token,
        // refresh_token may rotate (codex always does); fall back to the old one
        refreshToken: nextRefreshToken,
        expiresAt: Date.now() + expiresIn * 1000,
      },
    };
  } catch (err) {
    return { ok: false, failure: classifyRefreshError(err) };
  }
}

/**
 * Refresh + persist for a file-based provider. Reads the credential file once,
 * exchanges its refresh_token, and writes the fresh tokens back. Returns null
 * if the provider isn't file-based or the refresh failed (caller treats as
 * needs-relogin and may inspect lastRefreshFailure(providerSlug)).
 */
// ── macOS Keychain fallback (Claude / Suno) ────────────────────────────
// Claude Code on macOS may store the OAuth blob in the login Keychain
// (service "Claude Code-credentials", same JSON shape) instead of
// .credentials.json. Keychain-only installs could never refresh: the refresher
// read a missing file and gave up, so the access token expired forever. All
// `security` calls run asynchronously via execFile so a slow or locked
// Keychain never stalls the Node event loop or causes unrelated providers to
// time out mid-refresh.

const KEYCHAIN_SERVICE = "Claude Code-credentials";

interface KeychainEntry {
  raw: string;
  service: string;
  /** The item's account attribute; '' when it has none or it could not be read. */
  account: string;
  /** The lookup that names exactly this item (service, plus the account when one is known). */
  args: string[];
}

async function keychainSecret(args: string[]): Promise<string> {
  return (await execSecurityAsync(["find-generic-password", ...args, "-w"], 5000)).trim();
}

/** The item's account attribute as `security` prints it without `-w`. */
async function keychainAccount(args: string[]): Promise<string> {
  try {
    const attrs = await execSecurityAsync(["find-generic-password", ...args], 5000);
    return attrs.match(/^\s*"acct"<blob>="(.*)"\s*$/m)?.[1] ?? "";
  } catch {
    return "";
  }
}

/** The item named by `args`, when it holds a refresh token for `spec`. */
async function entryWithRefreshToken(
  spec: RefreshSpec,
  service: string,
  args: string[],
  account: string,
): Promise<KeychainEntry | null> {
  try {
    const raw = await keychainSecret(args);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const rt = spec.readRefreshToken(parsed);
    if (typeof rt !== "string" || !rt) return null;
    return { raw, service, account, args };
  } catch {
    return null; // entry missing or unreadable
  }
}

/**
 * The Keychain item holding Claude Code's refresh token, wherever this
 * machine keeps it. It comes back with its own service name and account: the
 * refreshed tokens MUST go back to the same item. This used to return neither
 * and the write-back went to the plain service name — so a login kept under
 * a hash-suffixed one (newer Claude Code) kept its now-rotated, invalid
 * refresh token while a second item was created or clobbered elsewhere:
 * Claude Code's own next refresh failed, and the two tools read different
 * logins from then on.
 *
 * Same order as the credential reader (credential-source.ts): the item
 * Claude Code writes (account = local username) first, then the account-less
 * legacy name, then hash-suffixed variants — each asked by account before
 * account-less, because several items can share a service name and a decoy
 * without claudeAiOauth must not shadow the real one. Asking by service name
 * alone was how proactive refresh silently never ran on such machines (live
 * 2026-11: Claude red with HTTP 401 until Claude Code itself happened to
 * refresh).
 */
async function keychainRead(spec: RefreshSpec): Promise<KeychainEntry | null> {
  if (platform() !== "darwin") return null;
  const username = userInfo().username;
  const find = async (service: string): Promise<KeychainEntry | null> => {
    for (const extra of [["-a", username], []] as string[][]) {
      const args = [...extra, "-s", service];
      const knownAccount = extra.length > 0 ? username : "";
      const entry = await entryWithRefreshToken(spec, service, args, knownAccount);
      if (entry) {
        return knownAccount ? entry : { ...entry, account: await keychainAccount(args) };
      }
    }
    return null;
  };
  const plain = await find(KEYCHAIN_SERVICE);
  if (plain) return plain;
  // dump-keychain is slow — only worth it once the plain name came up empty
  for (const service of (await claudeKeychainServiceNamesAsync()).slice(1)) {
    const suffixed = await find(service);
    if (suffixed) return suffixed;
  }
  return null;
}

async function keychainWrite(entry: KeychainEntry, json: string): Promise<boolean> {
  try {
    await execSecurityAsync(
      ["add-generic-password", "-U", "-s", entry.service, "-a", entry.account, "-w", json],
      5000,
    );
    return true;
  } catch {
    return false;
  }
}

async function persistClaudeOrFileRefresh(
  spec: RefreshSpec,
  filePath: string,
  raw: Record<string, unknown>,
  rt: string,
  keychainSource: KeychainEntry | null,
  opts: { forceMirror?: boolean } = {},
): Promise<RefreshAttempt> {
  const clientId = spec.readClientId?.(raw) || spec.clientId;
  const attempt = await refreshWithSpec(spec, rt, clientId);
  if (!attempt.ok) return attempt;
  const refreshed = attempt.tokens;
  const mirrorMeta = { clientId, expectedRefreshToken: rt, force: opts.forceMirror };

  if (keychainSource) {
    // CAS against the SAME Keychain item: if someone else rotated it
    // mid-flight, their state is newer — keep it, use our tokens in-memory
    // only. Without the item's account attribute a targeted -U is impossible —
    // skip the write rather than create a second item while the ORIGINAL
    // keeps the now-invalidated refresh token.
    const now = await entryWithRefreshToken(
      spec,
      keychainSource.service,
      keychainSource.args,
      keychainSource.account,
    );
    if (now && now.account) {
      try {
        const parsed = JSON.parse(now.raw) as Record<string, unknown>;
        if (spec.readRefreshToken(parsed) === rt) {
          spec.writeTokens(parsed, refreshed);
          if (await keychainWrite(now, JSON.stringify(parsed))) {
            // The credential reader caches a keychain read for a minute:
            // left standing, the next poll would pick up the token that was
            // just replaced, take a 401 for it, and start a refresh all over.
            invalidateClaudeKeychainCache();
            invalidateSunoKeychainCache();
            if (spec.slug === "suno") writeSunoOwnTokens(refreshed, mirrorMeta);
            return attempt;
          }
        } else {
          // Another process rotated the Keychain item mid-flight — invalidate
          // our 60s Keychain read cache so the next poll reads their newer item.
          invalidateClaudeKeychainCache();
          invalidateSunoKeychainCache();
        }
      } catch {
        /* fall through — in-memory tokens still valid */
      }
    }
    if (spec.slug === "suno") writeSunoOwnTokens(refreshed, mirrorMeta);
    return attempt;
  }

  try {
    // Compare-and-swap against the shared credential file: another process
    // (the official CLI, cliproxyapi) may have refreshed while our exchange
    // was in flight, and for rotating providers (codex, grok) overwriting
    // with our stale read would destroy their newer refresh_token. If the
    // on-disk refresh_token no longer matches the one we exchanged, their
    // state is newer — keep their file, use our tokens in-memory only.
    const now = JSON.parse(readFileSync(filePath, "utf-8")) as Record<string, unknown>;
    if (spec.readRefreshToken(now) === rt) {
      spec.writeTokens(now, refreshed);
      // Atomic write: a crash mid-writeFileSync would leave the OFFICIAL CLI's
      // credential file half-written — breaking the user's `claude`/`codex`
      // login, not just ours. tmp+rename is crash-safe; the pid in the tmp
      // name keeps two quota-watch processes from colliding. Residual race:
      // a non-cooperating writer (the official CLI) can still replace the
      // file between our compare above and this rename — a ms-scale window
      // with no userspace fix short of a lock the other side honors.
      const tmp = `${filePath}.qw-tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(now, null, 2), { mode: 0o600 });
      renameSync(tmp, filePath);
    }
  } catch {
    // best effort — refresh succeeded in-memory; file write failure (concurrent
    // CLI write truncating the file, EACCES) must not crash the poll loop.
  }
  if (spec.slug === "suno") writeSunoOwnTokens(refreshed, mirrorMeta);
  return attempt;
}

interface SunoRefreshCandidate {
  kind: "own" | "agy" | "claude-file" | "keychain";
  expiresAt: number;
  refreshToken: string;
  run: (opts?: { forceMirror?: boolean }) => Promise<RefreshAttempt>;
}

async function refreshSuno(
  spec: RefreshSpec,
  filePath: string,
  fileRaw: Record<string, unknown> | null,
  fileRt: string | undefined,
): Promise<RefreshedTokens | null> {
  const own = readSunoOwnSource();
  const agy = readSunoAntigravitySource();
  // Push external shared stores (Antigravity, Claude Code file) before `own`
  // so that on an equal-expiresAt tie (both hold the same mirrored token),
  // the external store is refreshed and mirrored into `own` instead of `own`
  // rotating the shared token without updating the external file. A strictly
  // newer `own` still wins by expiresAt.
  const diskCandidates: SunoRefreshCandidate[] = [];
  if (agy) {
    diskCandidates.push({
      kind: "agy",
      expiresAt: agy.expiresAt,
      refreshToken: agy.refreshToken,
      run: (opts) => refreshSunoAntigravity(agy, spec, opts),
    });
  }
  if (fileRaw && fileRt) {
    const fileExp = spec.readExpiresAt ? (spec.readExpiresAt(fileRaw) ?? -Infinity) : -Infinity;
    diskCandidates.push({
      kind: "claude-file",
      expiresAt: fileExp,
      refreshToken: fileRt,
      run: (opts) => persistClaudeOrFileRefresh(spec, filePath, fileRaw, fileRt, null, opts),
    });
  }
  if (own) {
    diskCandidates.push({
      kind: "own",
      expiresAt: own.expiresAt,
      refreshToken: own.refreshToken,
      run: () => refreshSunoOwn(own, spec),
    });
  }

  const readKeychainCandidate = async (): Promise<SunoRefreshCandidate | null> => {
    const kc = await keychainRead(spec);
    if (!kc) return null;
    try {
      const parsed = JSON.parse(kc.raw) as Record<string, unknown>;
      const krt = spec.readRefreshToken(parsed);
      if (!krt) return null;
      const kcExp = spec.readExpiresAt ? (spec.readExpiresAt(parsed) ?? -Infinity) : Infinity;
      return {
        kind: "keychain",
        expiresAt: kcExp,
        refreshToken: krt,
        run: (opts) => persistClaudeOrFileRefresh(spec, filePath, parsed, krt, kc, opts),
      };
    } catch {
      return null;
    }
  };

  const newestDiskExp = diskCandidates.reduce((m, c) => Math.max(m, c.expiresAt), -Infinity);
  const diskStillLive = newestDiskExp > Date.now() - SUNO_PROACTIVE_REFRESH_WINDOW_MS;

  const triedTokens = new Set<string>();
  let primaryFailure: RefreshFailure | null = null;
  let ownFailed = false;

  const shouldStopFallback = (failure: RefreshFailure): boolean =>
    isTransientRefreshFailure(failure) ||
    (failure.kind === "http" && failure.status === 429);

  const tryCandidates = async (
    candidates: SunoRefreshCandidate[],
  ): Promise<{ tokens?: RefreshedTokens; stopFallback?: boolean }> => {
    const sorted = [...candidates].sort((a, b) => b.expiresAt - a.expiresAt);
    for (const candidate of sorted) {
      if (triedTokens.has(candidate.refreshToken)) continue;
      triedTokens.add(candidate.refreshToken);
      const attempt = await candidate.run({ forceMirror: ownFailed });
      if (attempt.ok) return { tokens: attempt.tokens };
      if (candidate.kind === "own") ownFailed = true;
      // If a candidate stopped on a transient error (timeout/network/5xx) or
      // rate limit (429), surface THAT failure rather than an earlier dead
      // store's invalid_grant so the caller retries cleanly instead of sitting
      // in a 10-minute permanent-failure backoff.
      if (shouldStopFallback(attempt.failure)) {
        primaryFailure = attempt.failure;
        return { stopFallback: true };
      }
      primaryFailure ??= attempt.failure;
    }
    return {};
  };

  if (diskStillLive) {
    // Normal proactive refresh: avoid touching macOS Keychain at all while
    // disk stores hold an active login. Fall back to Keychain only if every
    // disk token was rejected (e.g. invalid_grant after a fresh Claude re-login).
    const first = await tryCandidates(diskCandidates);
    if (first.tokens) {
      lastFailures.delete(spec.slug);
      return first.tokens;
    }
    if (!first.stopFallback) {
      const kcCandidate = await readKeychainCandidate();
      if (kcCandidate) {
        const second = await tryCandidates([kcCandidate]);
        if (second.tokens) {
          lastFailures.delete(spec.slug);
          return second.tokens;
        }
      }
    }
  } else {
    // Disk tokens are absent or already expired: include Keychain up front so
    // a fresh login in Claude Code Keychain beats an older dead disk token.
    const kcCandidate = await readKeychainCandidate();
    const all = kcCandidate ? [kcCandidate, ...diskCandidates] : diskCandidates;
    const res = await tryCandidates(all);
    if (res.tokens) {
      lastFailures.delete(spec.slug);
      return res.tokens;
    }
  }

  lastFailures.set(
    spec.slug,
    primaryFailure ?? {
      kind: "no_refresh_token",
      message: "no refresh_token available",
      at: Date.now(),
    },
  );
  return null;
}

export async function refreshAndPersist(providerSlug: string): Promise<RefreshedTokens | null> {
  const spec = SPECS.find((s) => s.slug === providerSlug);
  if (!spec) return null;

  lastFailures.delete(providerSlug);

  const filePath = spec.filePath();
  if (!filePath) {
    lastFailures.set(providerSlug, {
      kind: "no_refresh_token",
      message: "credential file not found",
      at: Date.now(),
    });
    return null;
  }

  let raw: Record<string, unknown> | null = null;
  let keychainSource: KeychainEntry | null = null;
  let rt: string | undefined;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf-8")) as Record<string, unknown>;
    rt = raw ? spec.readRefreshToken(raw) : undefined;
  } catch {
    // file missing/unreadable — claude/suno fall back to Keychain / other stores
  }

  // Suno owns a durable mirror + Antigravity store + Claude Code file/Keychain;
  // handle its multi-store selection without blocking on Keychain up front.
  if (spec.slug === "suno") {
    return refreshSuno(spec, filePath, raw, rt);
  }

  // On macOS, Claude Code keeps live OAuth entries in Keychain while an older
  // ~/.claude/.credentials.json may still linger on disk with a stale entry.
  // Check Keychain both when the file lacks a refresh token AND when the spec
  // supplies readExpiresAt so the fresher store always wins (and receives the
  // CAS write-back).
  if (spec.usesClaudeKeychain && (!rt || spec.readExpiresAt)) {
    const kc = await keychainRead(spec);
    if (kc) {
      try {
        const parsed = JSON.parse(kc.raw) as Record<string, unknown>;
        const krt = spec.readRefreshToken(parsed);
        if (krt) {
          const fileExp = raw && spec.readExpiresAt ? (spec.readExpiresAt(raw) ?? -Infinity) : -Infinity;
          const kcExp = spec.readExpiresAt ? (spec.readExpiresAt(parsed) ?? -Infinity) : Infinity;
          if (!rt || kcExp >= fileExp) {
            raw = parsed;
            rt = krt;
            keychainSource = kc;
          }
        }
      } catch {
        /* keychain blob unparseable — keep file source if any */
      }
    }
  }
  if (!raw || !rt) {
    lastFailures.set(providerSlug, {
      kind: "no_refresh_token",
      message: "no refresh_token available",
      at: Date.now(),
    });
    return null;
  }

  const attempt = await persistClaudeOrFileRefresh(spec, filePath, raw, rt, keychainSource);
  if (!attempt.ok) {
    lastFailures.set(providerSlug, attempt.failure);
    return null;
  }
  lastFailures.delete(providerSlug);
  return attempt.tokens;
}
