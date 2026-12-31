import {
  QuotaDB,
  PROVIDER_AUTH_META,
  getProviderAuthMeta,
  resolveOpenCodeGoCredentials,
  readShellEnvVar,
  loadAppConfig,
  type ProviderConfig,
} from '@quota-watch/core';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { type NextRequest } from 'next/server';
import { fetchDaemon } from '@/lib/daemon-fetch';
import { requireSession } from '@/lib/session';

const DB_PATH = join(homedir(), '.quota-watch', 'data.db');

/**
 * Best-effort poke to the running daemon so a newly connected or re-enabled
 * channel is reconciled and polled immediately instead of showing a pre-pause
 * stale snapshot (or "等待采集") for up to 30s + one poll interval.
 * Never fails the provider write when the daemon is offline or slow.
 */
async function triggerDaemonPoll(providerId: string): Promise<void> {
  try {
    const config = loadAppConfig();
    await fetchDaemon(
      config.api.port,
      `/poll?provider=${encodeURIComponent(providerId)}`,
      {
        method: 'POST',
        token: config.api.token,
        timeoutMs: 8_000,
      },
    );
  } catch {
    /* daemon offline or config unreadable — scheduler reconcile will pick it up */
  }
}

/** Open the DB as JSON-500 on failure — a raw throw renders an HTML error page. */
function openDb(): QuotaDB | Response {
  try {
    return new QuotaDB(DB_PATH);
  } catch (err) {
    return Response.json(
      { error: `database unavailable: ${err instanceof Error ? err.message : String(err)}` },
      { status: 500 },
    );
  }
}

/** GET — list provider auth metadata + currently configured providers. */
export async function GET(req: Request) {
  const denied = requireSession(req);
  if (denied) return denied;
  const db = openDb();
  if (db instanceof Response) return db;
  try {
    const configured = db.listProviders().map((p) => ({
      id: p.id,
      provider: p.provider,
      displayName: p.displayName,
      enabled: p.enabled,
      // never ship stored credential VALUES to the client — field names only
      credentialKeys: Object.keys(p.credentials),
    }));
    return Response.json({ meta: PROVIDER_AUTH_META, configured });
  } finally {
    db.close();
  }
}

/**
 * POST — add/update a provider.
 * api-key providers send `credentials: {field: value}` matching meta.fields
 * (legacy single `apiKey` body still accepted). oauth-file providers store
 * empty credentials — the adapter reads the CLI file at fetch time.
 */
