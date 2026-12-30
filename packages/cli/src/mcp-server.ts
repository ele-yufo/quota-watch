/**
 * mcp-server.ts — `quota-watch mcp`: MCP server over stdio for agent harnesses.
 *
 * Lets a main agent (Claude Code, Codex, …) read quota state and burn
 * predictions before dispatching work (`get_quota_overview`, `recommend_channel`)
 * and fetch real-time LibTV generation quotes + balance (`quote_libtv`).
 *
 * Quota overview/ranking come straight from the daemon's SQLite DB (not the
 * HTTPS API) so they still answer when the daemon is down, signalling staleness
 * via snapshot timestamps; WAL makes concurrent daemon/CLI/MCP access safe.
 * `quote_libtv` calls LibTV's live pricing calculator and (by default) live
 * balance endpoints, falling back to cached DB balance on transient failure.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  QuotaDB,
  predictConsumption,
  getProviderAuthMeta,
  loadAppConfig,
  withoutHiddenWindows,
  sortProvidersForDisplay,
  readLibtvCliCredentials,
  libtvProvider,
  quoteLibtvSingleModel,
  compareLibtvModels,
  summarizeLibtvBalance,
  computeLibtvAffordability,
  type HiddenWindows,
  type LibtvCredentials,
  type LibtvBalanceSummary,
  type LibtvQuoteParamsInput,
  type ProviderConfig,
} from '@quota-watch/core';

const JSON_CONTENT = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
});

const JSON_ERROR = (data: unknown) => ({
  ...JSON_CONTENT(data),
  isError: true as const,
});

/** How old a reading may be to still rank a throttled channel on it. */
const THROTTLED_TRUST_MS = 2 * 60 * 60_000;

function describeAge(ms: number): string {
  return ms < 60 * 60_000 ? `${Math.max(1, Math.round(ms / 60_000))}m` : `${(ms / 3600_000).toFixed(1)}h`;
}

interface WindowView {
  windowName: string;
  windowKind: string;
  used: number;
  total: number;
  unit: string;
  remainingPct: number;
  resetAt: string | null;
  asOf: string;
  prediction: {
    ratePerHour: number;
    exhaustionAt: string | null;
    /** Hours until exhaustion; null when burn is zero (never exhausts). */
    hoursRemaining: number | null;
    willExhaustBeforeReset: boolean;
  } | null;
}

function windowView(
  db: QuotaDB,
  providerId: string,
  w: {
    windowName: string;
    windowKind: string;
    used: number;
    total: number;
    unit: string;
    remainingPct: number;
    resetAt: string | null;
    timestamp: string;
  },
): WindowView {
  let prediction: WindowView['prediction'] = null;
  if (w.total > 0 && w.unit === 'percent') {
    const history = db.getSnapshots(
      providerId,
      w.windowName,
      new Date(Date.now() - 6 * 3600_000).toISOString(),
    );
    if (history.length >= 2) {
      const p = predictConsumption(history, w.used, w.total, w.resetAt);
      prediction = {
        ratePerHour: Math.round(p.ratePerHour * 100) / 100,
        exhaustionAt: p.exhaustionAt,
        // Infinity serializes to JSON `null` anyway — emit null explicitly so
        // the declared shape matches the wire.
        hoursRemaining: Number.isFinite(p.hoursRemaining)
          ? Math.round(p.hoursRemaining * 10) / 10
          : null,
        willExhaustBeforeReset: p.willExhaustBeforeReset,
      };
    }
  }
  return { ...w, asOf: w.timestamp, prediction };
}

export interface CreateMcpServerOptions {
  /** Override LibTV credential resolution (tests). */
  resolveLibtvCredentials?: () => LibtvCredentials | null;
}

function defaultResolveLibtvCredentials(db: QuotaDB): LibtvCredentials | null {
  const cli = readLibtvCliCredentials();
  if (cli?.accessToken) {
    return {
      token: cli.accessToken,
      ...(cli.extra?.webid ? { webid: cli.extra.webid } : {}),
    };
  }
  const row = db.listProviders().find((p) => p.provider === 'libtv' && p.enabled);
  const token = row?.credentials.token?.trim();
  if (!token) return null;
  const webid = row?.credentials.webid?.trim();
  return { token, ...(webid ? { webid } : {}) };
}

