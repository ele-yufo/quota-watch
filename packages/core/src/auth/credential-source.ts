/**
 * credential-source.ts — read tokens from CLI credential files on disk.
 *
 * Anthropic/OpenAI don't issue OAuth client_ids to third parties, so we can't
 * run our own OAuth flow for claude/codex. Instead we reuse the tokens the
 * official CLIs (Claude Code, Codex) already logged in and refresh on disk.
 * The TokenManager layers proactive refresh on top of this.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { join } from "node:path";

export type TokenSource =
  | "claude-cli"
  | "codex-cli"
  | "grok-cli"
  | "libtv-cli"
  | "suno-mcp";

export interface ResolvedTokens {
  accessToken: string;
  refreshToken?: string;
  /** epoch ms, undefined if unknown */
  expiresAt?: number;
  /** where it came from, for UI display */
  source: TokenSource;
  /** provider-specific extras merged into credentials (e.g. projectId, email) */
  extra?: Record<string, string>;
}

// mtime cache — only re-parse when the file actually changed
const cache = new Map<string, { mtime: number; tokens: ResolvedTokens | null }>();

function readWithCache(
  path: string,
  parse: (raw: string) => ResolvedTokens | null,
): ResolvedTokens | null {
  if (!existsSync(path)) return null;
  let mtime: number;
  try {
    mtime = statSync(path).mtimeMs;
  } catch {
    return null;
  }
  const cached = cache.get(path);
  if (cached && cached.mtime === mtime) return cached.tokens;
  let tokens: ResolvedTokens | null = null;
  try {
    tokens = parse(readFileSync(path, "utf-8"));
  } catch {
    tokens = null;
  }
  cache.set(path, { mtime, tokens });
  return tokens;
}

/** Claude Code's ~/.claude/.credentials.json — { claudeAiOauth: {accessToken,refreshToken,expiresAt} } */
export function readClaudeCliCredentials(): ResolvedTokens | null {
  const path = join(homedir(), ".claude", ".credentials.json");
  return readWithCache(path, parseClaudeOAuthJson) ?? readClaudeKeychainCredentials();
}

function parseClaudeOAuthJson(raw: string): ResolvedTokens | null {
  const d = JSON.parse(raw) as Record<string, unknown>;
  const oauth = (d.claudeAiOauth ?? d) as Record<string, unknown>;
  const accessToken = oauth.accessToken;
  if (typeof accessToken !== "string" || !accessToken) return null;
  return {
    accessToken,
    refreshToken:
      typeof oauth.refreshToken === "string" ? oauth.refreshToken : undefined,
    expiresAt:
      typeof oauth.expiresAt === "number" ? oauth.expiresAt : undefined,
    source: "claude-cli",
  };
}

/**
 * macOS fallback: Claude Code stores its OAuth blob in the login Keychain
 * (service "Claude Code-credentials") instead of the credentials file. The
 * payload is the same JSON shape. Without this, a Mac user who is fully
 * logged in reads as not_configured and the scheduler falls back to stale
 * DB credentials.
 *
 * Newer Claude Code versions suffix the service name with a per-install
 * hash ("Claude Code-credentials-<hex>", observed live 2026-10 while the
 * legacy entry had been reduced to mcpOAuth plugin state). Probe the exact
 * legacy name first, then every suffixed variant discoverable in the
 * keychain; the winner is the first entry that actually holds a
 * claudeAiOauth accessToken — suffixed entries can exist with only MCP
 * plugin state too, which must not shadow a real token.
 *
 * First read from a new binary triggers a one-time macOS keychain consent
 * prompt; `security` blocks on it, so a timeout is mandatory — under launchd
 * there may be nobody to click "Allow".
 */
let keychainCache: { tokens: ResolvedTokens | null; readAt: number } | null = null;
let keychainCacheGen = 0;
let claudeKeychainInFlight: Promise<ResolvedTokens | null> | null = null;
// Success re-reads every 60s so token rotation is picked up quickly; failures
// back off 5min — a blocked `security` call stalls the daemon's event loop
// for up to its 5s timeout, so an uncached retry on every 10-60s poll would
// keep freezing it. It used to be 30min, which turned one slow read into half
// an hour of "No OAuth token configured" on a machine that was logged in the
// whole time (observed live 2026-11-23, 19:49 → 20:23).
const KEYCHAIN_OK_MS = 60_000;
const KEYCHAIN_FAIL_MS = 5 * 60_000;

