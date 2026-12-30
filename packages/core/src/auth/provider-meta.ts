/**
 * provider-meta.ts — auth metadata for each provider.
 * Drives the web setup UI (and CLI): which providers are file-based vs api-key,
 * which CLI file to scan, which credential key(s) api-key adapters read.
 */
export type AuthKind = "oauth-file" | "api-key";
export type ProviderCategory = "llm" | "media" | "gpu";

export interface CredentialField {
  /** key stored in ProviderConfig.credentials */
  key: string;
  /** input label shown in setup UIs */
  label: string;
  /** short hint on where to find the value */
  hint?: string;
}

export interface ProviderAuthMeta {
  slug: string;
  displayName: string;
  authKind: AuthKind;
  /** for oauth-file: which CLI credential file holds the tokens */
  cliSource?:
    | "claude-cli"
    | "codex-cli"
    | "grok-cli"
    | "dreamina-cli"
    | "libtv-cli"
    | "colab-cli"
    | "flow-cli"
    | "suno-mcp"
    | "agy-cli";
  /** for oauth-file: how the user creates that file if it's missing */
  cliLoginHint?: string;
  /** for api-key: the credential fields the adapter reads (1..n) */
  fields?: CredentialField[];
  /** for api-key: a var in ~/.shell_env the setup UI can one-click import */
  envVar?: string;
  /** false = credential reuse not yet wired; setup UI hides it */
  available?: boolean;
  /** display ranking across surfaces (lower = earlier); default 0 = alphabetical */
  displayPriority?: number;
  /** Dashboard tab grouping: 'llm' (default) vs 'media' (video/image/audio) vs 'gpu' (GPU compute clouds). */
  category?: ProviderCategory;
  /**
   * false = the account's quota is NOT model-dispatch headroom (media
   * generation credits, GPU/TPU compute units), so recommend_channel excludes
   * it instead of ranking its windows against coding plans. Default true.
   */
  dispatchable?: boolean;
  /** Reason surfaced by recommend_channel when dispatchable is false. */
  nonDispatchReason?: string;
}

