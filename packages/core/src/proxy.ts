import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * Proxy environment for a process that launchd started (it inherits no shell
 * proxies) and for children it spawns on its behalf: HTTP/HTTPS proxy
 * variables taken from the explicit environment, else from macOS system
 * settings (`scutil --proxy`).
 */

const execFileAsync = promisify(execFile);

/** `scutil` is a subprocess; a caller that polls every minute must not spawn one each time. */
const SYSTEM_PROXY_TTL_MS = 30_000;

const PROTOCOLS = ['HTTP', 'HTTPS'] as const;
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];

/**
 * `scutil`'s output, or '' when it cannot be had. Failing to learn the
 * system settings must leave the caller with what its environment already
 * says — this runs at process startup, where a throw is every command.
 */
function systemProxyText(): string {
  try {
    return execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 3000 });
  } catch {
    return '';
  }
}

/** The machine's system proxy settings, read at most once per TTL. */
async function systemProxyTextCached(): Promise<string> {
  if (process.platform !== 'darwin') return '';
  if (cached && Date.now() - cached.at < SYSTEM_PROXY_TTL_MS) return cached.text;
  try {
    const { stdout } = await execFileAsync('/usr/sbin/scutil', ['--proxy'], { timeout: 3000 });
    cached = { text: stdout, at: Date.now() };
    return stdout;
  } catch {
    // not cached: the next call asks again
    return '';
  }
}
let cached: { text: string; at: number } | null = null;

/**
 * One top-level entry of `scutil --proxy`'s dictionary. Only the machine-wide
 * section counts: the output also carries a nested `__SCOPED__` dictionary
 * with one proxy set per interface or VPN, and matching key names at any
 * indentation took those for the global setting — and mixed keys of
 * different sets into one proxy.
 */
export function systemProxyValue(systemProxy: string, key: string): string | undefined {
  const top = systemProxy.split(/^\s*__SCOPED__\b/m)[0] ?? '';
  return top.match(new RegExp(`^  ${key} : (.+)$`, 'm'))?.[1]?.trim();
}

/**
 * `http://host:port` for a proxy setting, or null when it cannot make a
 * valid URL. `scutil` reports a bare host; a host that already carries
 * brackets or a pasted `http://` used to be wrapped again into
 * `http://[[::1]]:7890`, which Node's proxy setup rejects by throwing — and
 * that threw at startup, for every CLI command and for the daemon itself.
 */
export function proxyUrl(host: string, port: number): string | null {
  const bare = host.trim().replace(/^https?:\/\//i, '').replace(/^\[(.*)\]$/, '$1').replace(/\/+$/, '');
  if (!bare || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const authority = bare.includes(':') ? `[${bare}]` : bare;
  try {
    new URL(`http://${authority}:${port}`);
  } catch {
    return null;
  }
  return `http://${authority}:${port}`;
}

function splitList(value: string | undefined): string[] {
  return (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

export function proxyEnvironment(
  env: NodeJS.ProcessEnv,
  systemProxy: string,
): NodeJS.ProcessEnv {
  const result = { ...env };
  for (const protocol of PROTOCOLS) {
    const upper = `${protocol}_PROXY`;
    const lower = upper.toLowerCase();
    const text = (v: string | undefined): string => (typeof v === 'string' ? v.trim() : '');
    if (!text(env[lower]) && !text(env[upper])) {
      // nothing explicit: the system settings are the only source
      result[upper] =
        systemProxyValue(systemProxy, `${protocol}Enable`) === '1'
          ? (proxyUrl(
              systemProxyValue(systemProxy, `${protocol}Proxy`) ?? '',
              Number(systemProxyValue(systemProxy, `${protocol}Port`)),
            ) ?? '')
          : '';
    }
    // Both spellings, one value — the caller's own lowercase one when it has
    // both, as Node reads that first. A lowercase left over from the shell
    // (including an empty `https_proxy=`) used to shadow the derived setting.
    const chosen = text(result[lower]) || text(result[upper]);
    if (chosen) result[lower] = result[upper] = chosen;
    else {
      delete result[lower];
      delete result[upper];
    }
  }
  // Local daemon, CLI and provider APIs must never go through a proxy. Both
  // spellings of the caller's own bypass list count; an empty `no_proxy` used
  // to hide a set `NO_PROXY`.
  const bypass = new Set([...LOCAL_HOSTS, ...splitList(env.no_proxy), ...splitList(env.NO_PROXY)]);
  result.no_proxy = result.NO_PROXY = [...bypass].join(',');
  return result;
}

/** Synchronous form — for process startup, where blocking for `scutil` (~7ms) is fine. */
export function withSystemProxyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return proxyEnvironment(env, process.platform === 'darwin' ? systemProxyText() : '');
}

/**
 * Async form for anything on a polling path: `scutil` runs off the event
 * loop, and is read at most once per SYSTEM_PROXY_TTL_MS.
 */
export async function systemProxyEnvAsync(
  env: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  return proxyEnvironment(env, await systemProxyTextCached());
}
