import { describe, it, expect } from 'vitest';
import {
  extractArgument,
  extractEnvValue,
  isConnectAuthRefusal,
  isConnectErrorEnvelope,
  parseProcessList,
  parseListenPorts,
  parseUserStatus,
  connectErrorDetail,
} from '../../src/providers/antigravity-local.js';

const PS_ROW =
  'yufo  60908  11.3  1.1 491317296 547136 ??  S  2:37AM  4:45.70 ' +
  '/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone ' +
  '--override_ide_name antigravity --csrf_token=abc123 --extension_server_port 54321';

describe('extractArgument', () => {
  it('parses --name=value', () => {
    expect(extractArgument(PS_ROW, '--csrf_token')).toBe('abc123');
  });
  it('parses --name value', () => {
    expect(extractArgument(PS_ROW, '--extension_server_port')).toBe('54321');
  });
  it('strips surrounding quotes', () => {
    expect(extractArgument('foo --csrf_token="quoted tok" bar', '--csrf_token')).toBe('quoted tok');
  });
  it('returns null when absent', () => {
    expect(extractArgument('nothing here', '--csrf_token')).toBeNull();
  });
});

describe('parseProcessList', () => {
  it('finds the language server and extracts token + port', () => {
    const out = `USER PID %CPU %MEM VSZ RSS TT STAT STARTED TIME COMMAND\n${PS_ROW}\n`;
    const found = parseProcessList(out);
    expect(found).toEqual({ pid: 60908, csrfToken: 'abc123', extensionServerPort: 54321 });
  });

  it('ignores helper processes without server signals', () => {
    const helper =
      'yufo  60938  0.0  0.1 539561856 51296 ??  S  2:38AM  0:03.96 ' +
      '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --type=utility';
    expect(parseProcessList(`header\n${helper}\n`)).toBeNull();
  });

  it('ignores the installation script', () => {
    const installer =
      'yufo  1  0.0  0.1 1000 100 ??  S  1:00AM  0:01.00 bash antigravity server installation script --csrf_token=x';
    expect(parseProcessList(`header\n${installer}\n`)).toBeNull();
  });

  it('prefers the server’s own row over a look-alike listed before it', () => {
    // live 2026-11-25: a shell whose command line merely quoted the words (a
    // diagnostic) sorted ahead of the real server and hijacked detection
    const lookAlike =
      'yufo  77906  0.0  0.1 1234 5678 ??  S  1:00PM  0:00.02 ' +
      '/bin/zsh -c ps aux | grep antigravity --csrf_token';
    const server =
      'yufo  905  0.3  0.2 500000 600000 ??  S  1:00PM  0:01.00 ' +
      '/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --csrf_token=real';
    expect(parseProcessList(`header\n${lookAlike}\n${server}\n`)?.csrfToken).toBe('real');
  });

  it('reads an IDE 2.35.1 row: no token and no port on the command line', () => {
    // live 2026-11-25: the token moved into the process environment and
    // --extension_server_port is gone; both come back unset so the caller
    // knows to look elsewhere
    const row =
      'yufo  90835  0.4  0.3 500000 700000 ??  S  1:39PM  0:02.00 ' +
      '/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone ' +
      '--override_ide_name antigravity --subclient_type hub --override_ide_version 2.35.1 ' +
      '--https_server_port 0 --enable_sidecars --host_bridge_url=http://127.0.0.1:49239 ' +
      '--read_host_bridge_token_from_stdin';
    expect(parseProcessList(`header\n${row}\n`)).toEqual({
      pid: 90835,
      csrfToken: undefined,
      extensionServerPort: undefined,
    });
  });

  it('returns null when no antigravity process exists', () => {
    expect(parseProcessList('USER PID\nroot 1 launchd\n')).toBeNull();
  });
});

describe('parseListenPorts', () => {
  it('parses macOS lsof output', () => {
    const lsof =
      'COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME\n' +
      'language_ 60908 yufo   12u  IPv4 0x123      0t0  TCP 127.0.0.1:54321 (LISTEN)\n' +
      'language_ 60908 yufo   13u  IPv4 0x124      0t0  TCP 127.0.0.1:54322 (LISTEN)\n';
    expect(parseListenPorts(lsof)).toEqual([54321, 54322]);
  });

  it('dedupes ports', () => {
    const lsof =
      'a 1 u IPv4 0x1 0t0 TCP *:8080 (LISTEN)\nb 1 u IPv6 0x2 0t0 TCP *:8080 (LISTEN)\n';
    expect(parseListenPorts(lsof)).toEqual([8080]);
  });
});

