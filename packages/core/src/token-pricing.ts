/**
 * token-pricing.ts — Model-tier API list pricing & equivalent-token engine.
 *
 * Converts raw LLM token breakdowns (fresh input, output, cache read, cache
 * write) into two additive, apples-to-apples cross-provider metrics:
 *
 *   1. `estimatedCostUsd`: estimated public API list-price equivalent (USD),
 *      useful for gauging true subscription value & cross-provider burn even
 *      though subscription plans do not bill per token.
 *   2. `equivalentTokens`: cost-normalized standard equivalent tokens anchored
 *      at $1.00 / 1M equivalent tokens (`Math.round(estimatedCostUsd * 1e6)`).
 *      Captures both token-type weights (cache read ~0.1×, fresh input 1×,
 *      cache write 1.25×, output 4–8×) AND model-tier pricing (Opus vs
 *      DeepSeek/GLM) in a single additive unit across providers, models, days,
 *      projects, and hosts.
 *
 * All prices are USD per 1,000,000 tokens from public list schedules (conservative
 * 5-minute cache-write tier for Anthropic). Unknown models fall back to their
 * provider default, then to a neutral $1/$4/$0.10/$1 baseline.
 */

export interface ModelPricing {
  /** Fresh (non-cached) input USD per 1M tokens. */
  inputPerM: number;
  /** Output USD per 1M tokens. */
  outputPerM: number;
  /** Prompt cache read USD per 1M tokens. */
  cacheReadPerM: number;
  /** Prompt cache creation/write USD per 1M tokens. */
  cacheWritePerM: number;
  /** Human-readable tier label for transparent UI tooltips. */
  tier: string;
}

