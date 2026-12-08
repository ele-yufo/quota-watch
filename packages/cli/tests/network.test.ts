import { describe, it, expect, vi } from 'vitest';
import http from 'node:http';
import { applyGlobalProxy, proxyEnvironment } from '../src/network.js';

describe('proxyEnvironment', () => {
  const system = '  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7890\n';
  it('uses an enabled system proxy without proxying loopback', () => {
    const env = proxyEnvironment({}, system);
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
    expect(env.no_proxy).toBe('localhost,127.0.0.1,::1');
    expect(proxyEnvironment({}, system.replace('Enable : 1', 'Enable : 0')).HTTPS_PROXY).toBeUndefined();
  });
  it('preserves explicit proxy and bypass settings', () => {
    const env = proxyEnvironment({ https_proxy: 'http://custom:8080', NO_PROXY: '.internal' }, system);
    expect(env.https_proxy).toBe('http://custom:8080');
    // mirrored, so a child that reads the uppercase spelling sees it too
    expect(env.HTTPS_PROXY).toBe('http://custom:8080');
    expect(env.no_proxy).toContain('.internal');
  });
});

describe('applyGlobalProxy', () => {
  it('refuses to die on a setting Node rejects', () => {
    // live against Node v26: setGlobalProxyFromEnv throws ERR_PROXY_INVALID_CONFIG on this value. This runs at import for every
    // CLI command and at the top of the daemon's startup, where a throw is
    // every command failing and a crash loop under launchd KeepAlive.
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(applyGlobalProxy({ HTTPS_PROXY: 'http://[[::1]]:7890', NO_PROXY: 'localhost' })).toBe(
      'direct (proxy settings rejected)',
    );
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  it('installs a valid setting and says so; nothing configured is direct', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(applyGlobalProxy({})).toBe('direct');
    const configured = applyGlobalProxy({ HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost' });
    // a Node without the API degrades to direct instead of throwing
    expect(['proxy enabled (environment or macOS system settings)', 'direct (proxy unsupported on this node)']).toContain(configured);
    expect(typeof (http as typeof http & { setGlobalProxyFromEnv?: unknown }).setGlobalProxyFromEnv).toBe('function');
    error.mockRestore();
  });
});
