import { describe, it, expect, vi, afterEach } from 'vitest';

/**
 * The proxy environment for a launchd-started daemon and for the children it
 * spawns. Reviewed 2026-12-08 against the real `scutil --proxy` output and
 * the real Node (v26): `http.setGlobalProxyFromEnv` THROWS on a malformed
 * value, and reads the lowercase spelling first.
 */

// `scutil` is scripted: the tests must not depend on the machine's proxy.
const scutil = vi.hoisted(() => ({ output: '', calls: 0, execFile: vi.fn(), execFileSync: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFile: scutil.execFile,
  execFileSync: scutil.execFileSync,
}));

const { proxyEnvironment, proxyUrl, systemProxyEnvAsync, systemProxyValue, withSystemProxyEnv } =
  await import('../src/proxy.js');

const SYSTEM = [
  '<dictionary> {',
  '  ExceptionsList : <array> {',
  '    0 : localhost',
  '  }',
  '  HTTPEnable : 1',
  '  HTTPPort : 7890',
  '  HTTPProxy : 127.0.0.1',
  '  HTTPSEnable : 1',
  '  HTTPSPort : 7890',
  '  HTTPSProxy : 127.0.0.1',
  '}',
].join('\n');

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('systemProxyValue', () => {
  it('reads a top-level entry of the dictionary', () => {
    expect(systemProxyValue(SYSTEM, 'HTTPSEnable')).toBe('1');
    expect(systemProxyValue(SYSTEM, 'HTTPSProxy')).toBe('127.0.0.1');
    expect(systemProxyValue(SYSTEM, 'HTTPSPort')).toBe('7890');
    expect(systemProxyValue(SYSTEM, 'SOCKSEnable')).toBeUndefined();
  });

  it('never reads the per-interface sets under __SCOPED__', () => {
    // macOS appends one proxy set per interface/VPN; with the machine-wide
    // proxy off, those used to be taken for it
    const scoped = [
      '<dictionary> {',
      '  HTTPSEnable : 0',
      '  __SCOPED__ : <dictionary> {',
      '    utun5 : <dictionary> {',
      '      HTTPSEnable : 1',
      '      HTTPSProxy : 10.8.0.1',
      '      HTTPSPort : 8888',
      '    }',
      '    en0 : <dictionary> {',
      '      HTTPSEnable : 1',
      '      HTTPSPort : 3128',
      '    }',
      '  }',
      '}',
    ].join('\n');
    expect(systemProxyValue(scoped, 'HTTPSEnable')).toBe('0');
    expect(systemProxyValue(scoped, 'HTTPSProxy')).toBeUndefined();
    expect(systemProxyValue(scoped, 'HTTPSPort')).toBeUndefined();
  });
});

describe('proxyUrl', () => {
  it('builds http://host:port from the bare host scutil reports', () => {
    expect(proxyUrl('127.0.0.1', 7890)).toBe('http://127.0.0.1:7890');
    expect(proxyUrl('proxy.corp.example', 3128)).toBe('http://proxy.corp.example:3128');
  });

  it('brackets a bare IPv6 host itself', () => {
    expect(proxyUrl('::1', 7890)).toBe('http://[::1]:7890');
  });

  it('does not wrap a host that is already bracketed or already carries a scheme', () => {
    // `http://[[::1]]:7890` is what Node's proxy setup throws on
    expect(proxyUrl('[::1]', 7890)).toBe('http://[::1]:7890');
    expect(proxyUrl('http://127.0.0.1', 7890)).toBe('http://127.0.0.1:7890');
    expect(proxyUrl('https://proxy.corp.example/', 3128)).toBe('http://proxy.corp.example:3128');
  });

  it('is null for what cannot make a URL', () => {
    expect(proxyUrl('', 7890)).toBeNull();
    expect(proxyUrl('127.0.0.1', 0)).toBeNull();
    expect(proxyUrl('127.0.0.1', 70000)).toBeNull();
    expect(proxyUrl('127.0.0.1', Number.NaN)).toBeNull();
    expect(proxyUrl('a b', 80)).toBeNull();
  });
});

