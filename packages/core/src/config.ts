/**
 * config.ts — app-level configuration (~/.quota-watch/config.json).
 *
 * Poll cadence + daemon API binding live here so users can tune them without
 * touching code. Missing file or fields fall back to defaults; a corrupt file
 * is treated as absent (never crashes the daemon).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";

export interface PollConfig {
  /** cadence while usage is moving */
  fastMs: number;
  /** default cadence */
  baseMs: number;
  /** cadence after several unchanged polls */
  idleMs: number;
}

export interface ApiConfig {
  /** 127.0.0.1 = local only; 0.0.0.0 exposes to the LAN (token auth required) */
  host: string;
  port: number;
  /**
   * Bearer token required for non-loopback clients. Auto-generated the first
   * time the config is saved with a non-loopback host. null = loopback-only.
   */
  token: string | null;
}

/**
 * Quota windows to keep off every surface, by provider slug → exact window
 * names, e.g. { antigravity: ["Claude+GPT (5h)", "Claude+GPT (weekly)"] }.
 * Display only: the daemon keeps polling and storing a hidden window, so
 * lifting the rule brings it back with its history intact.
 */
export type HiddenWindows = Record<string, string[]>;

export interface AppConfig {
  poll: PollConfig;
  api: ApiConfig;
  /** absent = nothing is hidden */
  hiddenWindows?: HiddenWindows;
}

export const DEFAULT_APP_CONFIG: AppConfig = {
  poll: {
    fastMs: 10_000,
    baseMs: 15_000,
    idleMs: 60_000,
  },
  api: {
    host: "127.0.0.1",
    port: 3737,
    token: null,
  },
};

export function defaultConfigPath(): string {
  return join(homedir(), ".quota-watch", "config.json");
}

/** Directory holding the daemon's TLS material (CA + server cert + key). */
export function defaultCertsDir(): string {
  return join(homedir(), ".quota-watch", "certs");
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Keep only slug → list-of-names entries. A malformed entry must never read
 * as a rule: hiding nothing is the failure mode, never "hide by accident".
 */
function hiddenWindowsOr(value: unknown): HiddenWindows | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out: HiddenWindows = {};
  for (const [slug, names] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(names)) continue;
    const list = names.map((n) => (typeof n === "string" ? n.trim() : "")).filter(Boolean);
    if (list.length > 0) out[slug] = list;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function loadAppConfig(path: string = defaultConfigPath()): AppConfig {
  let raw: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    } catch {
      raw = {};
    }
  }
  const poll = (raw.poll ?? {}) as Record<string, unknown>;
  const api = (raw.api ?? {}) as Record<string, unknown>;
  const hiddenWindows = hiddenWindowsOr(raw.hiddenWindows);
  return {
    poll: {
      fastMs: numberOr(poll.fastMs, DEFAULT_APP_CONFIG.poll.fastMs),
      baseMs: numberOr(poll.baseMs, DEFAULT_APP_CONFIG.poll.baseMs),
      idleMs: numberOr(poll.idleMs, DEFAULT_APP_CONFIG.poll.idleMs),
    },
    api: {
      host: typeof api.host === "string" && api.host ? api.host : DEFAULT_APP_CONFIG.api.host,
      port: numberOr(api.port, DEFAULT_APP_CONFIG.api.port),
      token: typeof api.token === "string" && api.token ? api.token : null,
    },
    // Only present when set, so an untouched config still equals the defaults.
    ...(hiddenWindows ? { hiddenWindows } : {}),
  };
}

export function saveAppConfig(config: AppConfig, path: string = defaultConfigPath()): void {
  const dir = dirname(path);
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  // Atomic: config.json holds the API token — a crash mid-write leaving a
  // truncated file would lock every client out on next boot.
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

/**
 * Ensure an API token exists when binding beyond loopback; persists the
 * generated token so clients keep working across daemon restarts.
 */
export function ensureApiToken(config: AppConfig, path: string = defaultConfigPath()): AppConfig {
  if (isLoopbackHost(config.api.host) || config.api.token) return config;
  const next: AppConfig = {
    ...config,
    api: { ...config.api, token: randomBytes(16).toString("hex") },
  };
  saveAppConfig(next, path);
  return next;
}
