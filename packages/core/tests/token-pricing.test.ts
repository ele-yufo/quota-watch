import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  QuotaDB,
  resolveModelPricing,
  estimateTokenCostUsd,
  costToEquivalentTokens,
  computeEquivalentMetrics,
} from '../src/index.js';

describe('token-pricing & equivalent tokens engine', () => {
  it('resolves model-tier API pricing across Anthropic, OpenAI, Gemini, GLM, Kimi, DeepSeek, Grok', () => {
    expect(resolveModelPricing('claude', 'claude-opus-5-6')).toMatchObject({
      inputPerM: 5,
      outputPerM: 25,
      cacheReadPerM: 0.5,
      cacheWritePerM: 6.25,
    });
    expect(resolveModelPricing('claude', 'claude-opus-4-5-20251101')).toMatchObject({
      inputPerM: 5,
      outputPerM: 25,
    });
    expect(resolveModelPricing('claude', 'claude-opus-4-10')).toMatchObject({
      inputPerM: 5,
      outputPerM: 25,
    });
    // Legacy Opus 3 / 4.0 / 4.1 (both version-first and family-first dated IDs)
    expect(resolveModelPricing('claude', 'claude-opus-4-1')).toMatchObject({
      inputPerM: 15,
      outputPerM: 75,
    });
    expect(resolveModelPricing('claude', 'claude-opus-4-20250514')).toMatchObject({
      inputPerM: 15,
      outputPerM: 75,
    });
    expect(resolveModelPricing('claude', 'claude-3-opus-20240229')).toMatchObject({
      inputPerM: 15,
      outputPerM: 75,
    });
    expect(resolveModelPricing('claude', 'claude-sonnet-5-6')).toMatchObject({
      inputPerM: 3,
      outputPerM: 15,
    });
    expect(resolveModelPricing('claude', 'claude-3-5-haiku-20241022')).toMatchObject({
      inputPerM: 0.8,
      outputPerM: 4,
    });
    expect(resolveModelPricing('claude', 'claude-3-haiku-20240307')).toMatchObject({
      inputPerM: 0.25,
      outputPerM: 1.25,
    });
    expect(resolveModelPricing('claude', 'claude-haiku-4-5')).toMatchObject({
      inputPerM: 1,
      outputPerM: 5,
    });
    // OpenAI / Codex boundary checks
    expect(resolveModelPricing('codex', 'gpt-6.3-astra')).toMatchObject({
      inputPerM: 1.75,
      outputPerM: 14,
      cacheReadPerM: 0.175,
    });
    expect(resolveModelPricing('codex', 'gpt-5-codex-mini')).toMatchObject({
      inputPerM: 0.25,
      outputPerM: 2,
    });
    expect(resolveModelPricing('codex', 'gpt-5-pro')).toMatchObject({
      inputPerM: 15,
      outputPerM: 120,
    });
    expect(resolveModelPricing('codex', 'gpt-5-prompt-test')).toMatchObject({
      inputPerM: 1.75,
      outputPerM: 14,
    });
    expect(resolveModelPricing('other', 'o365-custom').tier).toBe('default');
    expect(resolveModelPricing('antigravity', 'gemini-4-neon-xhigh')).toMatchObject({
      inputPerM: 1.25,
      outputPerM: 10,
      cacheReadPerM: 0.125,
    });
    expect(resolveModelPricing('antigravity', 'gemini-4-hydrogen-low')).toMatchObject({
      inputPerM: 0.3,
      outputPerM: 2.5,
    });
    expect(resolveModelPricing('antigravity', 'gemini-elite-1').tier).toBe('gemini-pro');
    expect(resolveModelPricing('commandcode', 'deepseek/deepseek-v4.1-flash')).toMatchObject({
      inputPerM: 0.28,
      outputPerM: 0.42,
      cacheReadPerM: 0.028,
    });
    expect(resolveModelPricing('glm-cn', 'glm-5.4').inputPerM).toBe(0.6);
    expect(resolveModelPricing('kimi', 'k3.2-flash').outputPerM).toBe(2.5);
    expect(resolveModelPricing('other', 'k200-test').tier).toBe('default');
    expect(resolveModelPricing('grok', 'grok-4').outputPerM).toBe(15);
    expect(resolveModelPricing('claude', null).tier).toBe('claude-sonnet');
  });

  it('sanitizes non-finite or negative fields individually without zeroing valid counts', () => {
    const cost = estimateTokenCostUsd('claude', 'claude-opus-5-6', {
      inputTokens: 1_000_000,
      outputTokens: Number.NaN,
      cacheReadTokens: Number.POSITIVE_INFINITY,
      cacheWriteTokens: -500,
    });
    expect(cost).toBeCloseTo(5.0, 6);
  });

  it('weights Claude Opus (cache write + output) higher than heavily-cached Codex despite lower raw tokens', () => {
    const claude = computeEquivalentMetrics('claude', 'claude-opus-5-6', {
      inputTokens: 50_000,
      outputTokens: 36_000_000,
      cacheReadTokens: 4_650_000_000,
      cacheWriteTokens: 304_000_000,
    });
    const codex = computeEquivalentMetrics('codex', 'gpt-6.3-astra', {
      inputTokens: 152_000_000,
      outputTokens: 27_000_000,
      cacheReadTokens: 14_870_000_000,
      cacheWriteTokens: 0,
    });
    expect(claude.estimatedCostUsd).toBeGreaterThan(5000);
    expect(codex.estimatedCostUsd).toBeGreaterThan(3000);
    expect(claude.equivalentTokens).toBeGreaterThan(codex.equivalentTokens);
    expect(claude.equivalentTokens).toBe(
      costToEquivalentTokens(
        estimateTokenCostUsd('claude', 'claude-opus-5-6', {
          inputTokens: 50_000,
          outputTokens: 36_000_000,
          cacheReadTokens: 4_650_000_000,
          cacheWriteTokens: 304_000_000,
        }),
      ),
    );
  });

  it('aggregates equivalentTokens & estimatedCostUsd accurately across all dimensions, tz shifts, and top-N unions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qw-pricing-'));
    const db = new QuotaDB(join(dir, 'data.db'));
    try {
      const batch = [
        {
          sourceId: 'MacBook-Pro:claude:m1',
          host: 'MacBook-Pro',
          provider: 'claude',
          timestamp: '2026-12-29T17:30:00.000Z', // 2026-12-30 01:30 at UTC+8
          model: 'claude-opus-5-6',
          project: 'HighCostLowRaw',
          inputTokens: 100_000,
          outputTokens: 1_000_000,
          cacheReadTokens: 10_000_000,
          cacheWriteTokens: 2_000_000,
          reasoningTokens: 0,
          totalTokens: 13_100_000,
        },
        {
          sourceId: 'ZFlow13:codex:m2',
          host: 'ZFlow13',
          provider: 'codex',
          timestamp: '2026-12-29T12:00:00.000Z', // 2026-12-29 20:00 at UTC+8
          model: 'gpt-6.3-astra',
          project: 'Kaggle',
          inputTokens: 500_000,
          outputTokens: 200_000,
          cacheReadTokens: 50_000_000,
          cacheWriteTokens: 0,
          reasoningTokens: 50_000,
          totalTokens: 50_700_000,
        },
      ];
      // Add 30 high-raw / tiny-cost DeepSeek cached projects so HighCostLowRaw ranks #32 by raw tokens
      for (let i = 0; i < 30; i++) {
        batch.push({
          sourceId: `2080TI:ds:p${i}`,
          host: '2080TI',
          provider: 'commandcode',
          timestamp: '2026-12-29T13:00:00.000Z',
          model: 'deepseek/deepseek-v4.1-flash',
          project: `BulkCached-${String(i).padStart(2, '0')}`,
          inputTokens: 2,
          outputTokens: 1,
          cacheReadTokens: 20_000_000,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 20_000_003,
        });
      }
      db.upsertTokenEvents(batch);

      const sum = db.queryTokenSummary({
        range: '7d',
        tzOffsetMin: 480, // UTC+8 splits 17:30Z into 2026-12-30
        nowMs: Date.parse('2026-12-30T10:00:00.000Z'),
      });

      const claude = sum.byProvider.find((p) => p.provider === 'claude')!;
      const codex = sum.byProvider.find((p) => p.provider === 'codex')!;
      expect(claude.estimatedCostUsd).toBeCloseTo(43.0, 4);
      expect(claude.equivalentTokens).toBe(43_000_000);
      expect(codex.estimatedCostUsd).toBeCloseTo(12.425, 4);
      expect(codex.equivalentTokens).toBe(12_425_000);

      // Union keeps HighCostLowRaw even though it ranked #32 by raw tokens (>25 cap)
      expect(sum.byProject.some((p) => p.project === 'HighCostLowRaw')).toBe(true);

      // Timezone shift puts claude into 2026-12-30 and codex/deepseek into 2026-12-29
      expect(sum.byDay.map((d) => d.day)).toEqual(['2026-12-29', '2026-12-30']);
      expect(sum.byDay[1]!.byProviderEquivalent).toEqual({ claude: 43_000_000 });

      // Host sums stay within ±N/2 rounding bound of totals even with fractional $0.028/M rates
      const hostEqSum = sum.byHost.reduce((a, b) => a + b.equivalentTokens, 0);
      expect(Math.abs(hostEqSum - sum.totals.equivalentTokens)).toBeLessThanOrEqual(sum.byHost.length);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