describe('proxyEnvironment', () => {
  it('derives both protocols from the system settings when the environment names no proxy', () => {
    const env = proxyEnvironment({ PATH: '/usr/bin' }, SYSTEM);
    expect(env).toMatchObject({
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      no_proxy: 'localhost,127.0.0.1,::1',
    });
  });

  it('writes each proxy under both spellings, so nothing left over can shadow it', () => {
    // Node reads the lowercase spelling first: an empty `https_proxy=` from the
    // shell used to win over the uppercase value derived here
    const env = proxyEnvironment({ https_proxy: '', http_proxy: '' }, SYSTEM);
    expect(env.https_proxy).toBe('http://127.0.0.1:7890');
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
  });

  it('an explicit proxy in the environment wins for its protocol', () => {
    const env = proxyEnvironment({ HTTPS_PROXY: 'http://127.0.0.1:7891' }, SYSTEM);
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7891');
    expect(env.https_proxy).toBe('http://127.0.0.1:7891');
    // HTTP was not named, so it still follows the system
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:7890');
  });

  it('with both spellings set to different proxies, the lowercase one wins — as it does in Node', () => {
    const env = proxyEnvironment({ HTTPS_PROXY: 'http://a:1', https_proxy: 'http://b:2' }, SYSTEM);
    expect([env.HTTPS_PROXY, env.https_proxy]).toEqual(['http://b:2', 'http://b:2']);
  });

  it('keeps every bypass entry from either spelling, beside the loopback hosts', () => {
    // an empty `no_proxy` used to hide a set `NO_PROXY`
    const env = proxyEnvironment({ no_proxy: '', NO_PROXY: '.internal, corp.local' }, SYSTEM);
    expect(env.no_proxy).toBe('localhost,127.0.0.1,::1,.internal,corp.local');
    expect(env.NO_PROXY).toBe(env.no_proxy);
  });

  it('derives nothing from a disabled or unusable system setting', () => {
    const off = SYSTEM.replace('HTTPSEnable : 1', 'HTTPSEnable : 0').replace('HTTPEnable : 1', 'HTTPEnable : 0');
    expect(proxyEnvironment({}, off).HTTPS_PROXY).toBeUndefined();

    const unusable = SYSTEM.replace('HTTPSProxy : 127.0.0.1', 'HTTPSProxy : ');
    expect(proxyEnvironment({}, unusable).HTTPS_PROXY).toBeUndefined();
    // the other protocol, which is fine on its own, is still derived
    expect(proxyEnvironment({}, unusable).HTTP_PROXY).toBe('http://127.0.0.1:7890');
  });
});

describe('reading scutil', () => {
  const ORIGINAL_PLATFORM = process.platform;

  function answerScutil() {
    scutil.calls = 0;
    scutil.execFileSync.mockImplementation(() => {
      scutil.calls += 1;
      return scutil.output;
    });
    scutil.execFile.mockImplementation((...args: unknown[]) => {
      scutil.calls += 1;
      (args[args.length - 1] as (err: null, out: { stdout: string; stderr: string }) => void)(null, {
        stdout: scutil.output,
        stderr: '',
      });
    });
  }

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: ORIGINAL_PLATFORM, configurable: true });
    vi.useRealTimers();
  });

  it('the async form reads scutil off the event loop, at most once per TTL', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    scutil.output = SYSTEM;
    answerScutil();
    vi.useFakeTimers({ toFake: ['Date'] });

    const first = await systemProxyEnvAsync({ PATH: '/usr/bin' });
    const second = await systemProxyEnvAsync({ PATH: '/usr/bin' });
    expect(first.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
    expect(second).toEqual(first);
    expect(scutil.calls).toBe(1); // a minute of polling is not a subprocess each

    vi.setSystemTime(Date.now() + 31_000); // past the TTL: the settings may have changed
    await systemProxyEnvAsync({ PATH: '/usr/bin' });
    expect(scutil.calls).toBe(2);
  });

  it('the sync form reads scutil on the calling thread — for startup only', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    scutil.output = SYSTEM;
    answerScutil();

    expect(withSystemProxyEnv({ PATH: '/usr/bin' }).HTTPS_PROXY).toBe('http://127.0.0.1:7890');
    expect(scutil.calls).toBe(1);
  });

  it('a scutil that cannot be answered means no system proxy — never a crash', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    scutil.output = '';
    answerScutil();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60_000); // past any TTL left by an earlier test
    scutil.execFile.mockImplementation((...args: unknown[]) => {
      (args[args.length - 1] as (err: Error) => void)(new Error('scutil: could not be reached'));
    });
    scutil.execFileSync.mockImplementation(() => {
      throw new Error('scutil: could not be reached');
    });

    // the explicit environment is still honoured
    expect(await systemProxyEnvAsync({ PATH: '/usr/bin', HTTPS_PROXY: 'http://127.0.0.1:7891' })).toMatchObject({
      HTTPS_PROXY: 'http://127.0.0.1:7891',
    });
    expect(systemProxyEnvAsync({ PATH: '/usr/bin' })).resolves.toMatchObject({ no_proxy: 'localhost,127.0.0.1,::1' });
    expect(withSystemProxyEnv({ PATH: '/usr/bin' }).HTTPS_PROXY).toBeUndefined();
    // and the failure is not remembered: the next call asks again
    answerScutil();
    scutil.output = SYSTEM;
    vi.setSystemTime(Date.now() + 60_000);
    await expect(systemProxyEnvAsync({ PATH: '/usr/bin' })).resolves.toMatchObject({ HTTPS_PROXY: 'http://127.0.0.1:7890' });
  });
});