// ── The token's new home (IDE ≥ 2.35.1) ─────────────────────────────────

describe('extractEnvValue', () => {
  it('pulls the one variable out of a `ps eww` dump', () => {
    const dump =
      '/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone ' +
      'HOME=/Users/yufo ANTIGRAVITY_SERVER_CSRF_TOKEN=abc123 PATH=/usr/bin';
    expect(extractEnvValue(dump, 'ANTIGRAVITY_SERVER_CSRF_TOKEN')).toBe('abc123');
  });

  it('reads NUL-separated /proc environ and skips longer names that end the same', () => {
    const environ = 'A=1\0XANTIGRAVITY_SERVER_CSRF_TOKEN=nope\0ANTIGRAVITY_SERVER_CSRF_TOKEN=yes\0';
    expect(extractEnvValue(environ, 'ANTIGRAVITY_SERVER_CSRF_TOKEN')).toBe('yes');
  });

  it('is null when absent or empty', () => {
    expect(extractEnvValue('OTHER=1', 'ANTIGRAVITY_SERVER_CSRF_TOKEN')).toBeNull();
    expect(extractEnvValue('ANTIGRAVITY_SERVER_CSRF_TOKEN= ', 'ANTIGRAVITY_SERVER_CSRF_TOKEN')).toBeNull();
  });
});

describe('isConnectAuthRefusal', () => {
  it('accepts only the Connect service’s own unauthenticated envelope', () => {
    // live 2026-11-25, IDE 2.35.1: the quota RPC asked without a token
    expect(
      isConnectAuthRefusal(401, { code: 'unauthenticated', message: 'unauthenticated: missing CSRF token' }),
    ).toBe(true);
    // …not the IDE's other local service, which answers a bare "unauthorized"
    // to everything and won the old probe
    expect(isConnectAuthRefusal(401, null)).toBe(false);
    expect(isConnectAuthRefusal(401, 'unauthorized')).toBe(false);
    expect(isConnectAuthRefusal(404, { code: 'unauthenticated' })).toBe(false);
    expect(isConnectAuthRefusal(200, { code: 'unauthenticated' })).toBe(false);
  });
});

describe('isConnectErrorEnvelope', () => {
  it('recognizes the service answering with an error of its own', () => {
    // live 2026-11-25: signed out, the quota RPC answers 500 in Connect's envelope
    expect(
      isConnectErrorEnvelope(500, {
        code: 'internal',
        message: 'You are not logged into Antigravity (error ID: 3f2a)',
      }),
    ).toBe(true);
    expect(
      isConnectErrorEnvelope(401, { code: 'unauthenticated', message: 'unauthenticated: missing CSRF token' }),
    ).toBe(true);
  });

  it('takes neither the other local service, a retired RPC, nor a non-error reply', () => {
    // live 2026-12-08: the IDE\'s other local service answers 401 with a body
    // that is not JSON at all
    expect(isConnectErrorEnvelope(401, null)).toBe(false);
    expect(isConnectErrorEnvelope(401, 'Unauthorized')).toBe(false);
    expect(isConnectErrorEnvelope(404, { code: 'unimplemented', message: 'GetUnleashData' })).toBe(false);
    expect(isConnectErrorEnvelope(404, { code: 'not_found', message: 'no such method' })).toBe(false);
    expect(isConnectErrorEnvelope(200, { code: 'internal', message: 'x' })).toBe(false);
    expect(isConnectErrorEnvelope(500, { code: 'internal' })).toBe(false);
  });
});

