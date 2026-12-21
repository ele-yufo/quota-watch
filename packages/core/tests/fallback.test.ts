import { describe, it, expect } from 'vitest';
import {
  hiddenFallbackProviderIds,
  type FallbackProviderState,
} from '../src/fallback.js';

function win(windowKind: string, remaining: number, total = 100, unit = 'usd') {
  return { windowKind, used: total - remaining, total, unit, remainingPct: total > 0 ? (remaining / total) * 100 : 0 };
}

function oc(overrides: Partial<FallbackProviderState> = {}): FallbackProviderState {
  return {
    id: 'opencode-main',
    providerType: 'opencode-go',
    enabled: true,
    lastStatus: 'ok',
    windows: [win('session', 96), win('week', 67), win('month', 16)],
    ...overrides,
  };
}

function cc(overrides: Partial<FallbackProviderState> = {}): FallbackProviderState {
  return {
    id: 'commandcode-main',
    providerType: 'commandcode',
    enabled: true,
    lastStatus: 'ok',
    windows: [win('session', 100), win('week', 99.9), win('month', 99.97)],
    ...overrides,
  };
}

describe('hiddenFallbackProviderIds', () => {
  it('shows only OpenCode Go while all its windows have room, hiding Command Code', () => {
    expect(hiddenFallbackProviderIds([oc(), cc()])).toEqual(new Set(['commandcode-main']));
  });

  it('shows Command Code when OpenCode Go has any exhausted window', () => {
    const rows = [
      oc({ windows: [win('session', 96), win('week', 0, 35), win('month', 16)] }),
      cc(),
    ];
    expect(hiddenFallbackProviderIds(rows)).toEqual(new Set(['opencode-main']));
  });

  it('keeps OpenCode Go hidden-and-Command-Code shown when a zero-cap window has no room', () => {
    const rows = [
      oc({ windows: [win('session', 0, 0), win('week', 67), win('month', 16)] }),
      cc(),
    ];
    expect(hiddenFallbackProviderIds(rows)).toEqual(new Set(['opencode-main']));
  });

  it('mirrors wrapper status-error fallback: failed OpenCode Go prefers usable Command Code', () => {
    const rows = [oc({ lastStatus: 'error' }), cc()];
    expect(hiddenFallbackProviderIds(rows)).toEqual(new Set(['opencode-main']));
  });

  it('keeps OpenCode Go when its status is unknown and Command Code is not usable', () => {
    const rows = [
      oc({ lastStatus: 'error' }),
      cc({ windows: [win('session', 0), win('week', 99.9), win('month', 99.97)] }),
    ];
    expect(hiddenFallbackProviderIds(rows)).toEqual(new Set(['commandcode-main']));
  });

  it('still chooses Command Code when OpenCode Go is exhausted and Command Code status is unknown', () => {
    const rows = [
      oc({ windows: [win('session', 0), win('week', 67), win('month', 16)] }),
      cc({ lastStatus: null }),
    ];
    expect(hiddenFallbackProviderIds(rows)).toEqual(new Set(['opencode-main']));
  });

  it('uses Command Code when OpenCode Go is missing a required window', () => {
    const rows = [
      oc({ windows: [win('session', 96), win('week', 67)] }),
      cc(),
    ];
    expect(hiddenFallbackProviderIds(rows)).toEqual(new Set(['opencode-main']));
  });

  it('Command Code monthly window is optional (matches wrapper check)', () => {
    const rows = [
      oc({ windows: [win('session', 0), win('week', 67), win('month', 16)] }),
      cc({ windows: [win('session', 100), win('week', 99.9)] }),
    ];
    expect(hiddenFallbackProviderIds(rows)).toEqual(new Set(['opencode-main']));
  });

  it('shows both when both are exhausted (wrapper reports exhausted)', () => {
    const rows = [
      oc({ windows: [win('session', 0), win('week', 67), win('month', 16)] }),
      cc({ windows: [win('session', 0), win('week', 99.9), win('month', 99.97)] }),
    ];
    expect(hiddenFallbackProviderIds(rows)).toEqual(new Set());
  });

  it('leaves manual single-provider toggles alone', () => {
    expect(hiddenFallbackProviderIds([oc()])).toEqual(new Set());
    expect(hiddenFallbackProviderIds([cc()])).toEqual(new Set());
    expect(hiddenFallbackProviderIds([oc(), cc({ enabled: false })])).toEqual(new Set());
    expect(hiddenFallbackProviderIds([oc({ enabled: false }), cc()])).toEqual(new Set());
  });

  it('does not apply to unrelated providers', () => {
    const claude: FallbackProviderState = {
      id: 'claude-main',
      providerType: 'claude',
      enabled: true,
      lastStatus: 'ok',
      windows: [win('week', 3)],
    };
    expect(hiddenFallbackProviderIds([oc(), cc(), claude])).toEqual(
      new Set(['commandcode-main']),
    );
  });

  it('treats a stale ok poll as unknown and falls to a fresh Command Code reading', () => {
    const stale = new Date(Date.now() - 30 * 60_000).toISOString();
    const rows = [oc({ lastPollAt: stale }), cc({ lastPollAt: new Date().toISOString() })];
    expect(hiddenFallbackProviderIds(rows)).toEqual(new Set(['opencode-main']));
  });

  it('ignores stale poll state on both sides before trusting readings', () => {
    const stale = new Date(Date.now() - 30 * 60_000).toISOString();
    const rows = [oc({ lastPollAt: stale }), cc({ lastPollAt: stale })];
    expect(hiddenFallbackProviderIds(rows)).toEqual(new Set(['commandcode-main']));
  });

  it('treats percent OpenCode Go windows (usage/web fallback) as status-unknown', () => {
    const rows = [
      oc({ windows: [win('session', 96, 100, 'percent'), win('week', 67, 100, 'percent'), win('month', 16, 100, 'percent')] }),
      cc(),
    ];
    expect(hiddenFallbackProviderIds(rows)).toEqual(new Set(['opencode-main']));
  });

  it('uses unrounded remainingPct so sub-cent usage is not mistaken for exhaustion', () => {
    const nearlyFull = {
      ...win('month', 0, 12),
      used: 12,
      total: 12,
      remainingPct: (1 - 11.996 / 12) * 100,
    };
    const rows = [oc({ windows: [win('session', 100), win('week', 66), nearlyFull] }), cc()];
    expect(hiddenFallbackProviderIds(rows)).toEqual(new Set(['commandcode-main']));
  });

  it('keeps a dead-login channel visible so its auth alert is not hidden', () => {
    expect(hiddenFallbackProviderIds([oc({ lastStatus: 'auth_expired' }), cc()])).toEqual(
      new Set(),
    );
    expect(hiddenFallbackProviderIds([oc(), cc({ lastStatus: 'auth_expired' })])).toEqual(
      new Set(),
    );
  });

  it('treats a rate-limited OpenCode Go like the wrapper′s status failure', () => {
    const rows = [oc({ lastStatus: 'rate_limited' }), cc()];
    expect(hiddenFallbackProviderIds(rows)).toEqual(new Set(['opencode-main']));
  });
});
