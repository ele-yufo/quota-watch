import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  describeKeychainError,
  libtvCredentialsPath,
  parseKeychainServiceNames,
  probeKeychainServices,
  readLibtvCliCredentials,
  resolveCliTokens,
} from '../src/auth/credential-source.js';

// ── parseKeychainServiceNames ───────────────────────────────────────────

describe('parseKeychainServiceNames', () => {
  it('returns the legacy exact name alone when no suffixed entries exist', () => {
    expect(parseKeychainServiceNames('')).toEqual(['Claude Code-credentials']);
  });

  it('collects hash-suffixed credential entries after the legacy name', () => {
    const dump = [
      'class: "genp"',
      '"svce"<blob>="Claude Safe Storage"',
      '"svce"<blob>="Claude Code-credentials-f9e927c6"',
      '"svce"<blob>="Claude Code-credentials-0123abcd"',
      '"svce"<blob>="Claude Code-credentials-f9e927c6"', // duplicate
      '"svce"<blob>="unrelated-service"',
    ].join('\n');
    expect(parseKeychainServiceNames(dump)).toEqual([
      'Claude Code-credentials',
      'Claude Code-credentials-f9e927c6',
      'Claude Code-credentials-0123abcd',
    ]);
  });

  it('ignores services that only share the prefix without the separator', () => {
    const dump = '"svce"<blob>="Claude Code-credentialsX"';
    expect(parseKeychainServiceNames(dump)).toEqual(['Claude Code-credentials']);
  });
});

// ── probeKeychainServices ───────────────────────────────────────────────

const OAUTH_BLOB = JSON.stringify({
  claudeAiOauth: { accessToken: 'x'.repeat(40), refreshToken: 'r'.repeat(40), expiresAt: 1 },
});
// The observed live shape of both keychain entries on 2026-10-10: only MCP
// plugin state, no claudeAiOauth — must parse to null, never to tokens.
const MCP_ONLY_BLOB = JSON.stringify({
  mcpOAuth: { 'plugin:context7|abc': { accessToken: '', discoveryState: {} } },
});

describe('probeKeychainServices', () => {
  it('skips mcpOAuth-only entries and returns the first real OAuth blob', () => {
    const secrets = new Map<string, string>([
      ['Claude Code-credentials', MCP_ONLY_BLOB],
      ['Claude Code-credentials-f9e927c6', OAUTH_BLOB],
    ]);
    const tokens = probeKeychainServices([...secrets.keys()], (s) => secrets.get(s)!);
    expect(tokens?.accessToken).toBe('x'.repeat(40));
    expect(tokens?.source).toBe('claude-cli');
  });

  it('continues past unreadable entries and returns null when none hold a token', () => {
    const tokens = probeKeychainServices(
      ['a', 'b', 'c'],
      (s) => {
        if (s === 'b') return MCP_ONLY_BLOB;
        throw new Error('could not be found');
      },
    );
    expect(tokens).toBeNull();
  });

  it('returns the legacy entry token without probing further entries', () => {
    let calls = 0;
    const tokens = probeKeychainServices(['legacy', 'suffixed'], (s) => {
      calls++;
      if (s === 'legacy') return OAUTH_BLOB;
      throw new Error('unreadable');
    });
    expect(tokens?.accessToken).toBe('x'.repeat(40));
    expect(calls).toBe(1);
  });
});

// ── describeKeychainError ───────────────────────────────────────────────

describe('describeKeychainError', () => {
  it('keeps the line that says why, not the command line', () => {
    const err = Object.assign(
      new Error('Command failed: security find-generic-password -s "Claude Code-credentials" -w'),
      { stderr: 'security: User interaction is not allowed.\n' },
    );
    expect(describeKeychainError(err)).toBe('security: User interaction is not allowed.');
  });

  it('falls back to the message when stderr is empty', () => {
    expect(describeKeychainError(new Error('spawnSync security ETIMEDOUT'))).toBe(
      'spawnSync security ETIMEDOUT',
    );
    expect(describeKeychainError('killed')).toBe('killed');
  });

  it('caps what reaches the dashboard', () => {
    expect(describeKeychainError(new Error('x'.repeat(500))).length).toBeLessThanOrEqual(200);
  });
});

// ── readLibtvCliCredentials ─────────────────────────────────────────────

describe('readLibtvCliCredentials', () => {
  const saved = {
    LIBTV_CONFIG_DIR: process.env.LIBTV_CONFIG_DIR,
    LIBTV_TOKEN: process.env.LIBTV_TOKEN,
  };
  const dirs: string[] = [];

  beforeEach(() => {
    delete process.env.LIBTV_CONFIG_DIR;
    delete process.env.LIBTV_TOKEN;
  });
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  // A fresh dir per case: the reader caches by path + mtime, and two writes
  // inside the same millisecond would read as one unchanged file.
  function store(contents: string | null): void {
    const dir = mkdtempSync(join(tmpdir(), 'quota-watch-libtv-'));
    dirs.push(dir);
    process.env.LIBTV_CONFIG_DIR = dir;
    if (contents !== null) writeFileSync(join(dir, 'credentials.json'), contents);
  }

  // What `libtv login` writes (live 2026-11); the token value is made up.
  const LOGIN_FILE = JSON.stringify({
    usertoken: 't'.repeat(44),
    useruuid: 'u'.repeat(32),
    webid: '1794747824201bulszkco',
    savedAt: '2026-11-15T13:03:46.831Z',
    activeAccountId: 326791,
  });

  it('reads the login the libtv CLI stored, webid riding along as extra', () => {
    store(LOGIN_FILE);
    expect(readLibtvCliCredentials()).toEqual({
      accessToken: 't'.repeat(44),
      source: 'libtv-cli',
      extra: { webid: '1794747824201bulszkco' },
    });
    expect(libtvCredentialsPath()).toBe(join(process.env.LIBTV_CONFIG_DIR!, 'credentials.json'));
  });

  it('defaults to the CLI install dir ~/.libtv', () => {
    expect(libtvCredentialsPath()).toBe(join(homedir(), '.libtv', 'credentials.json'));
  });

  it('returns null when the CLI was never logged in', () => {
    store(null);
    expect(readLibtvCliCredentials()).toBeNull();
  });

  it('returns null for a file that holds no usable usertoken', () => {
    store('{}');
    expect(readLibtvCliCredentials()).toBeNull();
    store(JSON.stringify({ usertoken: '', webid: 'w' }));
    expect(readLibtvCliCredentials()).toBeNull();
    store('{ not json');
    expect(readLibtvCliCredentials()).toBeNull();
  });

  it('LIBTV_TOKEN in the environment wins over the file — the CLI’s own precedence', () => {
    store(LOGIN_FILE);
    process.env.LIBTV_TOKEN = `  ${'e'.repeat(44)}  `;
    // the file still supplies the webid
    expect(readLibtvCliCredentials()).toEqual({
      accessToken: 'e'.repeat(44),
      source: 'libtv-cli',
      extra: { webid: '1794747824201bulszkco' },
    });
  });

  it('LIBTV_TOKEN alone resolves without a login file', () => {
    store(null);
    process.env.LIBTV_TOKEN = 'e'.repeat(44);
    expect(readLibtvCliCredentials()).toEqual({
      accessToken: 'e'.repeat(44),
      source: 'libtv-cli',
      extra: undefined,
    });
  });

  it('resolveCliTokens routes libtv to it', () => {
    store(LOGIN_FILE);
    expect(resolveCliTokens('libtv')?.source).toBe('libtv-cli');
  });
});