let lastKeychainError: string | null = null;

/**
 * Why the most recent keychain read came back empty, trimmed for display —
 * null when it succeeded. Surfaced in Claude's not_configured error so a
 * locked or slow keychain is never reported as a missing login.
 */
export function claudeKeychainReadError(): string | null {
  return lastKeychainError;
}

/**
 * Forget the cached keychain read. Called after a refresh wrote new tokens to
 * the item: the cache would otherwise hand out the replaced token for up to a
 * minute, and the poll after the refresh would take a 401 for it.
 */
export function invalidateClaudeKeychainCache(): void {
  keychainCacheGen += 1;
  keychainCache = null;
  claudeKeychainInFlight = null;
}

function execSecurityAsync(
  args: string[],
  opts: { timeout: number; maxBuffer?: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "security",
      args,
      { encoding: "utf-8", ...opts },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as Error & { stderr?: string; killed?: boolean; signal?: string | null };
          const stderrText = typeof stderr === "string" ? stderr.trim() : "";
          if (e.killed && !stderrText) {
            reject(new Error(`keychain read timed out after ${opts.timeout}ms`));
            return;
          }
          if (stderrText && !e.stderr) {
            e.stderr = stderrText;
          }
          reject(e);
          return;
        }
        resolve(typeof stdout === "string" ? stdout : String(stdout));
      },
    );
  });
}

/** `security` failures open with the whole command line; keep the line that says why. */
export function describeKeychainError(err: unknown): string {
  if (err instanceof Error) {
    const e = err as Error & { stderr?: unknown; killed?: boolean; signal?: string | null };
    const stderr = typeof e.stderr === "string" ? e.stderr.trim() : "";
    if (e.killed && !stderr) {
      return `keychain read timed out (${e.signal ?? "killed"})`;
    }
  }
  const text =
    err instanceof Error
      ? String((err as { stderr?: unknown }).stderr || err.message)
      : String(err);
  const why = text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("Command failed:"));
  return (why ?? text).slice(0, 200);
}

const KEYCHAIN_SERVICE_PREFIX = "Claude Code-credentials";

/** Extract credential service names from `security dump-keychain` output —
 *  pure so tests can pin the matching (exact legacy name first, then hash
 *  suffixes in dump order). */
export function parseKeychainServiceNames(dump: string): string[] {
  const names = [KEYCHAIN_SERVICE_PREFIX];
  const re = /"svce"<blob>="(Claude Code-credentials-[^"]+)"/g;
  for (const m of dump.matchAll(re)) {
    if (!names.includes(m[1]!)) names.push(m[1]!);
  }
  return names;
}

/** Probe keychain services for the first one holding a real OAuth blob.
 *  Injected `readSecret` keeps this pure-testable (the live one shells out
 *  to `security find-generic-password -s <name> -w` and throws on failure).
 *  An mcpOAuth-only entry parses to null and must not shadow a real token. */
export function probeKeychainServices(
  services: string[],
  readSecret: (service: string) => string,
): ResolvedTokens | null {
  for (const service of services) {
    try {
      const parsed = parseClaudeOAuthJson(readSecret(service).trim());
      if (parsed?.accessToken) return parsed;
    } catch {
      // entry unreadable (missing, or consent prompt blocked) — try the next
    }
  }
  return null;
}

