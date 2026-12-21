/**
 * mcp-server.ts — `quota-watch mcp`: MCP server over stdio for agent harnesses.
 *
 * Lets a main agent (Claude Code, Codex, …) read quota state and burn
 * predictions before dispatching work: "which channel has headroom for this ticket?" is
 * the motivating question — see recommend_channel.
 *
 * Data comes straight from the daemon's SQLite DB, NOT the HTTPS API: the MCP server must still answer when the
 * daemon is down — staleness is signalled via snapshot timestamps, and the
 * caller can decide. WAL makes concurrent daemon/CLI/MCP access safe.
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
  type HiddenWindows,
} from '@quota-watch/core';

const JSON_CONTENT = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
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

/**
 * `hiddenWindows` (app config) keeps a window out of both the overview and the
 * ranking — a family the user no longer watches must not drag its channel's
 * dispatch score down either.
 */
export function createMcpServer(db: QuotaDB, hiddenWindows?: HiddenWindows): McpServer {
  const server = new McpServer({
    name: 'quota-watch',
    version: '0.1.0',
  });

  server.registerTool(
    'get_quota_overview',
    {
      description:
        'All configured AI channels with current quota windows, remaining %, reset times, ' +
        'and burn predictions. `asOf` is when the daemon last polled that window — check it ' +
        'before trusting the numbers.',
      inputSchema: {},
    },
    async () => {
      const allSnapshots = db.getLatestSnapshots();
      const snapshots = withoutHiddenWindows(allSnapshots, hiddenWindows);
      const hidden = db.hiddenFallbackProviderIds(allSnapshots);
      // Same provider order as the daemon API and web dashboard, including
      // channels that have no reading yet.
      const providers = sortProvidersForDisplay(
        db.listProviders().filter((p) => p.enabled && !hidden.has(p.id)),
        snapshots,
      );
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

  return server;
}

export async function runMcpServer(): Promise<void> {
  const db = new QuotaDB(); // default ~/.quota-watch/data.db

  const server = createMcpServer(db, loadAppConfig().hiddenWindows);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