export interface TokenCountsForPricing {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export const EQUIVALENT_TOKEN_USD_PER_M = 1.0;

const FALLBACK_PRICING: ModelPricing = {
  inputPerM: 1.0,
  outputPerM: 4.0,
  cacheReadPerM: 0.1,
  cacheWritePerM: 1.0,
  tier: "default",
};

const PROVIDER_FALLBACKS: Record<string, ModelPricing> = {
  claude: {
    inputPerM: 3.0,
    outputPerM: 15.0,
    cacheReadPerM: 0.3,
    cacheWritePerM: 3.75,
    tier: "claude-sonnet",
  },
  codex: {
    inputPerM: 1.75,
    outputPerM: 14.0,
    cacheReadPerM: 0.175,
    cacheWritePerM: 1.75,
    tier: "codex-flagship",
  },
  antigravity: {
    inputPerM: 1.25,
    outputPerM: 10.0,
    cacheReadPerM: 0.125,
    cacheWritePerM: 1.25,
    tier: "gemini-pro",
  },
  "glm-cn": {
    inputPerM: 0.6,
    outputPerM: 2.2,
    cacheReadPerM: 0.11,
    cacheWritePerM: 0.6,
    tier: "glm-flagship",
  },
  kimi: {
    inputPerM: 0.6,
    outputPerM: 2.5,
    cacheReadPerM: 0.15,
    cacheWritePerM: 0.6,
    tier: "kimi-flagship",
  },
  commandcode: {
    inputPerM: 0.28,
    outputPerM: 0.42,
    cacheReadPerM: 0.028,
    cacheWritePerM: 0.28,
    tier: "deepseek",
  },
  "opencode-go": {
    inputPerM: 0.28,
    outputPerM: 0.42,
    cacheReadPerM: 0.028,
    cacheWritePerM: 0.28,
    tier: "deepseek",
  },
  deepseek: {
    inputPerM: 0.28,
    outputPerM: 0.42,
    cacheReadPerM: 0.028,
    cacheWritePerM: 0.28,
    tier: "deepseek",
  },
  grok: {
    inputPerM: 3.0,
    outputPerM: 15.0,
    cacheReadPerM: 0.75,
    cacheWritePerM: 3.0,
    tier: "grok-flagship",
  },
  qwen: {
    inputPerM: 0.4,
    outputPerM: 1.6,
    cacheReadPerM: 0.08,
    cacheWritePerM: 0.4,
    tier: "qwen",
  },
};

/** Resolve public API list pricing for a (provider, model) pair. */
export function resolveModelPricing(
  provider: string,
  model: string | null | undefined,
): ModelPricing {
  const m = (model ?? "").trim().toLowerCase();
  const bare = m.includes("/") ? m.slice(m.lastIndexOf("/") + 1) : m;

  // ── Anthropic Claude ───────────────────────────────────────────────
  if (bare.startsWith("claude-") || bare.startsWith("claude_")) {
    if (bare.includes("opus")) {
      // Opus 4.5 / 4.6 / 5.x moved to $5/$25; legacy Opus 3 / 4.0 / 4.1 was $15/$75
      if (
        /claude[-_]3(?:[-_.]\d+)?[-_]opus|opus[-_](?:3(?!\d)|4(?:[-_.][01](?!\d)|[-_]20\d{6}|$))/.test(
          bare,
        )
      ) {
        return {
          inputPerM: 15.0,
          outputPerM: 75.0,
          cacheReadPerM: 1.5,
          cacheWritePerM: 18.75,
          tier: "claude-opus-legacy",
        };
      }
      return {
        inputPerM: 5.0,
        outputPerM: 25.0,
        cacheReadPerM: 0.5,
        cacheWritePerM: 6.25,
        tier: "claude-opus",
      };
    }
    if (bare.includes("haiku")) {
      if (/claude[-_]3[-_.]5[-_]haiku|haiku[-_]3[-_.]5(?!\d)/.test(bare)) {
        return {
          inputPerM: 0.8,
          outputPerM: 4.0,
          cacheReadPerM: 0.08,
          cacheWritePerM: 1.0,
          tier: "claude-haiku-3.5",
        };
      }
      if (/claude[-_]3(?:[-_.]0)?[-_]haiku|haiku[-_]3(?:[-_.]0)?(?!\d)/.test(bare)) {
        return {
          inputPerM: 0.25,
          outputPerM: 1.25,
          cacheReadPerM: 0.03,
          cacheWritePerM: 0.3,
          tier: "claude-haiku-3",
        };
      }
      return {
        inputPerM: 1.0,
        outputPerM: 5.0,
        cacheReadPerM: 0.1,
        cacheWritePerM: 1.25,
        tier: "claude-haiku",
      };
    }
    return {
      inputPerM: 3.0,
      outputPerM: 15.0,
      cacheReadPerM: 0.3,
      cacheWritePerM: 3.75,
      tier: "claude-sonnet",
    };
  }

  // ── OpenAI / Codex ─────────────────────────────────────────────────
  if (bare.startsWith("gpt-") || bare.startsWith("codex") || /^o[134](?:$|[-_.])/.test(bare)) {
    if (/(?:^|[-_.])(mini|nano)(?:$|[-_.])/.test(bare)) {
      return {
        inputPerM: 0.25,
        outputPerM: 2.0,
        cacheReadPerM: 0.025,
        cacheWritePerM: 0.25,
        tier: "openai-mini",
      };
    }
    if (/(?:^|[-_.])pro(?:$|[-_.])/.test(bare) && !bare.includes("codex")) {
      return {
        inputPerM: 15.0,
        outputPerM: 120.0,
        cacheReadPerM: 1.5,
        cacheWritePerM: 15.0,
        tier: "openai-pro",
      };
    }
    if (/^o[13](?:$|[-_.])/.test(bare)) {
      return {
        inputPerM: 2.0,
        outputPerM: 8.0,
        cacheReadPerM: 0.5,
        cacheWritePerM: 2.0,
        tier: "openai-o",
      };
    }
    return {
      inputPerM: 1.75,
      outputPerM: 14.0,
      cacheReadPerM: 0.175,
      cacheWritePerM: 1.75,
      tier: "codex-flagship",
    };
  }

  // ── Google Gemini / Antigravity ────────────────────────────────────
  if (bare.startsWith("gemini-")) {
    if (/(?:^|[-_.])(flash|hydrogen|lite)(?:$|[-_.])/.test(bare)) {
      return {
        inputPerM: 0.3,
        outputPerM: 2.5,
        cacheReadPerM: 0.03,
        cacheWritePerM: 0.3,
        tier: "gemini-flash",
      };
    }
    return {
      inputPerM: 1.25,
      outputPerM: 10.0,
      cacheReadPerM: 0.125,
      cacheWritePerM: 1.25,
      tier: "gemini-pro",
    };
  }

  // ── DeepSeek ───────────────────────────────────────────────────────
  if (bare.startsWith("deepseek")) {
    return {
      inputPerM: 0.28,
      outputPerM: 0.42,
      cacheReadPerM: 0.028,
      cacheWritePerM: 0.28,
      tier: "deepseek",
    };
  }

  // ── GLM (Zhipu) ────────────────────────────────────────────────────
  if (bare.startsWith("glm-") || bare.startsWith("chatglm")) {
    if (bare.includes("flash") || bare.includes("air")) {
      return {
        inputPerM: 0.15,
        outputPerM: 0.6,
        cacheReadPerM: 0.03,
        cacheWritePerM: 0.15,
        tier: "glm-flash",
      };
    }
    return {
      inputPerM: 0.6,
      outputPerM: 2.2,
      cacheReadPerM: 0.11,
      cacheWritePerM: 0.6,
      tier: "glm-flagship",
    };
  }

  // ── Kimi (Moonshot) ────────────────────────────────────────────────
  if (/^(?:kimi|moonshot|k[23](?:$|[-_.]))/.test(bare)) {
    return {
      inputPerM: 0.6,
      outputPerM: 2.5,
      cacheReadPerM: 0.15,
      cacheWritePerM: 0.6,
      tier: "kimi-flagship",
    };
  }

  // ── Grok (xAI) ─────────────────────────────────────────────────────
  if (bare.startsWith("grok-")) {
    if (/(?:^|[-_.])(fast|mini)(?:$|[-_.])/.test(bare)) {
      return {
        inputPerM: 0.3,
        outputPerM: 0.5,
        cacheReadPerM: 0.075,
        cacheWritePerM: 0.3,
        tier: "grok-fast",
      };
    }
    return {
      inputPerM: 3.0,
      outputPerM: 15.0,
      cacheReadPerM: 0.75,
      cacheWritePerM: 3.0,
      tier: "grok-flagship",
    };
  }

  // ── MiniMax / MiMo / Muse ──────────────────────────────────────────
  if (bare.startsWith("minimax") || bare.startsWith("mimo") || bare.startsWith("muse")) {
    return {
      inputPerM: 0.3,
      outputPerM: 1.2,
      cacheReadPerM: 0.03,
      cacheWritePerM: 0.3,
      tier: "minimax",
    };
  }

  // ── Qwen ───────────────────────────────────────────────────────────
  if (bare.startsWith("qwen")) {
    return {
      inputPerM: 0.4,
      outputPerM: 1.6,
      cacheReadPerM: 0.08,
      cacheWritePerM: 0.4,
      tier: "qwen",
    };
  }

  return PROVIDER_FALLBACKS[(provider ?? "").trim().toLowerCase()] ?? FALLBACK_PRICING;
}

const safeCount = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

/** Estimate USD API list-price equivalent for a bucket of tokens. */
export function estimateTokenCostUsd(
  provider: string,
  model: string | null | undefined,
  counts: TokenCountsForPricing,
): number {
  const p = resolveModelPricing(provider, model);
  const usd =
    (safeCount(counts.inputTokens) * p.inputPerM +
      safeCount(counts.outputTokens) * p.outputPerM +
      safeCount(counts.cacheReadTokens) * p.cacheReadPerM +
      safeCount(counts.cacheWriteTokens) * p.cacheWritePerM) /
    1_000_000;
  return Number.isFinite(usd) && usd > 0 ? usd : 0;
}

/** Convert an estimated USD cost into standard equivalent tokens ($1.00 / 1M eq. tok). */
export function costToEquivalentTokens(costUsd: number): number {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return 0;
  return Math.round((costUsd / EQUIVALENT_TOKEN_USD_PER_M) * 1_000_000);
}

/** Compute both estimated API-equivalent USD cost and standard equivalent tokens. */
export function computeEquivalentMetrics(
  provider: string,
  model: string | null | undefined,
  counts: TokenCountsForPricing,
): { estimatedCostUsd: number; equivalentTokens: number } {
  const rawUsd = estimateTokenCostUsd(provider, model, counts);
  return {
    estimatedCostUsd: Math.round(rawUsd * 10000) / 10000,
    equivalentTokens: costToEquivalentTokens(rawUsd),
  };
}
