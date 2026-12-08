import * as http from 'node:http';
import { proxyEnvironment, withSystemProxyEnv } from '@quota-watch/core';

export { proxyEnvironment };

/**
 * Install the proxy for this process. Never throws: a proxy is an
 * optimization, not a precondition, and this runs at import for every CLI
 * command and at the top of the daemon's startup — where a throw is every
 * command failing and a crash loop under launchd KeepAlive.
 */
export function applyGlobalProxy(env: NodeJS.ProcessEnv): string {
  if (!env.https_proxy && !env.HTTPS_PROXY && !env.http_proxy && !env.HTTP_PROXY) return 'direct';
  const configure = (http as typeof http & {
    setGlobalProxyFromEnv?: (env: NodeJS.ProcessEnv) => unknown;
  }).setGlobalProxyFromEnv;
  if (!configure) {
    // Old-but-supported Node (20/22): degrade to direct instead of killing
    // every CLI invocation at import time — the daemon polls local +
    // domestic endpoints fine.
    console.error(
      '[quota-watch] proxy configured but this Node lacks native proxy support ' +
        '(need 24.14+/25.4+) — continuing with direct connections',
    );
    return 'direct (proxy unsupported on this node)';
  }
  try {
    configure(env);
  } catch (err) {
    // Node rejects a malformed setting by throwing ERR_PROXY_INVALID_CONFIG
    console.error(
      `[quota-watch] proxy settings rejected (${err instanceof Error ? err.message : String(err)}) — ` +
        'continuing with direct connections',
    );
    return 'direct (proxy settings rejected)';
  }
  return 'proxy enabled (environment or macOS system settings)';
}

export function configureNetwork(): string {
  return applyGlobalProxy(withSystemProxyEnv(process.env));
}
