import {
  resolveCliTokens,
  resolveColabCli,
  resolveFlowCli,
  resolveOpenCodeGoCredentials,
  getProviderAuthMeta,
} from '@quota-watch/core';
import { type NextRequest } from 'next/server';
import { requireSession } from '@/lib/session';

/**
 * GET /api/auth/scan?slug=claude — detect whether reusable credentials for a
 * provider already exist on this machine.
 *
 * oauth-file providers: the CLI credential file (claude/codex/antigravity).
 * opencode-go: the community opencode-quota config file or env vars — found
 * credentials can be imported without retyping the cookie.
 */
export async function GET(request: NextRequest) {
  const denied = requireSession(request);
  if (denied) return denied;
  const slug = request.nextUrl.searchParams.get('slug');
  if (!slug) return Response.json({ error: 'slug required' }, { status: 400 });

  const meta = getProviderAuthMeta(slug);
  if (!meta) return Response.json({ error: `unknown provider: ${slug}` }, { status: 400 });

  // opencode-go: env vars / community CLI config file
  if (slug === 'opencode-go') {
    const creds = resolveOpenCodeGoCredentials({});
    if (!creds) {
      return Response.json({
        found: false,
        hint: '未找到现成凭据 — 手动填 Workspace ID + Auth Cookie，或配置过 @slkiser/opencode-quota 的话会被自动识别',
      });
    }
    return Response.json({
      found: true,
      source: creds.source,
      // safe to import server-side on connect; values never sent to the client
      importable: true,
    });
  }

  if (slug === 'colab') {
    const cli = resolveColabCli();
    if (!cli) {
      return Response.json({
        found: false,
        hint: meta.cliLoginHint ?? '安装并登录官方 `colab` CLI',
      });
    }
    return Response.json({ found: true, source: 'colab-cli' });
  }

  if (slug === 'flow') {
    const cli = resolveFlowCli();
    if (!cli) {
      return Response.json({
        found: false,
        hint: meta.cliLoginHint ?? '安装并配置 `flow` CLI（~/.local/bin/flow）',
      });
    }
    return Response.json({ found: true, source: 'flow-cli' });
  }

  // antigravity: read straight off the running IDE's language server — there
  // is no credential file to find (the CLI credential source was removed with
  // the cloud path). The scan only has to say "ready": without this the
  // generic lookup below always answered "not found", and the connect button
  // never appeared, so the channel could not be added from this page at all.
  if (slug === 'antigravity') {
    return Response.json({
      found: true,
      source: 'antigravity-ide',
      hint: '无需配置：打开 Antigravity 编辑器并保持登录即可',
    });
  }

  if (meta.authKind !== 'oauth-file') {
    return Response.json({ found: false, reason: 'not a file-based provider' });
  }

  const tokens = resolveCliTokens(slug);
  if (!tokens) {
    return Response.json({
      found: false,
      hint: meta.cliLoginHint ?? 'Run the official CLI to log in',
    });
  }

  return Response.json({
    found: true,
    source: tokens.source,
    account: tokens.extra?.email,
    expiresAt: tokens.expiresAt,
    expired: tokens.expiresAt ? tokens.expiresAt < Date.now() : false,
  });
}