async function resolveLibtvBalance(
  db: QuotaDB,
  creds: LibtvCredentials,
  live: boolean,
): Promise<{ balance: LibtvBalanceSummary | null; balanceNote?: string }> {
  if (live) {
    const config: ProviderConfig = {
      id: 'libtv',
      provider: 'libtv',
      displayName: 'LibTV',
      credentials: { token: creds.token, ...(creds.webid ? { webid: creds.webid } : {}) },
      enabled: true,
      createdAt: '',
      updatedAt: '',
    };
    const quota = await libtvProvider.fetchQuota(config);
    if (quota.status === 'ok') {
      return {
        balance: summarizeLibtvBalance(quota.windows, quota.plan, 'live', quota.fetchedAt),
      };
    }
    const fallback = readCachedLibtvBalance(db);
    return {
      balance: fallback,
      balanceNote: `live balance fetch failed (${quota.error ?? quota.status})${fallback ? '; showing cached DB balance' : ''}`,
    };
  }
  return { balance: readCachedLibtvBalance(db) };
}

function readCachedLibtvBalance(db: QuotaDB): LibtvBalanceSummary | null {
  const libtvRow = db.listProviders().find((p) => p.provider === 'libtv' && p.enabled);
  if (!libtvRow) return null;
  const windows = db.getLatestSnapshots().filter((s) => s.providerId === libtvRow.id);
  if (windows.length === 0) return null;
  const poll = db.getPollState(libtvRow.id);
  const asOf =
    poll?.lastOkAt ??
    windows.reduce((latest, w) => (w.timestamp > latest ? w.timestamp : latest), windows[0]!.timestamp);
  return summarizeLibtvBalance(windows, poll?.plan ?? null, 'cached_db', asOf);
}

/**
 * `hiddenWindows` (app config) keeps a window out of both the overview and the
 * ranking — a family the user no longer watches must not drag its channel's
 * dispatch score down either.
 */
