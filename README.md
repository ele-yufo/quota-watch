<div align="center">

# quota·watch

**English** · [简体中文](README.zh-CN.md)

**Local-first quota monitoring for your AI coding subscriptions.**

See how much of each plan is left — and how long until it resets — across
Claude Code, Codex, GLM, OpenCode Go, Kimi, Antigravity, Command Code, Dreamina, LibTV and more.
In your browser, and in your agent harness over MCP.
No cloud, no telemetry — your tokens never leave your machine.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platforms](https://img.shields.io/badge/platforms-Web%20·%20CLI%20·%20MCP-lightgrey)
![Node](https://img.shields.io/badge/node-%E2%89%A520-339933)

<img src="docs/screenshots/overview-light.png" width="820" alt="Quota Watch overview with example data" />

</div>

---

## Why

If you juggle several AI coding subscriptions, you know the moment: mid-flow, a
plan silently caps out and everything stalls. **quota-watch** polls each
provider's real quota API in near-realtime, normalizes them into one model, and
shows you — everywhere you look — exactly how much is left and when it resets.

## Highlights

- 🛰 **19 providers, natively integrated** — Claude Code, Codex (your ChatGPT plan's Codex quota), GLM, OpenCode Go, Kimi, Antigravity, Grok, Command Code, plus balances from Suno, ElevenLabs, Google Flow, Google Colab, AutoDL, Dreamina (即梦 credits), LibTV and pay-as-you-go DeepSeek, OpenRouter, AIHubMix and OrcaRouter. Direct HTTP polling (four CLI-delegated exceptions: Antigravity runs `agy usage --json`, Dreamina runs `dreamina user_credit` for request signing, Colab runs `colab --auth oauth2 usage` for OS keyring ACL, and `flow` owns FlowProxy endpoint/proxy routing). GitHub Copilot is on the roadmap.
- ⚡ **Near-realtime** — ~10 s when usage is moving, backing off when idle. GLM tips over its cap and you see it in seconds, not half an hour.
- 🧭 **One unified model** — every quota window carries a *kind* (session · day · week · month · balance), so `5h`, `7d` and `1mo` always read the same order across every surface.
- 🔀 **Per-provider on/off switch** — pause a subscription and it stops polling *and* disappears from the dashboard, CLI and MCP views; resume it any time from the setup page.
- 🎨 **One quota overview** — compare model limits, media credits and GPU balances. See seven days of history and when each will run out at the current pace. Light, dark and system themes.
- 📊 **Multi-host LLM token ledger** — incrementally scans local & remote CLI/agent logs (Claude Code + GLM/Kimi/OpenCode Go/Command Code wrappers, Codex, Antigravity, Grok) into SQLite with daily trends and per-provider / model / project / host breakdowns (fresh input, output, cache read/write).
- 🤖 **MCP server** — agents query quota state, headroom-ranked channel recommendations, and multi-host token usage over stdio or HTTPS.
- 🔒 **Local-first & private** — SQLite on your machine; credentials are used only to call each provider's own API and are never uploaded anywhere.

## Web dashboard

Each model is one arc of a rainbow, as long as what is left of its outermost general limit: the month if there is one, otherwise the week, and only then the 5 hours. The icon and the percentage stand at the end of the arc. The sentence in the middle says what matters now: what is used up, what is close to it, or that everything can be used. Beside it every model has a large number and the time left until it resets. If it will not last that long, the time it will last stands in front, and if a shorter limit is used up, how long that takes to return. Point at a model and the sentence speaks about it, with its shorter limits. Media credits and GPU balances have a card each, with a bar that shows how long every balance lasts. Separate allowances stay visible. Credits, downloads, compute units and cash keep their own units. API-equivalent value is an estimate, not a bill. Screenshots use example data.

<img src="docs/screenshots/overview-dark.png" width="820" alt="Quota Watch overview with example data" />

Usage has one band per service, as thick as what was used at that time. Point at a time to read it, or pick a service to see its models, projects and devices.

<img src="docs/screenshots/usage-dark.png" width="820" alt="Quota Watch usage page with example data" />

[Web setup and endpoints](packages/web/README.md) · [Design system](DESIGN.md)

## Quick start

```bash
pnpm install
pnpm build

# 1. connect providers (web setup page — supports credential auto-detect):
cd packages/web && npx next start -p 3000   # open http://localhost:3000/setup
#    ...or from the CLI:
node packages/cli/dist/index.js config add claude

# 2. start the polling daemon (embedded API on 127.0.0.1:3737)
node packages/cli/dist/index.js daemon start

# 3. watch
open http://localhost:3000
```

## Commands

| Command | Description |
|---|---|
| `quota-watch status [--json]` | Quick quota overview |
| `quota-watch tokens [--range today\|7d\|30d\|all] [--provider <slug>] [--host <name>] [--scan] [--json]` | Multi-host LLM token consumption breakdown by provider, model, project, and host |
| `quota-watch dashboard` | Interactive TUI |
| `quota-watch config add/list/test/remove <provider>` | Manage providers |
| `quota-watch daemon start [--lan]` | Background polling + API (`--lan` binds `0.0.0.0` with token auth, for LAN/tunnel access) |
| `quota-watch mcp` | MCP server on stdio — let an agent harness read quota state |

## MCP (for agent dispatch)

For agent harnesses, `quota-watch mcp` serves four MCP tools over stdio:

| Tool | What it answers |
|---|---|
| `get_quota_overview` | All channels (or one filtered by `provider`): windows, remaining %, resets, burn predictions, last-poll freshness |
| `recommend_channel` | Headroom-ranked channel list for dispatching a task (staleness- and error-aware). Non-dispatch channels such as LibTV (media credits) and Google Colab (compute units) are listed but never ranked — their quota doesn't buy model dispatch. A channel waiting out upstream rate limits is still ranked on its last reading while that is under 2h old — the reason says so |
| `quote_libtv` | Real-time LibTV credit quote and live balance check (video/image/audio/text). Calls LibTV's canvas pricing calculator for exact per-parameter credits (including reference video/image/audio inputs & per-mode discounts), original price, live discount ratio, and affordability (`maxRunsWithBalance`); omit `model` (or pass `models`/`query`) to compare models side-by-side |
| `get_token_usage` | Multi-host LLM token usage summary (filterable by `range`, `provider`, `host`, `tz_offset_min`): totals, daily trend, and per-provider, per-model, per-project, and per-host breakdowns |

Register it with your harness, e.g. Claude Code:

```bash
claude mcp add quota-watch -- node "$PWD/packages/cli/dist/index.js" mcp
```

**Remote machines** use the same
tools over streamable HTTP: the daemon also serves MCP at `/mcp` on its HTTPS
API, gated by the same Bearer token — so through the frp tunnel any server can
reach it. Its TLS cert only lists 127.0.0.1 by default; to add the tunnel's
public IP set `QUOTA_WATCH_CERT_EXTRA_SANS="IP:<public-ip>"` in the daemon's
environment before first cert generation (the macOS launchd template already
does), delete `~/.quota-watch/certs/server.{crt,key}`, and restart. The CA —
and every device's pin — is unaffected. On the remote machine:

```bash
# trust ONLY this CA for node (additive — doesn't touch system roots)
mkdir -p ~/.quota-watch && scp mac:~/.quota-watch/certs/ca.crt ~/.quota-watch/
echo 'export NODE_EXTRA_CA_CERTS="$HOME/.quota-watch/ca.crt"' >> ~/.shell_env
claude mcp add quota-watch --transport http https://<public-ip>:3737/mcp \
  --header "Authorization: Bearer <api token from ~/.quota-watch/config.json>"
```

## Run at login & public access (macOS)

Register the daemon, web dashboard and an optional [frp](https://github.com/fatedier/frp)
tunnel as launchd agents so they start at login and restart on crash:

```bash
./deploy/mac/install-services.sh            # daemon (:3737) + web (:3000)
# public access via your own cloud frps server:
cp deploy/mac/frpc.toml.example ~/.quota-watch/frpc.toml   # fill server + token
./deploy/mac/install-services.sh            # now also installs the frpc tunnel
```

See [`deploy/mac/README.md`](deploy/mac/README.md) for the full setup and
security notes.

## Supported providers

| Provider | Windows | Credentials |
|---|---|---|
| Claude Code | windows follow your plan: weekly (+scoped pools); Ultra (formerly Max 20X) has no 5h window — removed by Anthropic 2026-10; lower tiers keep 5h | reuses `~/.claude/.credentials.json`, auto-refresh. The usage endpoint is rate-limited per account and shared with Claude Code itself: a 429/403 is a timed wait (shown as 等待重试, never as a failure) that honours `Retry-After`, the same discipline Claude Code's own reader keeps. A 401 on a still-valid login is treated the same way; the login itself is refreshed only once it has expired by its own record (~8h unused) |
| Codex | 5h session, 7d weekly | reuses `~/.codex/auth.json` — your **ChatGPT** login; surfaces your ChatGPT plan's (Plus/Pro) Codex quota, auto-refresh |
| GLM-CN | 5h session, 7d weekly | Coding Plan API key |
| OpenCode Go | 5h session, 7d weekly, 1mo monthly | Console API key (`OPENCODE_API_KEY`; USD-precise windows) — legacy `auth` cookie + workspace id still accepted |
| Kimi | 5h session, monthly (1mo); weekly removed by Kimi (only shown if the API still returns a 7d ratio) | Kimi Code API key |
| Antigravity | 5h + weekly Gemini pool (and Claude+GPT pool if returned) | Delegates to the official `agy` CLI (`agy usage --json`, v1.5.22+) with a conservative 5-minute poll floor — no desktop IDE required; `agy` owns its own login (`agy login`) and OS keyring / token file |
| Grok | monthly credits | reuses the xAI OAuth store shared by `grok login` / cliproxyapi (`~/.cli-proxy-api/xai-*.json`), auto-refresh |
| Command Code | 5h session, 7d weekly, 1mo monthly (credits) | GOAT/Pro/Max plan API key (`user_…`); read live from `$COMMANDCODE_API_KEY` in `~/.shell_env` each poll (DB value is fallback) |
| Suno | monthly generation credits (`credits (1mo)`) + remaining monthly downloads (`downloads`) | dedicated standalone Suno MCP OAuth token in `~/.quota-watch/suno-oauth.json` (`0600`) with proactive RFC 8707 OAuth refresh (`https://api.suno.com/mcp`, `account-usage`); never reads or rotates external Claude Code, Codex, or Antigravity stores (Suno uses single-use 15-minute rotating refresh tokens) |
| ElevenLabs | monthly TTS/audio credits (`credits (1mo)`, with exact reset timestamp) + remaining balance (`balance (credits)`) | API key (`xi-api-key`, `user_read` scope); calls `GET /v1/user/subscription`; read live from `$ELEVENLABS_API_KEY` in `~/.shell_env` each poll (DB value is fallback) |
| Google Flow | total credits balance (+ per-account breakdown when multiple accounts exist) | delegates to local `flow` CLI (`flow credits --detail`), which owns `FLOWPROXY_URL`, `FLOWPROXY_API_KEY` from `~/.shell_env`, and Tailscale `NO_PROXY` routing |
| Google Colab | Compute Units (CU) balance (+ active runtime count/rate) | reuses the official `colab` CLI (`google-colab-cli`) by running `colab --auth oauth2 usage` — the CLI owns OS keyring access, refresh, and `/tun/m/ccu-info` |
| AutoDL | account balance (CNY, + voucher balance when > 0, + active running GPU count/hourly burn badge) | pay-as-you-go API token (`Authorization: <token>`, no `Bearer` prefix); calls `POST /api/v1/dev/wallet/balance` + `POST /api/v1/dev/instance/pro/list`; read live from `$AUTODL_TOKEN` in `~/.shell_env` each poll (DB value is fallback) |
| Dreamina | credit balance (+ VIP tier label) | reuses the official `dreamina` CLI's own OAuth login state — the credit API needs request signing only the binary implements, so the adapter runs `dreamina user_credit` (signed HTTP reimplementation is not viable) |
| LibTV | membership credits per period (1mo, with reset) + gift credits (the pool generation drains first) + account-wide credit balance | reuses the official `libtv` CLI's login (`~/.libtv/credentials.json`, or `$LIBTV_TOKEN` — the CLI's own precedence). The CLI reports no credit figure, so the adapter calls LibTV's own member endpoints with that login; they are undocumented, so a server-side change needs a fix here. The gift pool reports no cap of its own — its bar is derived as everything outside the grant, and is dropped (not guessed) once recharged credits exist |
| DeepSeek | account balance (CNY/USD) | pay-as-you-go API key; read live from `$DEEPSEEK_API_KEY` in `~/.shell_env` each poll (DB value is fallback) |
| OpenRouter | lifetime credits vs usage | pay-as-you-go API key; read live from `$OPENROUTER_API_KEY` in `~/.shell_env` each poll (DB value is fallback) |
| AIHubMix | account balance (USD) | Manage Key (系统访问令牌) from console.aihubmix.com → settings — the sk- inference key cannot read balances |
| OrcaRouter | account balance (USD) + model-scoped free credit | pay-as-you-go API key; read live from `$ORC_ROUTER_API_KEY` in `~/.shell_env` each poll (DB value is fallback) |

*Roadmap:* a **GitHub Copilot** adapter (monthly request allowances) is implemented but its credential setup isn't wired into the app yet.

OpenCode Go window semantics (server-defined): 5h is a true rolling window;
**weekly resets Monday 00:00 UTC**; **monthly resets on your billing-cycle
timestamp**, not the calendar month.

When both OpenCode Go and Command Code are enabled, the dashboard, CLI and MCP
mirror the `deepseek` / `opencode-go` wrapper's overflow rule: OpenCode Go is
shown while all three of its windows have quota; when any OpenCode Go window is
exhausted (or its status cannot be read) Command Code GOAT takes its place, and
the display switches back when OpenCode Go resets. Both channels keep polling
in the background; turning either one off manually disables the pair rule and
stops polling that channel. If both are exhausted, both stay visible.

## Architecture

```
quota-watch/
├── packages/core/    unified quota model (window kinds) + providers + scheduler
│                     + daemon HTTPS API + CLI-credential reuse/refresh
├── packages/cli/     status · tokens · config · dashboard · daemon · mcp (stdio server)
├── packages/web/     Next.js overview, usage, setup and login, :3000
├── scripts/          push-tokens.py (remote-host incremental token log pusher)
└── deploy/mac/       launchd agents: daemon + web (+ optional frp tunnel)
```

The daemon is the hub: it polls providers, persists snapshots and token usage to SQLite, and serves
one HTTPS API (`/health`, `/quota`, `/poll`, `/tokens`, `/tokens/ingest`, `/mcp`). The web dashboard and MCP
clients are views of it.

A poll that dies on the network path (proxy node switch, DNS, route flap) is retried
once 10s later rather than at the next tick, and while such a failure stands `/quota`
marks the channel with `poll.network: true` — the dashboard shows that as the network
being down, not as the channel's collection being broken.

What a channel shows is what its latest successful poll carried. A window the upstream
stops sending — a plan change that removes a limit (Codex Plus → Pro retires the
5-hour window), a rename — leaves every surface with that poll instead of sitting at
its last reading; its history is kept for a day in case it comes back.

A channel's poll state says which of four things happened last: `ok`; `rate_limited`,
the upstream is throttling and the last reading stands; `auth_expired`, the login is
dead — the dashboard says to sign in again and `recommend_channel` drops the channel;
or `error`. `poll.lastOkAt` is when the reading on screen was last confirmed.

## Configuration

`~/.quota-watch/config.json` (created on demand):

```json
{
  "poll": { "fastMs": 10000, "baseMs": 15000, "idleMs": 60000 },
  "api":  { "host": "127.0.0.1", "port": 3737, "token": null },
  "hiddenWindows": { "antigravity": ["Claude+GPT (5h)", "Claude+GPT (weekly)"] }
}
```

The daemon API needs no auth for loopback clients; non-loopback (LAN/public) clients
must send `Authorization: Bearer <api.token>`, auto-generated by `daemon start --lan`.

`hiddenWindows` keeps named windows off every surface — dashboard, `status`, and the
`get_quota_overview` / `recommend_channel` MCP tools (so a hidden pool no longer drags
its channel's dispatch score down). It is
keyed by provider slug and exact window name. Display only: the daemon keeps collecting
a hidden window, so deleting the rule brings it back with its history. The daemon reads
the file at startup — restart it after editing (the dashboard picks the change up live).

## Privacy

- **Claude / Codex / LibTV** reuse the tokens their official CLIs already
  stored on disk — nothing to paste. quota-watch refreshes the first two in place;
  LibTV's login is whatever `libtv login` last wrote (re-run it when it expires).
  Google Colab delegates directly to the installed `colab` CLI so its keyring-backed
  OAuth credentials never leave Python's keyring handler.
- **Antigravity** delegates directly to the official `agy` CLI (`agy usage --json`):
  quota-watch never reads or extracts Antigravity OAuth tokens from disk or Keychain.
- Credentials you provide (GLM / Kimi / OpenCode Go) are written only to
  `~/.quota-watch/data.db` (mode 600).
- Credentials stay local, are used only to call each provider's own quota API,
  and are never uploaded. The web UI only ever receives credential field *names*.

## License

[MIT](LICENSE)
