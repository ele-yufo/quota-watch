/**
 * token-manager.ts — credential resolution + refresh orchestration.
 *
 * fetchWithRefresh: resolve freshest token (from official CLI file for
 * claude/codex), fetch quota; on auth_expired, proactively refresh via the
 * provider's token endpoint and retry once. A per-provider mutex serializes
 * concurrent calls so the refresh_token rotation (codex rotates every refresh)
 * isn't raced by pollNow + timer firing together.
 */
import type { ProviderConfig, ProviderQuota } from "../types.js";
import {
  resolveCliTokens,
  resolveCliTokensAsync,
  type ResolvedTokens,
} from "./credential-source.js";
import {
  isTransientRefreshFailure,
  lastRefreshFailure,
  refreshAndPersist,
} from "./refresh.js";
import { getProviderAuthMeta } from "./provider-meta.js";
import { readShellEnvVar } from "./shell-env.js";

function applyResolvedCredentials(
  config: ProviderConfig,
  cli: ResolvedTokens | null,
  opts: { siblingApiKeys?: string[] } = {},
): ProviderConfig {
  // tokenExpiresAt rides along for adapters that need to tell an expired login
  // from an endpoint refusing a valid one (claude.ts). Never persisted: this
  // object exists for one fetch.
  let credentials: ProviderConfig["credentials"] = cli
    ? {
        ...config.credentials,
        ...cli.extra,
        token: cli.accessToken,
        refreshToken: cli.refreshToken ?? config.credentials.refreshToken,
        ...(typeof cli.expiresAt === "number" ? { tokenExpiresAt: String(cli.expiresAt) } : {}),
      }
    : config.credentials;

  // api-key providers with a known ~/.shell_env variable: prefer the live
  // value over the DB copy. The DB import is a snapshot from setup time —
  // once the key rotates in ~/.shell_env the stale copy just 401s (observed
  // with deepseek on 2026-09-09). Re-read per poll so rotation is picked up
  // without re-importing; the DB value remains the fallback when the file
  // is missing or the variable absent.
  //
  // Exception: a genuine multi-account setup (sibling instances of the same
  // provider holding DIFFERENT stored keys) must keep its per-instance keys —
  // letting one env var clobber them silently points every instance at the
  // same account. Callers that know the sibling set pass it; single-instance
  // callers omit it and keep the fresh-rotation behaviour.
  const envVar = getProviderAuthMeta(config.provider)?.envVar;
  if (envVar) {
    const fromEnv = readShellEnvVar(envVar);
    const stored = credentials.apiKey;
    const multiAccount =
      opts.siblingApiKeys !== undefined &&
      opts.siblingApiKeys.length > 0 &&
      stored !== undefined &&
      opts.siblingApiKeys.some((k) => k !== stored);
    if (fromEnv && !multiAccount) credentials = { ...credentials, apiKey: fromEnv };
  }

  if (!cli && credentials === config.credentials) return config;
  return { ...config, credentials };
}

export function resolveCredentials(
  config: ProviderConfig,
  opts: { siblingApiKeys?: string[] } = {},
): ProviderConfig {
  return applyResolvedCredentials(config, resolveCliTokens(config.provider), opts);
}

/** Async counterpart of resolveCredentials — avoids blocking the event loop on
 *  macOS Keychain reads during daemon polling. */
export async function resolveCredentialsAsync(
  config: ProviderConfig,
  opts: { siblingApiKeys?: string[] } = {},
): Promise<ProviderConfig> {
  const cli =
    typeof resolveCliTokensAsync === "function"
      ? await resolveCliTokensAsync(config.provider)
      : resolveCliTokens(config.provider);
  return applyResolvedCredentials(config, cli, opts);
}

export interface QuotaFetcher {
  fetchQuota(config: ProviderConfig): Promise<ProviderQuota>;
}

// per-provider mutex — prevents concurrent refreshes from racing the
// refresh_token rotation (codex rotates every refresh, so two concurrent
// refreshes invalidate each other's token and lock the account out).
const refreshLocks = new Map<string, Promise<ProviderQuota>>();

// A refresh that just FAILED (dead/rotated refresh_token, auth endpoint 4xx)
// is very likely to keep failing — retrying it on every poll POSTs the token
// endpoint at base-interval speed (10-15s) for days. Back off 10 minutes.
// Transient network/timeout failures use a shorter 60s backoff so a brief
// outage does not strand a refreshable login for 10 minutes.
const REFRESH_FAIL_BACKOFF_MS = 10 * 60_000;
const REFRESH_TRANSIENT_BACKOFF_MS = 60_000;
const refreshBackoff = new Map<string, { until: number; reason?: string }>();

function appendRefreshReason(quota: ProviderQuota, reason: string | undefined): ProviderQuota {
  if (!reason) return quota;
  const base = quota.error?.trim();
  if (!base) return { ...quota, error: reason };
  if (base.includes(reason)) return quota;
  return { ...quota, error: `${base} (${reason})` };
}

export async function fetchWithRefresh(
  config: ProviderConfig,
  fetcher: QuotaFetcher,
  opts: { siblingApiKeys?: string[] } = {},
): Promise<ProviderQuota> {
  const existing = refreshLocks.get(config.id);
  if (existing) return existing;

  const p = (async (): Promise<ProviderQuota> => {
    try {
      const resolved = await resolveCredentialsAsync(config, opts);
      let quota = await fetcher.fetchQuota(resolved);

      if (quota.status === "ok") {
        refreshBackoff.delete(config.id);
        return quota;
      }

      if (quota.status === "auth_expired") {
        // An adapter that grounded this login until a given time (Claude after
        // repeated refusals) means it for the token endpoint too: refreshing
        // is part of the asking. A new login is picked up by the credential
        // reader regardless and ends that ground.
        if (quota.retryAt && Date.now() < Date.parse(quota.retryAt)) return quota;
        const backoff = refreshBackoff.get(config.id);
        if (backoff !== undefined && Date.now() < backoff.until) {
          // Surface as-is (with the recorded refresh failure reason) without
          // hammering the token endpoint in between.
          return appendRefreshReason(quota, backoff.reason);
        }
        const refreshed = await refreshAndPersist(config.provider);
        if (refreshed) {
          refreshBackoff.delete(config.id);
          // Use the fresh access token directly — the credential file write
          // may have failed (concurrent CLI write, EACCES), but the in-memory
          // token is still valid for this retry. Its expiry travels with it,
          // or the adapter would judge the new token by the old one's.
          const resolved2: ProviderConfig = {
            ...resolved,
            credentials: {
              ...resolved.credentials,
              token: refreshed.accessToken,
              tokenExpiresAt: String(refreshed.expiresAt),
            },
          };
          quota = await fetcher.fetchQuota(resolved2);
        } else {
          const failure =
            typeof lastRefreshFailure === "function"
              ? lastRefreshFailure(config.provider)
              : null;
          const isTransient =
            typeof isTransientRefreshFailure === "function"
              ? isTransientRefreshFailure(failure)
              : Boolean(failure && (failure.kind === "timeout" || failure.kind === "network"));
          const backoffMs = isTransient
            ? REFRESH_TRANSIENT_BACKOFF_MS
            : REFRESH_FAIL_BACKOFF_MS;
          refreshBackoff.set(config.id, {
            until: Date.now() + backoffMs,
            reason: failure?.message,
          });
          quota = appendRefreshReason(quota, failure?.message);
        }
      }
      return quota;
    } finally {
      refreshLocks.delete(config.id);
    }
  })();

  refreshLocks.set(config.id, p);
  return p;
}
