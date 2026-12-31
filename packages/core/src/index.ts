// @quota-watch/core - entry point
export * from './types.js';
export * from './windows.js';
export * from './providers/index.js';
export { codexProvider } from './providers/codex.js';
export { isNetworkFailure } from './providers/base.js';
export { proxyEnvironment, withSystemProxyEnv } from './proxy.js';
export { QuotaDB, withoutHiddenWindows, sortSnapshotsForDisplay, sortProvidersForDisplay, type LatestSnapshot, type PollState, type PollStatus } from './db.js';
export { QuotaScheduler } from './scheduler.js';
export type { SchedulerConfig } from './scheduler.js';
export { predictConsumption } from './predictor.js';
export {
  hiddenFallbackProviderIds,
  type FallbackProviderState,
} from './fallback.js';
export {
  loadAppConfig,
  saveAppConfig,
  ensureApiToken,
  isLoopbackHost,
  defaultConfigPath,
  defaultCertsDir,
  DEFAULT_APP_CONFIG,
  type AppConfig,
  type PollConfig,
  type ApiConfig,
  type HiddenWindows,
} from './config.js';
export {
  startApiServer,
  buildQuotaResponse,
  type ApiServerOptions,
  type QuotaApiProvider,
} from './api-server.js';
export {
  resolveCliTokens,
  resolveCliTokensAsync,
  readClaudeCliCredentials,
  readClaudeCliCredentialsAsync,
  readCodexCliCredentials,
  readGrokCliCredentials,
  grokTokensPath,
  readLibtvCliCredentials,
  libtvCredentialsPath,
  readSunoMcpCredentials,
  readSunoMcpCredentialsAsync,
  parseSunoMcpOAuthJson,
  type ResolvedTokens,
  type TokenSource,
} from './auth/credential-source.js';
export { readShellEnvVar } from './auth/shell-env.js';
export {
  resolveCredentials,
  resolveCredentialsAsync,
  fetchWithRefresh,
  type QuotaFetcher,
} from './auth/token-manager.js';
export {
  refreshAndPersist,
  lastRefreshFailure,
  clearRefreshFailure,
  isTransientRefreshFailure,
  type RefreshedTokens,
  type RefreshFailure,
  type RefreshFailureKind,
} from './auth/refresh.js';
export {
  PROVIDER_AUTH_META,
  getProviderAuthMeta,
  getProviderCategory,
  type ProviderAuthMeta,
  type ProviderCategory,
  type AuthKind,
  type CredentialField,
} from './auth/provider-meta.js';
export { ensureTlsConfig, readCaPem, type TlsConfig } from './certs.js';
export {
  ingestLocalTokenLogs,
  ingestLocalTokenLogsAsync,
  parseClaudeLine,
  parseCodexLine,
  parseAntigravityLine,
  parseGrokUsageFile,
  attributeClaudeLogProvider,
  canonicalHostName,
  normalizeCodexSourceId,
  normalizeProjectName,
  normalizeIsoTimestamp,
  providerDisplayName,
  resolveRangeWindow,
  sanitizeIngestPayload,
  slotGrid,
  type TokenRange,
  type TokenEvent,
  type TokenTotals,
  type TokenProviderBreakdown,
  type TokenModelBreakdown,
  type TokenDayBucket,
  type TokenProjectBreakdown,
  type TokenHostBreakdown,
  type TokenUsageSummary,
  type TokenSlot,
  type TokenQueryOptions,
  type TokenIngestState,
  type TokenIngestResult,
} from './token-ledger.js';
export {
  EQUIVALENT_TOKEN_USD_PER_M,
  resolveModelPricing,
  estimateTokenCostUsd,
  costToEquivalentTokens,
  computeEquivalentMetrics,
  type ModelPricing,
  type TokenCountsForPricing,
} from './token-pricing.js';

export type { QuotaHistory } from './quota-history.js';
