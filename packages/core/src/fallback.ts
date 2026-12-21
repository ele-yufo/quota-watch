/**
 * fallback.ts — display selection for the wrapper's OpenCode Go → Command Code
 * GOAT fallback pair.
 *
 * The Claude Code wrapper (opencode-go / deepseek) checks both backends on
 * launch: OpenCode Go is primary while all three meters (5h/week/month) have
 * remaining quota; otherwise Command Code GOAT is used when available. Both
 * are still polled here; this only decides which card the dashboard, CLI and
 * MCP should show, so the monitor mirrors what the wrapper would pick without
 * routing traffic itself.
 */

/** One provider's state with the window fields the decision needs. */
export interface FallbackProviderState {
  id: string;
  providerType: string;
  enabled: boolean;
  /** Poll status from provider_poll_state, or null before any poll. */
  lastStatus: string | null;
  /** Last poll attempt time; stale status is treated as unknown. Optional for pure callers. */
  lastPollAt?: string | null;
  windows: ReadonlyArray<{
    windowKind: string;
    used: number;
    total: number;
    /** Unrounded share from the provider (captures sub-cent OpenCode Go usage). */
    remainingPct?: number;
    /** Saved window unit; required OpenCode Go windows must come from the USD status API. */
    unit?: string;
  }>;
}

const OPENCODE_GO = 'opencode-go';
const COMMANDCODE = 'commandcode';
/** Same staleness bound the MCP recommendation applies to poll state. */
const POLL_FRESH_MS = 10 * 60_000;

/** Mirrors the wrapper's meter check. remainingPct is exact when present
 *  (OpenCode Go rounds displayed dollars to cents, which can look exhausted
 *  at $11.996/$12); fall back to total-used for older/percent rows. */
function windowHasRoom(w: { used: number; total: number; remainingPct?: number }): boolean {
  if (typeof w.remainingPct === 'number' && Number.isFinite(w.remainingPct)) {
    return w.remainingPct > 0;
  }
  return Number.isFinite(w.used) && Number.isFinite(w.total) && w.total > 0 && w.total - w.used > 0;
}

/**
 * true  = backend has quota (all required windows clear, optional windows clear)
 * false = one of its windows is exhausted
 * null  = no reading yet / last poll failed / required windows missing
 *         (wrapper treats this as an unavailable backend too)
 */
function availability(
  provider: FallbackProviderState,
  requiredKinds: readonly string[],
  optionalKinds: readonly string[] = [],
  requireUsd = false,
): boolean | null {
  if (!provider.enabled || provider.lastStatus !== 'ok') return null;
  // The wrapper's OpenCode check reads /console/api/go/status; a percent
  // window means our adapter fell back to /zen/go/v1/usage or the dashboard
  // scrape, which cannot say the wrapper's status check would succeed.
  if (requireUsd && provider.windows.some((w) => w.unit !== undefined && w.unit !== 'usd')) {
    return null;
  }
  if (provider.lastPollAt !== undefined) {
    const polledMs = provider.lastPollAt ? Date.parse(provider.lastPollAt) : NaN;
    if (!Number.isFinite(polledMs) || Date.now() - polledMs > POLL_FRESH_MS) return null;
  }
  const byKind = new Map<string, FallbackProviderState['windows'][number][]>();
  for (const w of provider.windows) {
    const list = byKind.get(w.windowKind) ?? [];
    list.push(w);
    byKind.set(w.windowKind, list);
  }
  for (const kind of requiredKinds) {
    const list = byKind.get(kind);
    if (!list || list.length === 0) return null;
    if (list.some((w) => !windowHasRoom(w))) return false;
  }
  for (const kind of optionalKinds) {
    const list = byKind.get(kind);
    if (list && list.some((w) => !windowHasRoom(w))) return false;
  }
  return true;
}

/**
 * Provider ids to hide from display because the wrapper pair resolves to the
 * other one. Only an enabled single OpenCode Go + single Command Code pair is
 * managed; manual switches and other providers pass through untouched.
 *
 * Mirrors the wrapper's resolution order:
 *   OpenCode Go usable → OpenCode Go
 *   Command Code usable → Command Code
 *   OpenCode Go unknown → OpenCode Go (wrapper keeps primary when its status
 *   cannot be read and Command Code is not confirmed usable)
 *   Command Code unknown → Command Code (only reached when OpenCode Go is
 *   confirmed exhausted)
 *   both confirmed exhausted → show both (the wrapper reports exhausted)
 */
export function hiddenFallbackProviderIds(
  providers: readonly FallbackProviderState[],
): Set<string> {
  const hidden = new Set<string>();
  const enabled = providers.filter((p) => p.enabled);
  const primary = enabled.filter((p) => p.providerType === OPENCODE_GO);
  const fallback = enabled.filter((p) => p.providerType === COMMANDCODE);
  if (primary.length !== 1 || fallback.length !== 1) return hidden;

  const p = primary[0]!;
  const f = fallback[0]!;
  const opencode = availability(p, ['session', 'week', 'month'], [], true);
  const commandcode = availability(f, ['session', 'week'], ['month']);

  if (opencode === true) hidden.add(f.id);
  else if (commandcode === true) hidden.add(p.id);
  else if (opencode === null) hidden.add(f.id);
  else if (commandcode === null) hidden.add(p.id);

  // Never hide a channel whose login is dead: the user needs its alert to
  // know the other backend/fallback is broken (and why it may not switch).
  for (const id of [...hidden]) {
    const ch = providers.find((x) => x.id === id);
    if (ch?.lastStatus === 'auth_expired') hidden.delete(id);
  }
  return hidden;
}