describe('parseUserStatus', () => {
  it('extracts email, prompt credits and model quotas from userStatus wrapper', () => {
    const parsed = parseUserStatus({
      userStatus: {
        email: 'a@b.c',
        planStatus: { availablePromptCredits: 880, planInfo: { monthlyPromptCredits: 1000 } },
        cascadeModelConfigData: {
          clientModelConfigs: [
            {
              modelOrAlias: { model: 'gemini-3-flash' },
              label: 'Gemini 3 Flash',
              quotaInfo: { remainingFraction: 0.9, resetTime: '2026-08-28T15:00:00Z' },
            },
            { modelOrAlias: { model: 'claude-sonnet' }, quotaInfo: {} },
          ],
        },
      },
    });
    expect(parsed.email).toBe('a@b.c');
    expect(parsed.promptCredits).toEqual({ used: 120, limit: 1000, remaining: 880 });
    expect(parsed.models).toHaveLength(2);
    expect(parsed.models[0]).toMatchObject({ modelId: 'gemini-3-flash', label: 'Gemini 3 Flash', remainingFraction: 0.9 });
    expect(parsed.models[1]!.remainingFraction).toBeUndefined();
  });

  it('accepts a bare response without the userStatus wrapper', () => {
    const parsed = parseUserStatus({ email: 'x@y.z' });
    expect(parsed.email).toBe('x@y.z');
    expect(parsed.models).toEqual([]);
  });

  it('tolerates garbage', () => {
    expect(parseUserStatus(null)).toEqual({ models: [] });
    expect(parseUserStatus('nope')).toEqual({ models: [] });
    expect(parseUserStatus({ userStatus: { planStatus: { availablePromptCredits: 'x' } } }).promptCredits).toBeUndefined();
  });
});

describe('parseQuotaSummary', () => {
  it('flattens groups/buckets, tolerating the response wrapper', async () => {
    const { parseQuotaSummary } = await import('../../src/providers/antigravity-local.js');
    const raw = {
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.945, resetTime: '2026-09-03T19:10:07Z' },
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.955, resetTime: '2026-08-28T07:58:46Z' },
            ],
          },
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2026-09-04T05:33:28Z' },
              { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '2026-08-28T10:33:28Z' },
            ],
          },
        ],
      },
    };
    const buckets = parseQuotaSummary(raw);
    expect(buckets).toHaveLength(4);
    expect(buckets[0]).toMatchObject({ group: 'Gemini Models', bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.945 });
    expect(buckets[3]).toMatchObject({ group: 'Claude and GPT models', bucketId: '3p-5h', window: '5h' });
  });

  it('returns [] on garbage input and drops buckets without remainingFraction', async () => {
    const { parseQuotaSummary } = await import('../../src/providers/antigravity-local.js');
    expect(parseQuotaSummary(null)).toEqual([]);
    expect(parseQuotaSummary({})).toEqual([]);
    expect(parseQuotaSummary({ groups: 'nope' })).toEqual([]);
    const partial = parseQuotaSummary({ groups: [{ displayName: 'G', buckets: [{ bucketId: 'a' }, { bucketId: 'b', window: '5h', remainingFraction: 0.5 }] }] });
    expect(partial).toHaveLength(1);
    expect(partial[0]!.bucketId).toBe('b');
  });
});

describe('connectErrorDetail', () => {
  // The envelope a signed-out IDE's language server answers the quota RPC
  // with (HTTP 500), observed live 2026-11-25.
  const envelope = {
    code: 'internal',
    message:
      'internal: failed to get load code assist response: error getting token source: ' +
      'You are not logged into Antigravity. (error ID: 3F2A1B.9C8D7E:0001)',
  };

  it("surfaces the server's own message, minus the support error id", () => {
    expect(connectErrorDetail(envelope)).toBe(
      ': internal: failed to get load code assist response: error getting token source: You are not logged into Antigravity.',
    );
  });

  it('keeps a message that carries no error id', () => {
    expect(connectErrorDetail({ code: 'unavailable', message: 'server is starting' })).toBe(': server is starting');
  });

  it('is empty when the reply carried no usable message', () => {
    expect(connectErrorDetail(null)).toBe('');
    expect(connectErrorDetail('internal')).toBe('');
    expect(connectErrorDetail({ code: 'internal' })).toBe('');
    expect(connectErrorDetail({ message: '   ' })).toBe('');
    expect(connectErrorDetail({ message: 500 })).toBe('');
  });
});