export function claudeKeychainServiceNames(): string[] {
  try {
    const dump = execFileSync("security", ["dump-keychain"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      // a full dump of a large login keychain can exceed execFile's 1MiB
      // default and kill the call — losing every suffixed candidate
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return parseKeychainServiceNames(dump);
  } catch {
    return [KEYCHAIN_SERVICE_PREFIX];
  }
}

export async function claudeKeychainServiceNamesAsync(): Promise<string[]> {
  try {
    const dump = await execSecurityAsync(["dump-keychain"], {
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return parseKeychainServiceNames(dump);
  } catch {
    return [KEYCHAIN_SERVICE_PREFIX];
  }
}

function readClaudeKeychainCredentials(): ResolvedTokens | null {
  if (platform() !== "darwin") return null;
  if (keychainCache) {
    const ttl = keychainCache.tokens ? KEYCHAIN_OK_MS : KEYCHAIN_FAIL_MS;
    if (Date.now() - keychainCache.readAt < ttl) return keychainCache.tokens;
  }
  // A fresh read starts with a clean slate: an earlier read's reason (a
  // timeout while the screen was locked) must not outlive it — on a machine
  // that has never logged in, the real reason is that there is no token.
  lastKeychainError = null;
  // stderr is piped only so a failure can say why (it is never logged raw);
  // stdout is the secret and goes nowhere but the parser.
  const readSecret = (service: string, extra: string[] = []) => {
    try {
      return execFileSync("security", ["find-generic-password", ...extra, "-s", service, "-w"], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5000,
      });
    } catch (err) {
      lastKeychainError = describeKeychainError(err);
      throw err;
    }
  };
  // Claude Code (2.1.325 binary) writes its OAuth entry with account = the
  // local username, but several items can share the service name: a decoy
  // without claudeAiOauth (observed live: account "unknown" holding only
  // mcpOAuth) makes the account-less lookup return the wrong item, and the
  // provider reads as not_configured while the CLI itself keeps working.
  // Probe account-scoped first, then the account-less legacy name, then the
  // suffixed variants. Cheap paths run before dump-keychain; the expensive
  // enumerate-and-probe only runs while credentials are missing, and its
  // worst-case event-loop stall is bounded by the 30min failure cache.
  const username = userInfo().username;
  let tokens = probeKeychainServices([KEYCHAIN_SERVICE_PREFIX], (service) =>
    readSecret(service, ["-a", username]),
  );
  if (!tokens) {
    tokens = probeKeychainServices(
      [KEYCHAIN_SERVICE_PREFIX],
      (service) => readSecret(service),
    );
  }
  if (!tokens) {
    const suffixed = claudeKeychainServiceNames().slice(1);
    tokens = probeKeychainServices(suffixed, (service) =>
      readSecret(service, ["-a", username]),
    );
    if (!tokens) {
      tokens = probeKeychainServices(suffixed, (service) => readSecret(service));
    }
  }
  keychainCache = { tokens, readAt: Date.now() };
  if (tokens) lastKeychainError = null;
  return tokens;
}

async function readClaudeKeychainCredentialsAsync(): Promise<ResolvedTokens | null> {
  if (platform() !== "darwin") return null;
  if (keychainCache) {
    const ttl = keychainCache.tokens ? KEYCHAIN_OK_MS : KEYCHAIN_FAIL_MS;
    if (Date.now() - keychainCache.readAt < ttl) return keychainCache.tokens;
  }
  if (claudeKeychainInFlight) return claudeKeychainInFlight;
  const gen = keychainCacheGen;
  const run = (async (): Promise<ResolvedTokens | null> => {
    if (gen === keychainCacheGen) lastKeychainError = null;
    const readSecret = async (service: string, extra: string[] = []): Promise<string> => {
      try {
        return await execSecurityAsync(
          ["find-generic-password", ...extra, "-s", service, "-w"],
          { timeout: 5000 },
        );
      } catch (err) {
        if (gen === keychainCacheGen) {
          lastKeychainError = describeKeychainError(err);
        }
        throw err;
      }
    };
    const probeAsync = async (
      services: string[],
      reader: (service: string) => Promise<string>,
    ): Promise<ResolvedTokens | null> => {
      for (const service of services) {
        try {
          const parsed = parseClaudeOAuthJson((await reader(service)).trim());
          if (parsed?.accessToken) return parsed;
        } catch {
          // entry unreadable — try next
        }
      }
      return null;
    };
    const username = userInfo().username;
    let tokens = await probeAsync([KEYCHAIN_SERVICE_PREFIX], (service) =>
      readSecret(service, ["-a", username]),
    );
    if (!tokens) {
      tokens = await probeAsync([KEYCHAIN_SERVICE_PREFIX], (service) =>
        readSecret(service),
      );
    }
    if (!tokens) {
      const suffixed = (await claudeKeychainServiceNamesAsync()).slice(1);
      tokens = await probeAsync(suffixed, (service) =>
        readSecret(service, ["-a", username]),
      );
      if (!tokens) {
        tokens = await probeAsync(suffixed, (service) => readSecret(service));
      }
    }
    if (gen === keychainCacheGen) {
      keychainCache = { tokens, readAt: Date.now() };
      if (tokens) lastKeychainError = null;
    }
    return tokens;
  })();
  claudeKeychainInFlight = run;
  try {
    return await run;
  } finally {
    if (claudeKeychainInFlight === run) claudeKeychainInFlight = null;
  }
}

/** Async counterpart of readClaudeCliCredentials — never blocks the event loop
 *  when macOS Keychain stalls. */
export async function readClaudeCliCredentialsAsync(): Promise<ResolvedTokens | null> {
  const path = join(homedir(), ".claude", ".credentials.json");
  return readWithCache(path, parseClaudeOAuthJson) ?? (await readClaudeKeychainCredentialsAsync());
}

/** Codex CLI's ~/.codex/auth.json — { tokens: {access_token, refresh_token, id_token, account_id} } */
export function readCodexCliCredentials(): ResolvedTokens | null {
  const path = join(homedir(), ".codex", "auth.json");
  return readWithCache(path, (raw) => {
    const d = JSON.parse(raw) as Record<string, unknown>;
    const t = (d.tokens ?? d) as Record<string, unknown>;
    const accessToken = (t.access_token ?? t.accessToken) as unknown;
    if (typeof accessToken !== "string" || !accessToken) return null;
    const refreshToken = (t.refresh_token ?? t.refreshToken) as unknown;
    // codex auth.json has no top-level expiry; JWT exp decodable downstream if needed
    return {
      accessToken,
      refreshToken: typeof refreshToken === "string" ? refreshToken : undefined,
      expiresAt: decodeJwtExp(accessToken),
      source: "codex-cli",
    };
  });
}

// ── Grok (xAI OAuth token stores) ──────────────────────────────────────

/**
 * Newest xAI credential file among the two known stores:
 *   ~/.cli-proxy-api/xai-<email>.json — cliproxyapi's store (refreshed by its
 *     daemon; usually the freshest when cliproxyapi is in use)
 *   ~/.grok/auth.json — the official Grok CLI's store (`grok login`)
 * Newest mtime wins; a stale store (CLI not used in months) never beats the
 * live one. Multi-account note: with several cliproxyapi xAI accounts the
 * newest file wins — snapshots then follow whichever account refreshed last.
 */
export function grokTokensPath(): string | null {
  const candidates: string[] = [join(homedir(), ".grok", "auth.json")];
  try {
    for (const entry of readdirSync(join(homedir(), ".cli-proxy-api"))) {
      if (entry.startsWith("xai-") && entry.endsWith(".json")) {
        candidates.push(join(homedir(), ".cli-proxy-api", entry));
      }
    }
  } catch {
    // no cliproxyapi store — the official CLI file may still exist
  }
  let best: { path: string; mtime: number } | null = null;
  for (const candidate of candidates) {
    try {
      const mtime = statSync(candidate).mtimeMs;
      if (!best || mtime > best.mtime) best = { path: candidate, mtime };
    } catch {
      // missing/unreadable — skip
    }
  }
  return best?.path ?? null;
}

function parseGrokCliProxyStore(d: Record<string, unknown>): ResolvedTokens | null {
  // ~/.cli-proxy-api/xai-<email>.json — `expired` is an ISO timestamp
  const accessToken = d.access_token;
  if (typeof accessToken !== "string" || !accessToken) return null;
  const expiredIso = typeof d.expired === "string" ? Date.parse(d.expired) : NaN;
  const extra: Record<string, string> = {};
  if (typeof d.email === "string") extra.email = d.email;
  if (typeof d.sub === "string") extra.userId = d.sub;
  return {
    accessToken,
    refreshToken: typeof d.refresh_token === "string" ? d.refresh_token : undefined,
    expiresAt: Number.isFinite(expiredIso) ? expiredIso : decodeJwtExp(accessToken),
    source: "grok-cli",
    extra,
  };
}

function parseGrokOfficialStore(d: Record<string, unknown>): ResolvedTokens | null {
  // ~/.grok/auth.json — keyed by "<oidc_issuer>::<client_id>"; the access
  // token lives in the entry's `key` field (a JWT), expiry in `expires_at`.
  for (const [k, v] of Object.entries(d)) {
    if (!k.startsWith("https://auth.x.ai") || typeof v !== "object" || v === null) continue;
    const entry = v as Record<string, unknown>;
    const accessToken = entry.key;
    if (typeof accessToken !== "string" || !accessToken) continue;
    const expiresIso = typeof entry.expires_at === "string" ? Date.parse(entry.expires_at) : NaN;
    const extra: Record<string, string> = {};
    if (typeof entry.email === "string") extra.email = entry.email;
    if (typeof entry.user_id === "string") extra.userId = entry.user_id;
    return {
      accessToken,
      refreshToken: typeof entry.refresh_token === "string" ? entry.refresh_token : undefined,
      expiresAt: Number.isFinite(expiresIso) ? expiresIso : decodeJwtExp(accessToken),
      source: "grok-cli",
      extra,
    };
  }
  return null;
}

/** Read the newest xAI token store (either layout). null if unavailable. */
export function readGrokCliCredentials(): ResolvedTokens | null {
  const path = grokTokensPath();
  if (!path) return null;
  return readWithCache(path, (raw) => {
    const d = JSON.parse(raw) as Record<string, unknown>;
    return parseGrokCliProxyStore(d) ?? parseGrokOfficialStore(d);
  });
}

// ── LibTV (official libtv CLI credential store) ────────────────────────

/** Credential file of the official libtv CLI — honors its LIBTV_CONFIG_DIR override. */
export function libtvCredentialsPath(): string {
  const baseDir = process.env.LIBTV_CONFIG_DIR?.trim() || join(homedir(), ".libtv");
  return join(baseDir, "credentials.json");
}

/**
 * libtv's ~/.libtv/credentials.json — {usertoken, useruuid, webid, savedAt},
 * written by `libtv login`. The CLI sends usertoken as the `token` header on
 * every API call (webid alongside; the server accepts a request without it),
 * so quota-watch reuses the pair for the member endpoints the CLI itself
 * never exposes. LIBTV_TOKEN in the environment wins over the file — the
 * CLI's own precedence.
 */
export function readLibtvCliCredentials(): ResolvedTokens | null {
  const fromFile = readWithCache(libtvCredentialsPath(), (raw) => {
    const d = JSON.parse(raw) as Record<string, unknown>;
    const accessToken = d.usertoken;
    if (typeof accessToken !== "string" || !accessToken) return null;
    const extra: Record<string, string> = {};
    if (typeof d.webid === "string" && d.webid) extra.webid = d.webid;
    return { accessToken, source: "libtv-cli", extra };
  });
  const envToken = process.env.LIBTV_TOKEN?.trim();
  if (!envToken) return fromFile;
  return { accessToken: envToken, source: "libtv-cli", extra: fromFile?.extra };
}

/** Expiry written in either epoch ms (Claude Code) or an ISO timestamp /
 *  epoch-seconds field (Antigravity's `expiry`). */
function sunoExpiryMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value > 1e9 ? value * 1000 : undefined;
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

/** Antigravity's MCP OAuth token store (`mcp_oauth_tokens.json`). */
export function sunoAntigravityTokensPath(): string {
  return join(homedir(), ".gemini", "antigravity-cli", "mcp_oauth_tokens.json");
}

/** quota-watch's own durable Suno OAuth token store — independent of the
 *  external CLI/Keychain entries that can be overwritten or cleared. */
export function sunoOwnTokensPath(): string {
  return join(homedir(), ".quota-watch", "suno-oauth.json");
}

/** Parse quota-watch's own Suno token JSON (written by refreshAndPersist). */
export function parseSunoOwnTokens(raw: string): ResolvedTokens | null {
  const d = JSON.parse(raw) as Record<string, unknown>;
  const accessToken = d.accessToken ?? d.access_token;
  if (typeof accessToken !== "string" || !accessToken) return null;
  const refreshToken = d.refreshToken ?? d.refresh_token;
  const rawExpiry = d.expiresAt ?? d.expires_at ?? d.expiry;
  const expiresAt = sunoExpiryMs(rawExpiry) ?? decodeJwtExp(accessToken);
  const extra: Record<string, string> = {};
  const clientId = d.clientId ?? d.client_id;
  if (typeof clientId === "string" && clientId) extra.clientId = clientId;
  const serverUrl = d.serverUrl ?? d.server_url;
  if (typeof serverUrl === "string" && serverUrl) extra.serverUrl = serverUrl;
  return {
    accessToken,
    refreshToken: typeof refreshToken === "string" && refreshToken ? refreshToken : undefined,
    expiresAt,
    source: "suno-mcp",
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
}

/**
 * Parse a Claude Code credentials JSON blob (`~/.claude/.credentials.json` or
 * macOS Keychain `Claude Code-credentials`) for its Suno MCP OAuth entry
 * (`mcpOAuth["suno|..."]`). Also accepts Antigravity's `mcp_oauth_tokens.json`
 * keyed by `https://api.suno.com/mcp`: its flat legacy shape and the current
 * nested `{ token: { access_token, refresh_token, expiry }, client_id, token_url }`
 * entry (verified live 2026-12-18).
 */
export function parseSunoMcpOAuthJson(raw: string): ResolvedTokens | null {
  const d = JSON.parse(raw) as Record<string, unknown>;
  const mcpOAuth = d.mcpOAuth;
  if (mcpOAuth && typeof mcpOAuth === "object") {
    for (const [k, v] of Object.entries(mcpOAuth as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const entry = v as Record<string, unknown>;
      const serverName = typeof entry.serverName === "string" ? entry.serverName : "";
      const serverUrl = typeof entry.serverUrl === "string" ? entry.serverUrl : "";
      const isSuno =
        serverName.toLowerCase() === "suno" ||
        serverUrl.includes("api.suno.com/mcp") ||
        k.toLowerCase().startsWith("suno|");
      if (!isSuno) continue;
      const accessToken = entry.accessToken;
      if (typeof accessToken !== "string" || !accessToken) continue;
      const extra: Record<string, string> = {};
      if (typeof entry.clientId === "string" && entry.clientId) extra.clientId = entry.clientId;
      if (serverUrl) extra.serverUrl = serverUrl;
      return {
        accessToken,
        refreshToken:
          typeof entry.refreshToken === "string" && entry.refreshToken
            ? entry.refreshToken
            : undefined,
        expiresAt:
          typeof entry.expiresAt === "number"
            ? entry.expiresAt
            : decodeJwtExp(accessToken),
        source: "suno-mcp",
        extra,
      };
    }
  }
  // Antigravity fallback: ~/.gemini/antigravity-cli/mcp_oauth_tokens.json keyed by URL
  for (const [k, v] of Object.entries(d)) {
    if (!k.includes("api.suno.com/mcp") || !v || typeof v !== "object") continue;
    const entry = v as Record<string, unknown>;
    // Current Antigravity nests the OAuth fields under `token`; older builds
    // wrote access_token/refresh_token/expires_at flat on the entry.
    const nested =
      entry.token && typeof entry.token === "object"
        ? (entry.token as Record<string, unknown>)
        : null;
    const src = nested ?? entry;
    const accessToken = src.accessToken ?? src.access_token;
    if (typeof accessToken !== "string" || !accessToken) continue;
    const refreshToken = src.refreshToken ?? src.refresh_token;
    const expiresAt = sunoExpiryMs(src.expiresAt ?? src.expires_at ?? src.expiry);
    const extra: Record<string, string> = {};
    const clientId = entry.clientId ?? entry.client_id;
    if (typeof clientId === "string" && clientId) {
      extra.clientId = clientId;
      extra.serverUrl = k;
    }
    return {
      accessToken,
      refreshToken: typeof refreshToken === "string" && refreshToken ? refreshToken : undefined,
      expiresAt: expiresAt ?? decodeJwtExp(accessToken),
      source: "suno-mcp",
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    };
  }
  return null;
}

/** Proactive refresh lead time for Suno MCP tokens (15-min access token TTL).
 *  Shared between suno.ts and the credential reader so Keychain probing is
 *  skipped whenever quota-watch's own durable store already holds a live token. */
export const SUNO_PROACTIVE_REFRESH_WINDOW_MS = 120_000;

let sunoKeychainCache: { tokens: ResolvedTokens | null; readAt: number } | null = null;
let sunoKeychainCacheGen = 0;
let sunoKeychainInFlight: Promise<ResolvedTokens | null> | null = null;

/** Forget cached Suno MCP keychain read after a refresh wrote new tokens. */
export function invalidateSunoKeychainCache(): void {
  sunoKeychainCacheGen += 1;
  sunoKeychainCache = null;
  sunoKeychainInFlight = null;
}

function readSunoKeychainCredentials(): ResolvedTokens | null {
  if (platform() !== "darwin") return null;
  if (sunoKeychainCache) {
    const ttl = sunoKeychainCache.tokens ? KEYCHAIN_OK_MS : KEYCHAIN_FAIL_MS;
    if (Date.now() - sunoKeychainCache.readAt < ttl) return sunoKeychainCache.tokens;
  }
  const readSecret = (service: string, extra: string[] = []) =>
    execFileSync("security", ["find-generic-password", ...extra, "-s", service, "-w"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    });
  const probe = (services: string[], reader: (service: string) => string): ResolvedTokens | null => {
    for (const service of services) {
      try {
        const parsed = parseSunoMcpOAuthJson(reader(service).trim());
        if (parsed?.accessToken) return parsed;
      } catch {
        // entry missing or lacks suno mcpOAuth — try next
      }
    }
    return null;
  };
  const username = userInfo().username;
  let tokens = probe([KEYCHAIN_SERVICE_PREFIX], (s) => readSecret(s, ["-a", username]));
  if (!tokens) {
    tokens = probe([KEYCHAIN_SERVICE_PREFIX], (s) => readSecret(s));
  }
  if (!tokens) {
    const suffixed = claudeKeychainServiceNames().slice(1);
    tokens = probe(suffixed, (s) => readSecret(s, ["-a", username]));
    if (!tokens) {
      tokens = probe(suffixed, (s) => readSecret(s));
    }
  }
  sunoKeychainCache = { tokens, readAt: Date.now() };
  return tokens;
}

async function readSunoKeychainCredentialsAsync(): Promise<ResolvedTokens | null> {
  if (platform() !== "darwin") return null;
  if (sunoKeychainCache) {
    const ttl = sunoKeychainCache.tokens ? KEYCHAIN_OK_MS : KEYCHAIN_FAIL_MS;
    if (Date.now() - sunoKeychainCache.readAt < ttl) return sunoKeychainCache.tokens;
  }
  if (sunoKeychainInFlight) return sunoKeychainInFlight;
  const gen = sunoKeychainCacheGen;
  const run = (async (): Promise<ResolvedTokens | null> => {
    const readSecret = (service: string, extra: string[] = []) =>
      execSecurityAsync(["find-generic-password", ...extra, "-s", service, "-w"], {
        timeout: 5000,
      });
    const probeAsync = async (
      services: string[],
      reader: (service: string) => Promise<string>,
    ): Promise<ResolvedTokens | null> => {
      for (const service of services) {
        try {
          const parsed = parseSunoMcpOAuthJson((await reader(service)).trim());
          if (parsed?.accessToken) return parsed;
        } catch {
          // entry missing or lacks suno mcpOAuth — try next
        }
      }
      return null;
    };
    const username = userInfo().username;
    let tokens = await probeAsync([KEYCHAIN_SERVICE_PREFIX], (s) =>
      readSecret(s, ["-a", username]),
    );
    if (!tokens) {
      tokens = await probeAsync([KEYCHAIN_SERVICE_PREFIX], (s) => readSecret(s));
    }
    if (!tokens) {
      const suffixed = (await claudeKeychainServiceNamesAsync()).slice(1);
      tokens = await probeAsync(suffixed, (s) => readSecret(s, ["-a", username]));
      if (!tokens) {
        tokens = await probeAsync(suffixed, (s) => readSecret(s));
      }
    }
    if (gen === sunoKeychainCacheGen) {
      sunoKeychainCache = { tokens, readAt: Date.now() };
    }
    return tokens;
  })();
  sunoKeychainInFlight = run;
  try {
    return await run;
  } finally {
    if (sunoKeychainInFlight === run) sunoKeychainInFlight = null;
  }
}

/** Pick the freshest credential among multiple stores (highest expiresAt wins;
 *  ties preserve caller order so macOS Keychain beats a stale file on darwin). */
export function pickFreshestTokens(
  candidates: Array<ResolvedTokens | null | undefined>,
): ResolvedTokens | null {
  let best: ResolvedTokens | null = null;
  for (const c of candidates) {
    if (!c?.accessToken) continue;
    if (!best) {
      best = c;
      continue;
    }
    const cExp = c.expiresAt ?? -Infinity;
    const bExp = best.expiresAt ?? -Infinity;
    if (cExp > bExp) best = c;
  }
  return best;
}

function readSunoDiskCredentials(): [
  ResolvedTokens | null,
  ResolvedTokens | null,
  ResolvedTokens | null,
] {
  const fromOwn = readWithCache(sunoOwnTokensPath(), parseSunoOwnTokens);
  let fromClaudeFile: ResolvedTokens | null = null;
  const claudeFile = join(homedir(), ".claude", ".credentials.json");
  if (existsSync(claudeFile)) {
    try {
      fromClaudeFile = parseSunoMcpOAuthJson(readFileSync(claudeFile, "utf-8"));
    } catch {
      // unreadable file — ignore
    }
  }
  const agyFile = sunoAntigravityTokensPath();
  const fromAgyFile = readWithCache(agyFile, parseSunoMcpOAuthJson);
  return [fromOwn, fromClaudeFile, fromAgyFile];
}

function isSunoDiskTokenUnexpired(bestDisk: ResolvedTokens | null): boolean {
  return bestDisk?.expiresAt !== undefined && bestDisk.expiresAt > Date.now();
}

/** Suno MCP OAuth token from quota-watch's own store, macOS Keychain (Claude Code),
 *  ~/.claude/.credentials.json, or Antigravity (~/.gemini/antigravity-cli/mcp_oauth_tokens.json).
 *  Skips Keychain probing while any disk store already holds an unexpired token
 *  (including inside the proactive refresh lead window); once expired or absent,
 *  compares expiresAt across all stores including Keychain so a fresh re-login wins. */
export function readSunoMcpCredentials(): ResolvedTokens | null {
  const [fromOwn, fromClaudeFile, fromAgyFile] = readSunoDiskCredentials();
  const bestDisk = pickFreshestTokens([fromOwn, fromClaudeFile, fromAgyFile]);
  if (isSunoDiskTokenUnexpired(bestDisk)) {
    return bestDisk;
  }
  const fromKeychain = readSunoKeychainCredentials();
  return pickFreshestTokens([fromOwn, fromKeychain, fromClaudeFile, fromAgyFile]);
}

/** Async counterpart of readSunoMcpCredentials — never blocks the event loop
 *  when macOS Keychain stalls. */
export async function readSunoMcpCredentialsAsync(): Promise<ResolvedTokens | null> {
  const [fromOwn, fromClaudeFile, fromAgyFile] = readSunoDiskCredentials();
  const bestDisk = pickFreshestTokens([fromOwn, fromClaudeFile, fromAgyFile]);
  if (isSunoDiskTokenUnexpired(bestDisk)) {
    return bestDisk;
  }
  const fromKeychain = await readSunoKeychainCredentialsAsync();
  return pickFreshestTokens([fromOwn, fromKeychain, fromClaudeFile, fromAgyFile]);
}

/** Resolve latest tokens for a provider slug from its CLI file. null if unavailable. */
export function resolveCliTokens(providerSlug: string): ResolvedTokens | null {
  switch (providerSlug) {
    case "claude":
      return readClaudeCliCredentials();
    case "codex":
      return readCodexCliCredentials();
    case "grok":
      return readGrokCliCredentials();
    case "libtv":
      return readLibtvCliCredentials();
    case "suno":
      return readSunoMcpCredentials();
    default:
      return null;
  }
}

/** Async counterpart of resolveCliTokens — uses non-blocking Keychain reads for
 *  macOS providers (claude, suno) so daemon polling never freezes the event loop. */
export async function resolveCliTokensAsync(providerSlug: string): Promise<ResolvedTokens | null> {
  switch (providerSlug) {
    case "claude":
      return readClaudeCliCredentialsAsync();
    case "suno":
      return readSunoMcpCredentialsAsync();
    default:
      return resolveCliTokens(providerSlug);
  }
}

/** Best-effort decode of a JWT's `exp` (ms). Returns undefined if not a JWT / no exp. */
function decodeJwtExp(token: string): number | undefined {
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1]!, "base64url").toString("utf-8"),
    ) as { exp?: unknown };
    return typeof payload.exp === "number" ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}
