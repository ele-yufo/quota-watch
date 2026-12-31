import { css, toneOf } from "@/lib/tone";

const brands: Record<string, string> = {
  claude: "claude-color",
  codex: "codex-color",
  antigravity: "antigravity-color",
  "glm-cn": "zhipu-color",
  commandcode: "commandcode",
  kimi: "kimi-color",
  grok: "grok",
  flow: "google-color",
  dreamina: "jimeng-color",
  elevenlabs: "elevenlabs",
  suno: "suno",
  colab: "colab-color",
  deepseek: "deepseek-color",
  "opencode-go": "opencode",
  openrouter: "openrouter",
  aihubmix: "aihubmix-color",
};

/** Three arcs, each with something left. */
export function Brand() {
  return (
    <span className="brand">
      <svg
        viewBox="0 0 28 18"
        aria-hidden="true"
        fill="none"
        strokeWidth="3.1"
        strokeLinecap="round"
      >
        <g className="groove">
          <path d="M2 16a12 12 0 0 1 24 0" />
          <path d="M6.6 16a7.4 7.4 0 0 1 14.8 0" />
          <path d="M11.2 16a2.8 2.8 0 0 1 5.6 0" />
        </g>
        <path d="M2 16A12 12 0 0 1 22.5 7.5" stroke={css(toneOf("claude"))} />
        <path d="M6.6 16A7.4 7.4 0 0 1 14.6 8.6" stroke={css(toneOf("glm-cn"))} />
        <path d="M11.2 16a2.8 2.8 0 0 1 5.6 0" stroke={css(toneOf("grok"))} />
      </svg>
      <span className="metal">Quota Watch</span>
    </span>
  );
}

export function ServiceIcon({ id }: { id: string }) {
  const file = brands[id];
  return (
    <span className="service-icon" aria-hidden="true" data-service={id}>
      {file ? (
        <img
          alt=""
          className={file.endsWith("-color") ? "color" : "mono"}
          src={`/brands/${file}.svg`}
        />
      ) : id === "libtv" ? (
        <svg viewBox="0 0 32 32">
          <rect width="32" height="32" rx="9" fill="#181922" />
          <path fill="#d0ff55" d="M8 6h6v13h11v6H8z" />
          <path fill="white" d="M17 7l8 4.5-8 4.5z" />
        </svg>
      ) : id === "autodl" ? (
        <svg viewBox="0 0 32 32" fill="none">
          <path d="M1 27 13 5h6L7 27z" fill="#3071fb" />
          <path d="M17 15l3.5-6L31 27H11l3-5h8z" fill="#42b3ff" />
        </svg>
      ) : (
        <span className="service-letter">{id.slice(0, 1).toUpperCase()}</span>
      )}
    </span>
  );
}