export const PROVIDER_AUTH_META: ProviderAuthMeta[] = [
  {
    slug: "claude",
    displayName: "Claude Code",
    authKind: "oauth-file",
    displayPriority: -50,
    cliSource: "claude-cli",
    cliLoginHint: "登录一次官方 CLI：`claude` → /login",
  },
  {
    slug: "codex",
    displayName: "OpenAI Codex",
    authKind: "oauth-file",
    displayPriority: -40,
    cliSource: "codex-cli",
    cliLoginHint: "登录一次官方 CLI：`codex login`",
  },
  {
    slug: "glm-cn",
    displayName: "智谱清言 GLM",
    authKind: "api-key",
    displayPriority: -30,
    fields: [
      {
        key: "apiKey",
        label: "API Key",
        hint: "bigmodel.cn → 个人中心 → API Keys（Coding Plan 那把）",
      },
    ],
  },
  {
    // 2026-10 起 API key 是主路径：console/go/status + zen/go/v1/usage 都收
    // Console API key（Bearer）。cookie 刮取降级为无 key 时的遗留路径——
    // 旧注释「CLI 的 key 属于模型代理、刮取域不同」只对刮取路径成立。
    slug: "opencode-go",
    displayName: "OpenCode Go",
    authKind: "api-key",
    envVar: "OPENCODE_API_KEY",
    displayPriority: -15,
    fields: [
      {
        key: "apiKey",
        label: "API Key",
        hint: "OpenCode Console → API Keys；本机 ~/.shell_env 有 OPENCODE_API_KEY 可一键导入",
      },
      {
        key: "workspaceId",
        label: "Workspace ID（仅 cookie 模式）",
        hint: "opencode.ai dashboard URL 里的 wrk_… 段",
      },
      {
        key: "authCookie",
        label: "Auth Cookie（仅 cookie 模式）",
        hint: "登录 opencode.ai → DevTools → Cookies → `auth` 的值（Fe26.2** 开头）",
      },
    ],
  },
  {
    slug: "kimi",
    displayName: "Kimi",
    authKind: "api-key",
    envVar: "KIMI_API_KEY",
    // LLM group ends … OpenCode Go (-15) → Kimi (-9) → Grok (-8, last).
    displayPriority: -9,
    fields: [
      { key: "apiKey", label: "API Key", hint: "Kimi Code 计划的 API key（本机 ~/.shell_env 有 KIMI_API_KEY 可一键导入）" },
    ],
  },
  {
    // Delegates to the official `agy` CLI (`agy usage --json`, v1.5.22+):
    // no desktop IDE required, no credential file scraping.
    slug: "antigravity",
    displayName: "Antigravity",
    authKind: "oauth-file",
    // Ahead of GLM (-30): AGY is the daily driver; GLM sits behind it.
    displayPriority: -31,
    cliSource: "agy-cli",
    cliLoginHint: "安装官方 Antigravity CLI（~/.local/bin/agy）并登录一次：`agy login`（走 `agy usage --json`，无需打开桌面端）",
  },
  {
    // xAI OAuth; reuses the token store the grok CLI / cliproxyapi share.
    slug: "grok",
    displayName: "Grok",
    displayPriority: -8,
    authKind: "oauth-file",
    cliSource: "grok-cli",
    cliLoginHint: "登录一次官方 Grok CLI：`grok login`（或 cliproxyapi 的 xai 登录）",
  },
  {
    slug: "commandcode",
    displayName: "Command Code",
    authKind: "api-key",
    envVar: "COMMANDCODE_API_KEY",
    displayPriority: -26,
    fields: [
      { key: "apiKey", label: "API Key", hint: "commandcode.ai → Studio → API key（user_ 开头；本机 ~/.shell_env 有 COMMANDCODE_API_KEY 可一键导入）" },
    ],
  },
  {
    // Official libtv CLI's login (credentials.json). The CLI exposes no credit
    // figure, so the adapter calls LibTV's own member endpoints with that
    // login (no credential fields).
    slug: "libtv",
    displayName: "LibTV",
    authKind: "oauth-file",
    // Media display order (pinned above PAYG):
    // LibTV (-7) → Google Flow (-6) → Dreamina (-5) → ElevenLabs (-4) → Suno (-3).
    // GPU display order: Google Colab (-2) → AutoDL (-1).
    displayPriority: -7,
    category: "media",
    dispatchable: false,
    cliSource: "libtv-cli",
    cliLoginHint:
      "登录一次官方 CLI：`libtv login web`（配额查询直接复用 CLI 登录态）",
  },
  {
    slug: "flow",
    displayName: "Google Flow",
    authKind: "oauth-file",
    // FlowProxy video/image generation credits across managed Google accounts.
    displayPriority: -6,
    category: "media",
    dispatchable: false,
    nonDispatchReason: "not a model-dispatch channel — quota is Google Flow generation credits",
    cliSource: "flow-cli",
    cliLoginHint: "安装并配置 `flow` CLI（~/.local/bin/flow + ~/.shell_env 中的 FLOWPROXY_API_KEY）",
  },
  {
    // Official dreamina CLI: the credit API needs request signing only the
    // binary implements, so the adapter shells out to `dreamina user_credit`
    // and reuses the CLI's own OAuth login state (no credential fields).
    slug: "dreamina",
    displayName: "Dreamina",
    authKind: "oauth-file",
    displayPriority: -5,
    category: "media",
    cliSource: "dreamina-cli",
    cliLoginHint: "登录一次官方 CLI：`dreamina login`（配额查询直接复用 CLI 登录态）",
  },
  {
    slug: "elevenlabs",
    displayName: "ElevenLabs",
    authKind: "api-key",
    envVar: "ELEVENLABS_API_KEY",
    // ElevenLabs TTS/audio generation credits + monthly reset timestamp.
    displayPriority: -4,
    category: "media",
    dispatchable: false,
    nonDispatchReason: "not a model-dispatch channel — quota is ElevenLabs TTS/audio generation credits",
    fields: [
      {
        key: "apiKey",
        label: "API Key",
        hint: "elevenlabs.io → Profile → API Keys（需含 user_read 权限；本机 ~/.shell_env 有 ELEVENLABS_API_KEY 可一键导入）",
      },
    ],
  },
  {
    slug: "suno",
    displayName: "Suno",
    authKind: "oauth-file",
    // Suno music generation & monthly download credits via official MCP.
    displayPriority: -3,
    category: "media",
    dispatchable: false,
    nonDispatchReason: "not a model-dispatch channel — quota is Suno music generation & download credits",
    cliSource: "suno-mcp",
    cliLoginHint: "为 quota-watch 单独签发 Suno MCP OAuth 令牌并写入 ~/.quota-watch/suno-oauth.json（切勿与 Claude Code / Codex / Antigravity 共用，15 分钟单次轮换会互杀）",
  },
  {
    slug: "colab",
    displayName: "Google Colab",
    authKind: "oauth-file",
    // GPU/TPU CU balance.
    displayPriority: -2,
    category: "gpu",
    dispatchable: false,
    nonDispatchReason: "not a model-dispatch channel — quota is Colab compute units",
    cliSource: "colab-cli",
    cliLoginHint: "登录一次官方 CLI：`colab usage`（自动复用本机 OAuth 凭据）",
  },
  {
    slug: "autodl",
    displayName: "AutoDL",
    authKind: "api-key",
    envVar: "AUTODL_TOKEN",
    // AutoDL PAYG GPU cloud balance (CNY) + running instance burn badge.
    displayPriority: -1,
    category: "gpu",
    dispatchable: false,
    nonDispatchReason: "not a model-dispatch channel — quota is AutoDL GPU compute balance",
    fields: [
      {
        key: "apiKey",
        label: "API Token",
        hint: "autodl.com 控制台 → 设置 → 开发者 Token（本机 ~/.shell_env 有 AUTODL_TOKEN 可一键导入）",
      },
    ],
  },
  {
    slug: "deepseek",
    displayName: "DeepSeek",
    authKind: "api-key",
    envVar: "DEEPSEEK_API_KEY",
    fields: [
      { key: "apiKey", label: "API Key", hint: "platform.deepseek.com → API keys（本机 ~/.shell_env 有 DEEPSEEK_API_KEY 可一键导入）" },
    ],
  },
  {
    slug: "openrouter",
    displayName: "OpenRouter",
    authKind: "api-key",
    envVar: "OPENROUTER_API_KEY",
    fields: [
      { key: "apiKey", label: "API Key", hint: "openrouter.ai → Keys（本机 ~/.shell_env 有 OPENROUTER_API_KEY 可一键导入）" },
    ],
  },
  {
    slug: "aihubmix",
    displayName: "AIHubMix",
    authKind: "api-key",
    fields: [
      { key: "manageKey", label: "系统访问令牌（Manage Key）", hint: "console.aihubmix.com → 设置 → 生成系统访问令牌；sk- 推理 key 不能查余额" },
    ],
  },
  {
    slug: "orcarouter",
    displayName: "OrcaRouter",
    authKind: "api-key",
    envVar: "ORC_ROUTER_API_KEY",
    fields: [
      { key: "apiKey", label: "API Key", hint: "orcarouter.ai → API keys（本机 ~/.shell_env 有 ORC_ROUTER_API_KEY 可一键导入）" },
    ],
  },
  { slug: "copilot", displayName: "GitHub Copilot", authKind: "oauth-file", available: false },
];

export function getProviderAuthMeta(slug: string): ProviderAuthMeta | undefined {
  return PROVIDER_AUTH_META.find((p) => p.slug === slug);
}

export function getProviderCategory(slug: string): ProviderCategory {
  return getProviderAuthMeta(slug)?.category ?? "llm";
}