export async function POST(request: NextRequest) {
  const denied = requireSession(request);
  if (denied) return denied;
  const body = await request.json().catch(() => ({}));
  const { id, slug, displayName, apiKey, credentials: bodyCredentials, autoImport } = body as {
    id?: string;
    slug?: string;
    displayName?: string;
    apiKey?: string;
    credentials?: Record<string, string>;
    autoImport?: boolean;
  };
  if (!slug) return Response.json({ error: 'slug required' }, { status: 400 });
  if (id !== undefined && (typeof id !== 'string' || !id.trim())) {
    return Response.json({ error: 'invalid provider id' }, { status: 400 });
  }
  const meta = getProviderAuthMeta(slug);
  if (!meta) return Response.json({ error: `unknown provider: ${slug}` }, { status: 400 });

  const credentials: Record<string, string> = {};
  if (slug === 'opencode-go' && autoImport && body?.source !== 'env') {
    // pull detected env/community-CLI credentials server-side; the values
    // never round-trip through the browser
    const detected = resolveOpenCodeGoCredentials({});
    if (!detected) {
      return Response.json({ error: 'no importable opencode-go credentials found' }, { status: 400 });
    }
    credentials.workspaceId = detected.workspaceId;
    credentials.authCookie = detected.authCookie;
  } else if (meta.envVar && autoImport) {
    // one-click import from ~/.shell_env (launchd services never see the
    // user's shell env, so the value is copied into the DB once here)
    const value = readShellEnvVar(meta.envVar);
    if (!value) {
      return Response.json({ error: `~/.shell_env 里没有 ${meta.envVar}` }, { status: 400 });
    }
    credentials[meta.fields?.[0]?.key ?? 'apiKey'] = value;
  } else if (meta.authKind === 'api-key') {
    const fields = meta.fields ?? [{ key: 'apiKey', label: 'API Key' }];
    // The API key and legacy workspace cookie are alternative methods.
    const withKey = Boolean(bodyCredentials?.apiKey || apiKey);
    const required = slug !== 'opencode-go'
      ? fields
      : fields.filter((f) => (f.key === 'apiKey') === withKey);
    for (const field of required) {
      const value = bodyCredentials?.[field.key] ?? (required.length === 1 ? apiKey : undefined);
      if (typeof value !== 'string' || !value.trim()) {
        return Response.json({ error: `${field.key} required` }, { status: 400 });
      }
      credentials[field.key] = value.trim();
    }
  } else {
    // oauth-file: the token is resolved from the CLI store at fetch time,
    // while optional provider settings may be stored.
    for (const field of meta.fields ?? []) {
      const raw = bodyCredentials?.[field.key];
      if (raw === undefined || raw === null) continue;
      // a number sent by an API client used to reach `.trim()` and answer 500
      if (typeof raw !== 'string') {
        return Response.json({ error: `${field.label}：要填文本` }, { status: 400 });
      }
      if (raw.trim()) credentials[field.key] = raw.trim();
    }
    if (slug === 'colab') {
      // A setup page opened before the fields were retired can still submit
      // them. Saving them silently would look like a successful save while
      // nothing is stored; say they are gone instead.
      // Empty strings / null are "not filled in" — an old page may still send
      // them for an untouched field. Anything else (a real value, or a
      // non-text value such as an array) is rejected before it reaches the DB.
      const retired = ['monthlyCu', 'resetDay'].filter((key) => {
        const value = bodyCredentials?.[key] as unknown;
        if (value === undefined || value === null) return false;
        if (typeof value === 'string') return value.trim() !== '';
        return true;
      });
      if (retired.length > 0) {
        return Response.json(
          {
            error:
              'Colab 的每月 CU 额度和重置日已停用：Colab 没有固定重置日，只显示实时余额。请刷新页面后重试',
          },
          { status: 400 },
        );
      }
    }
  }

  const now = new Date().toISOString();
  const config = {
    id: randomUUID(),
    provider: slug,
    displayName: displayName || meta.displayName,
    credentials,
    enabled: true,
    createdAt: now,
    updatedAt: now,
  };
  const db = openDb();
  if (db instanceof Response) return db;
  let saved: ProviderConfig = config;
  let status = 201;
  try {
    // Select by account, not provider type. Legacy clients can continue
    // saving by slug when it maps to a single configured account.
    const matching = db.listProviders().filter((p) => p.provider === slug);
    if (!id && matching.length > 1) {
      return Response.json({error: '同类服务有多个账户，请选择要更新的账户'}, {status: 409});
    }
    const existing = id ? matching.find((p) => p.id === id) : matching[0];
    if (id && !existing) {
      return Response.json({error: '该渠道已移除，请刷新后重试'}, {status: 404});
    }
    if (existing) {
      // re-configuring: update credentials in place (don't 409 — that stranded
      // users who re-typed a key, since the old row stayed with stale creds)
      saved = {
        ...existing,
        displayName: displayName || existing.displayName,
        credentials,
        updatedAt: new Date().toISOString(),
      };
      status = 200;
      db.upsertProvider(saved);
    } else {
      db.upsertProvider(config);
    }
  } finally {
    db.close();
  }
  if (saved.enabled) {
    await triggerDaemonPoll(saved.id);
  }
  return Response.json({ ...saved, credentials: undefined }, { status });
}

/** DELETE — remove a provider by id. */
export async function DELETE(request: NextRequest) {
  const denied = requireSession(request);
  if (denied) return denied;
  const id = request.nextUrl.searchParams.get('id');
  if (!id) return Response.json({ error: 'id required' }, { status: 400 });
  let db: QuotaDB;
  try {
    db = new QuotaDB(DB_PATH);
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : 'db open failed' },
      { status: 500 },
    );
  }
  try {
    db.deleteProvider(id);
    return Response.json({ ok: true });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : 'delete failed' },
      { status: 500 },
    );
  } finally {
    db.close();
  }
}

/**
 * PATCH — flip a provider's enabled switch. Disabled providers are neither
 * polled (the scheduler drops them within one 30s reconcile tick) nor shown
 * on the dashboard. Credentials stay stored so re-enabling is one click.
 */
export async function PATCH(request: NextRequest) {
  const denied = requireSession(request);
  if (denied) return denied;
  const body = await request.json().catch(() => ({}));
  const { id, enabled } = body as { id?: string; enabled?: boolean };
  if (!id || typeof enabled !== 'boolean') {
    return Response.json({ error: 'id and boolean enabled required' }, { status: 400 });
  }
  const db = openDb();
  if (db instanceof Response) return db;
  try {
    const existing = db.getProvider(id);
    if (!existing) return Response.json({ error: 'not found' }, { status: 404 });
    db.upsertProvider({ ...existing, enabled, updatedAt: new Date().toISOString() });
  } finally {
    db.close();
  }
  // Re-enabling a previously paused channel should pull a fresh reading right
  // away rather than serving its pre-pause snapshot until the next reconcile.
  if (enabled) {
    await triggerDaemonPoll(id);
  }
  return Response.json({ ok: true, enabled });
}