export function createMcpServer(
  db: QuotaDB,
  hiddenWindows?: HiddenWindows,
  options?: CreateMcpServerOptions,
): McpServer {
  const server = new McpServer({
    name: 'quota-watch',
    version: '0.1.0',
  });

  server.registerTool(
    'get_quota_overview',
    {
      description:
        'All configured AI channels (or one filtered by `provider`) with current quota windows, ' +
        'remaining %, reset times, and burn predictions. `asOf` is when the daemon last polled ' +
        'that window — check it before trusting the numbers.',
      inputSchema: {
        provider: z
          .string()
          .optional()
          .describe('optional filter matching provider type, id prefix, or display name (e.g. "libtv", "dreamina", "claude")'),
      },
    },
    async ({ provider }) => {
      const allSnapshots = db.getLatestSnapshots();
      const snapshots = withoutHiddenWindows(allSnapshots, hiddenWindows);
      const hidden = db.hiddenFallbackProviderIds(allSnapshots);
      // Same provider order as the daemon API and web dashboard, including
      // channels that have no reading yet.
      let providers = sortProvidersForDisplay(
        db.listProviders().filter((p) => p.enabled && !hidden.has(p.id)),
        snapshots,
      );
      if (provider?.trim()) {
        const wanted = provider.trim().toLowerCase();
        providers = providers.filter(
          (p) =>
            p.id.toLowerCase() === wanted ||
            p.id.toLowerCase().startsWith(wanted) ||
            p.provider.toLowerCase() === wanted ||
            p.displayName.toLowerCase().includes(wanted),
        );
      }
      const out = providers.map((p) => ({
        providerId: p.id,
        displayName: p.displayName,
        providerType: p.provider,
        lastPoll: db.getPollState(p.id),
        windows: snapshots
          .filter((s) => s.providerId === p.id)
          .map((w) => windowView(db, p.id, w)),
      }));
      return JSON_CONTENT(out);
    },
  );

  server.registerTool(
    'recommend_channel',
    {
      description:
        'Rank channels by dispatch headroom for a new task. Score = session-window ' +
        'remaining% (window reset imminent penalized), tie-broken by weekly remaining%. ' +
        'Channels with no data or expired auth are excluded. Returns the ranking with ' +
        'reasons — the final call stays with you.',
      inputSchema: {
        min_remaining_pct: z
          .number()
          .min(0)
          .max(100)
          .optional()
          .describe('drop channels below this session remaining% (default 10)'),
        prefer: z
          .string()
          .optional()
          .describe('substring matched against provider id/type, e.g. "claude" — preferred channels rank first when they clear the floor'),
      },
    },
    async ({ min_remaining_pct, prefer }) => {
      const floor = min_remaining_pct ?? 10;
      const allSnapshots = db.getLatestSnapshots();
      const snapshots = withoutHiddenWindows(allSnapshots, hiddenWindows);
      const hidden = db.hiddenFallbackProviderIds(allSnapshots);
      const providers = db.listProviders().filter((p) => p.enabled && !hidden.has(p.id));

      const ranked = providers.map((p) => {
        // Media-generation credits (LibTV) and compute units (Colab) are not
        // model-dispatch headroom: their windows would otherwise rank against coding plans.
        const authMeta = getProviderAuthMeta(p.provider);
        if (authMeta?.dispatchable === false) {
          return {
            providerId: p.id,
            displayName: p.displayName,
            providerType: p.provider,
            score: null,
            reasons: [
              authMeta.nonDispatchReason ??
                'not a model-dispatch channel — quota is media-generation credits',
            ],
          };
        }
        const windows = snapshots.filter((s) => s.providerId === p.id);
        // Multiple windows can share a kind (Antigravity: two weekly buckets).
        // The binding constraint is the WORST of each kind, not the first hit.
        const worstOf = (kind: string) => {
          const same = windows.filter((w) => w.windowKind === kind);
          return same.length ? same.reduce((a, b) => (a.remainingPct <= b.remainingPct ? a : b)) : undefined;
        };
        const session = worstOf('session');
        const day = worstOf('day');
        const week = worstOf('week');
        const month = worstOf('month');
        const anchor = session ?? day ?? week ?? month ?? null;

        const reasons: string[] = [];
        let score: number | null = null;
        // Freshness comes from provider_poll_state (every poll attempt), NOT
        // the snapshot timestamp — snapshots are change-only, so a quiet
        // channel's value timestamp can be hours old while polling is fine.
        const poll = db.getPollState(p.id);
        const pollAgeMs = poll ? Date.now() - new Date(poll.lastPollAt).getTime() : Infinity;
        // A throttled upstream is a wait, not a failure (Claude's usage
        // endpoint throttles for up to an hour at a time): rank on the last
        // reading while it is still recent enough to dispatch on, and say
        // so. Older than that it is excluded like any other stale channel.
        const throttled = poll?.lastStatus === 'rate_limited';
        // The reading dates from the last SUCCESSFUL poll. Snapshot rows are
        // change-only — their time is when the value last moved — so a channel
        // sitting at the same figure all day looked ten hours stale the moment
        // it was first throttled, and left the ranking on the spot. (Channels
        // with no successful poll on record yet: the rows are all there is.)
        const readingAgeMs = throttled
          ? Date.now() -
            (poll?.lastOkAt
              ? Date.parse(poll.lastOkAt)
              : Math.max(...windows.map((w) => new Date(w.timestamp).getTime())))
          : 0;
        if (!anchor) {
          reasons.push('no quota data yet (等待采集)');
        } else if (pollAgeMs > 10 * 60_000) {
          // For a throttled channel too: while the daemon lives it re-stamps
          // every poll, wait or not — exempting the wait let a dead daemon
          // keep vouching for its last reading for two hours.
          reasons.push(
            poll
              ? `daemon hasn't polled since ${poll.lastPollAt} — data untrustworthy`
              : 'never polled — daemon may be down',
          );
        } else if (throttled && readingAgeMs > THROTTLED_TRUST_MS) {
          reasons.push(
            `upstream rate limit; last reading ${describeAge(readingAgeMs)} old — excluded`,
          );
        } else if (poll?.lastStatus === 'error' || poll?.lastStatus === 'auth_expired') {
          reasons.push(
            poll.lastStatus === 'auth_expired'
              ? `login expired — sign in again (${poll.lastError ?? 'unknown'})`
              : `last poll failed: ${poll.lastError ?? 'unknown'}`,
          );
        } else {
          score = anchor.remainingPct;
          reasons.push(
            `${anchor.windowName} ${anchor.remainingPct.toFixed(0)}% remaining`,
          );
          if (throttled) {
            reasons.push(
              `upstream rate limit — reading is ${describeAge(readingAgeMs)} old` +
                (poll?.lastError ? ` (${poll.lastError})` : ''),
            );
          }
          if (anchor.resetAt) {
            const msLeft = new Date(anchor.resetAt).getTime() - Date.now();
            if (msLeft > 0 && msLeft < 3600_000) {
              score -= 10; // resetting within the hour — headroom replenishes soon
              reasons.push('resets within 1h (headroom replenishes soon)');
            }
          }
          // Tighter long windows each bleed score — one penalty per window
          // kind (the old explicit weekly block double-charged with the loop).
          for (const [w, label] of [
            [day, 'daily'],
            [week, 'weekly'],
            [month, 'monthly'],
          ] as const) {
            if (w && w.remainingPct < anchor.remainingPct) {
              score -= (anchor.remainingPct - w.remainingPct) / 10;
              reasons.push(`${label} tighter at ${w.remainingPct.toFixed(0)}%`);
            }
          }
          if (prefer && (p.id.includes(prefer) || p.provider.includes(prefer))) {
            score += 5;
            reasons.push(`matches prefer="${prefer}"`);
          }
          if (anchor.remainingPct < floor) {
            score = null;
            reasons.push(`below floor (${floor}%) — excluded`);
          }
          // A fresh session on an exhausted day/week/month is NOT headroom:
          // the longer windows gate total dispatch, so any of them below the
          // floor excludes too.
          const gated = [day, week, month].find(
            (w) => w && w.remainingPct < floor,
          );
          if (score !== null && gated) {
            score = null;
            reasons.push(
              `${gated.windowName} below floor (${gated.remainingPct.toFixed(0)}%) — excluded`,
            );
          }
        }

        return {
          providerId: p.id,
          displayName: p.displayName,
          providerType: p.provider,
          score,
          reasons,
        };
      });

      ranked.sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity));
      return JSON_CONTENT({
        floor,
        recommendation: ranked.find((r) => r.score !== null)?.providerId ?? null,
        ranking: ranked,
      });
    },
  );

  server.registerTool(
    'quote_libtv',
    {
      description:
        'Real-time LibTV credit quote and live balance check — calls the same pricing calculator ' +
        'as the LibTV web canvas (reflects live promos/discounts and per-mode billing; read-only, ' +
        'never generates or spends credits). Pass `model` for one exact quote with supported options, ' +
        'or omit `model` (or pass `models` / `query`) to compare live prices across models side-by-side.',
      inputSchema: {
        model: z
          .string()
          .optional()
          .describe('LibTV modelKey or display name (e.g. "star-video2.6", "Seedance 2.6", "MAGI-2", "Wan 3.0"). Omit to compare models.'),
        models: z
          .array(z.string())
          .optional()
          .describe('Explicit list of model keys/names to compare side-by-side'),
        type: z
          .enum(['video', 'image', 'audio', 'text'])
          .optional()
          .describe('Model modality (defaults to "video" when comparing; inferred when `model` is set)'),
        query: z
          .string()
          .optional()
          .describe('Substring filter in comparison mode (e.g. "seedance", "kling", "wan")'),
        resolution: z
          .string()
          .optional()
          .describe('Resolution or image quality tier, case-insensitive (e.g. "480p", "720p", "1080p", "4k", "2K")'),
        duration: z
          .number()
          .positive()
          .optional()
          .describe('Output duration in seconds (e.g. 5, 10, 15)'),
        mode_type: z
          .string()
          .optional()
          .describe('Generation mode (e.g. "text2video", "singleImage2video", "frames2video", "mixed2video")'),
        enable_sound: z
          .boolean()
          .optional()
          .describe('Enable/disable generated audio on video models that expose a sound toggle'),
        ratio: z
          .string()
          .optional()
          .describe('Aspect ratio (e.g. "16:9", "9:16", "1:1", "adaptive")'),
        count: z
          .number()
          .int()
          .min(1)
          .max(16)
          .optional()
          .describe('Batch output count (default 1)'),
        ref_video_duration_sec: z
          .number()
          .positive()
          .optional()
          .describe('Total reference video duration in seconds — switches to a reference-video mode (e.g. mixed2video) and reflects models that bill ref-video seconds and per-mode discounts'),
        ref_video_urls: z
          .array(z.url({ protocol: /^https?$/ }))
          .min(1)
          .max(20)
          .optional()
          .describe('Real uploaded http(s) reference video URL(s) (e.g. from `libtv upload`). Required for models whose backend probes actual video duration (such as Lib Video M2 / lib-inspire-video2). Pass `ref_video_duration_sec` alongside it so non-probing models also include ref-video seconds.'),
        ref_image_count: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Number of reference images (switches to singleImage2video/frames2video/image2video/image2image unless mode_type, ref video, or ref audio is set)'),
        ref_audio_duration_sec: z
          .number()
          .positive()
          .optional()
          .describe('Total reference audio duration in seconds (for audio2video / mixed2video)'),
        prompt_chars: z
          .number()
          .int()
          .min(1)
          .max(20_000)
          .optional()
          .describe('Approximate prompt character count (relevant for character-billed TTS audio models)'),
        extra_params: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Additional raw model-specific params (e.g. { thinkingLevel: "HIGH" })'),
        sort_by: z
          .enum(['catalog', 'price'])
          .optional()
          .describe('Sort order in comparison mode: "catalog" (default) or "price" (lowest credits first)'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Max models to quote in comparison mode (default 15, max 50)'),
        live_balance: z
          .boolean()
          .optional()
          .describe('Fetch real-time LibTV credit balance alongside the quote (default true; false uses cached DB snapshot)'),
      },
    },
    async (args) => {
      const creds = options?.resolveLibtvCredentials
        ? options.resolveLibtvCredentials()
        : defaultResolveLibtvCredentials(db);
      if (!creds) {
        return JSON_ERROR({
          ok: false,
          status: 'not_configured',
          error: 'LibTV login not found at ~/.libtv/credentials.json — run `libtv login web`',
        });
      }

      const params: LibtvQuoteParamsInput = {
        ...(args.resolution !== undefined ? { resolution: args.resolution } : {}),
        ...(args.duration !== undefined ? { duration: args.duration } : {}),
        ...(args.mode_type !== undefined ? { modeType: args.mode_type } : {}),
        ...(args.enable_sound !== undefined ? { enableSound: args.enable_sound } : {}),
        ...(args.ratio !== undefined ? { ratio: args.ratio } : {}),
        ...(args.count !== undefined ? { count: args.count } : {}),
        ...(args.ref_video_duration_sec !== undefined
          ? { refVideoDurationSec: args.ref_video_duration_sec }
          : {}),
        ...(args.ref_video_urls !== undefined ? { refVideoUrls: args.ref_video_urls } : {}),
        ...(args.ref_image_count !== undefined ? { refImageCount: args.ref_image_count } : {}),
        ...(args.ref_audio_duration_sec !== undefined
          ? { refAudioDurationSec: args.ref_audio_duration_sec }
          : {}),
        ...(args.prompt_chars !== undefined ? { promptChars: args.prompt_chars } : {}),
        ...(args.extra_params !== undefined ? { extraParams: args.extra_params } : {}),
      };

      const wantLiveBalance = args.live_balance ?? true;
      const compareModelsList =
        args.models && args.models.length > 0
          ? args.model
            ? [args.model, ...args.models]
            : args.models
          : undefined;

      // Single-model mode when `model` is set and `models` is not.
      if (args.model && !compareModelsList) {
        const [quoteRes, balRes] = await Promise.all([
          quoteLibtvSingleModel(creds, args.model, params, args.type),
          resolveLibtvBalance(db, creds, wantLiveBalance),
        ]);
        if (!quoteRes.ok) {
          return JSON_ERROR({
            ok: false,
            status: quoteRes.status,
            error: quoteRes.error,
            ...(quoteRes.candidates ? { candidates: quoteRes.candidates } : {}),
            ...(balRes.balance ? { balance: balRes.balance } : {}),
            ...(balRes.balanceNote ? { balanceNote: balRes.balanceNote } : {}),
          });
        }
        const entry = quoteRes.data;
        const affordability = computeLibtvAffordability(
          entry.quote.credits,
          balRes.balance?.usableCredits ?? null,
        );
        return JSON_CONTENT({
          ok: true,
          mode: 'single',
          ...entry,
          balance: balRes.balance,
          ...(balRes.balanceNote ? { balanceNote: balRes.balanceNote } : {}),
          affordability,
        });
      }

      // Comparison mode
      const [cmpRes, balRes] = await Promise.all([
        compareLibtvModels(creds, {
          type: args.type,
          query: args.query,
          models: compareModelsList,
          params,
          sortBy: args.sort_by,
          limit: args.limit,
        }),
        resolveLibtvBalance(db, creds, wantLiveBalance),
      ]);
      if (!cmpRes.ok) {
        return JSON_ERROR({
          ok: false,
          status: cmpRes.status,
          error: cmpRes.error,
          ...(balRes.balance ? { balance: balRes.balance } : {}),
          ...(balRes.balanceNote ? { balanceNote: balRes.balanceNote } : {}),
        });
      }
      const usableCredits = balRes.balance?.usableCredits ?? null;
      return JSON_CONTENT({
        ok: true,
        mode: 'compare',
        type: cmpRes.data.type,
        totalMatched: cmpRes.data.totalMatched,
        balance: balRes.balance,
        ...(balRes.balanceNote ? { balanceNote: balRes.balanceNote } : {}),
        models: cmpRes.data.quoted.map((entry) => ({
          modelKey: entry.modelKey,
          modelName: entry.modelName,
          type: entry.type,
          pricingRule: entry.pricingRule,
          labels: entry.labels,
          vip: entry.vip,
          quote: entry.quote,
          effectiveParams: entry.effectiveParams,
          ...(entry.warnings ? { warnings: entry.warnings } : {}),
          affordability: computeLibtvAffordability(entry.quote.credits, usableCredits),
        })),
        ...(cmpRes.data.skipped.length > 0 ? { skipped: cmpRes.data.skipped } : {}),
      });
    },
  );

  server.registerTool(
    'get_token_usage',
    {
      description:
        'LLM token consumption aggregated across all tracked hosts and local CLI/agent logs ' +
        '(Claude, Codex, Antigravity, GLM, Command Code, OpenCode Go, Kimi, Grok). Returns totals, ' +
        'daily trend, per-provider, per-model, per-project, and per-host breakdowns (with fresh input, ' +
        'output, cache read/write, reasoning counts, cost-normalized equivalent tokens, and estimated ' +
        'public API-equivalent USD cost).',
      inputSchema: {
        range: z
          .enum(['today', '7d', '30d', 'all'])
          .optional()
          .describe('Time window (default "7d")'),
        provider: z
          .string()
          .optional()
          .describe('Optional provider slug filter (e.g. "claude", "codex", "antigravity", "glm-cn")'),
        host: z
          .string()
          .optional()
          .describe('Optional host filter (e.g. "MacBook-Pro", "2080TI", "R7H255", "ZFlow13", "4090D")'),
        tz_offset_min: z
          .number()
          .int()
          .min(-840)
          .max(840)
          .optional()
          .describe('Local UTC offset in minutes for "today" & daily buckets (defaults to server local timezone)'),
      },
    },
    async ({ range, provider, host, tz_offset_min }) => {
      const summary = db.queryTokenSummary({
        range: range ?? '7d',
        provider,
        host,
        tzOffsetMin: tz_offset_min,
      });
      return JSON_CONTENT(summary);
    },
  );

  return server;
}

export async function runMcpServer(): Promise<void> {
  const db = new QuotaDB(); // default ~/.quota-watch/data.db

  const server = createMcpServer(db, loadAppConfig().hiddenWindows);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
