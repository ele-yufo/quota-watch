<div align="center">

# quota·watch

[English](README.md) · **简体中文**

**本地优先的 AI 订阅配额监控。**

一屏盯住 Claude Code、Codex、GLM、OpenCode Go、Kimi、Antigravity 等所有 AI 订阅
还剩多少额度、多久重置。浏览器里看,agent 经 MCP 读。
无云端、无遥测——你的凭据永远不离开本机。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platforms](https://img.shields.io/badge/platforms-Web%20·%20CLI%20·%20MCP-lightgrey)
![Node](https://img.shields.io/badge/node-%E2%89%A520-339933)

<img src="docs/screenshots/overview-light.png" width="820" alt="Quota Watch 余量总览（示例数据）" />

</div>

---

## 为什么

同时开着好几个 AI 编程订阅的人都懂那一刻:写到一半,某个套餐悄无声息地到顶,一切
卡住。**quota-watch** 近实时地轮询每家的真实配额接口,归一成同一个模型,在你会看的
每个地方告诉你:还剩多少、几时重置。

## 亮点

- 🛰 **19 家原生集成** —— Claude Code、Codex(即你 ChatGPT 套餐里的 Codex 额度)、GLM、OpenCode Go、Kimi、Antigravity、Grok、Command Code,以及 Suno(月度音乐生成积分与下载次数)、ElevenLabs(月度语音积分、余额与重置时间)、Google Flow(视频/图片生成 credits)、Google Colab(计算单元 CU)、AutoDL(按量 GPU 余额与运行中实例速率)、Dreamina(即梦积分)、LibTV 和 DeepSeek、OpenRouter、AIHubMix、OrcaRouter 的按量付费余额。直连各家 HTTP 接口轮询(四处官方 CLI 代查例外:Antigravity 走官方 `agy usage --json`,Dreamina 积分接口带签名走 `dreamina user_credit`,Colab 官方 CLI 自己持有系统钥匙串的 OAuth 登录态,`flow` CLI 负责 FlowProxy 地址、凭据与 Tailscale 代理绕过)。GitHub Copilot 在路线图上。
- ⚡ **近实时** —— 用量变动时约 10 秒刷新,空闲时自动降频。GLM 一超配额你几秒就看到,不是等半小时。
- 🧭 **统一模型** —— 每个配额窗口带「类型」(session · day · week · month · balance),`5h`/`7d`/`1mo` 在每个端都按同一顺序呈现。
- 🔀 **每个订阅独立开关** —— 停掉某个订阅即停止采集并从看板、CLI 与 MCP 隐藏,随时在 setup 页恢复。
- 🎨 **一屏看全余量** —— 模型限额、媒体积分、GPU 余额一起看。点开服务可查重置时间和七天变化，支持浅色、深色及跟随系统。
- 📊 **跨机 LLM Token 消耗台账** —— 增量扫描本机及多台执行机的 CLI/Agent 会话日志(Claude Code 及 GLM/Kimi/OpenCode Go/Command Code wrapper、Codex、Antigravity、Grok),按今日 / 7 天 / 30 天 / 全部展示每日趋势、各渠道/模型/项目/主机拆解(含 fresh input / output / cache read & write)。
- 🤖 **MCP Server** —— agent 经 stdio 或 HTTPS 查询配额状态、拿按余量排序的派单建议、读取跨机 token 消耗。
- 🔒 **本地优先、隐私** —— SQLite 存本机;凭据只用于调各家自己的接口,从不上传任何地方。

## 网页看板

首页是一道彩虹，一家模型一条弧，弧有多长，最外层的通用额度就剩多少：有月额度看月，没有看周，再没有才看 5 小时。弧的末端是图标和百分比，中间一句话说结论：哪家用完了、哪家快用完了，或者都能用。旁边一家一个大数字，下面写还有几天重置；照这速度撑不到那天，就先写还能用几天；哪一项用完了，就写还要等多久。指到某一家，彩虹中间改说它，连 5 小时等短的额度一起。媒体积分和 GPU 余额各一张卡片，横条表示每个账户还能用多久。单个模型的专项额度单列，余额直接显示积分、次数、CU 或货币。用量分析里的 API 等效估值不是实际账单。下图为示例数据。

<img src="docs/screenshots/overview-dark.png" width="820" alt="Quota Watch 余量总览（示例数据）" />

[网页使用与接口](packages/web/README.md) · [设计规范](DESIGN.md)

## 快速上手

```bash
pnpm install
pnpm build

# 1. 连接渠道(网页 setup 页,支持凭据自动识别):
cd packages/web && npx next start -p 3000   # 打开 http://localhost:3000/setup
#    也可用 CLI:
node packages/cli/dist/index.js config add claude

# 2. 启动采集 daemon(内嵌 API 在 127.0.0.1:3737)
node packages/cli/dist/index.js daemon start

# 3. 开始盯
open http://localhost:3000
```

## 命令

| 命令 | 说明 |
|---|---|
| `quota-watch status [--json]` | 快速概览 |
| `quota-watch tokens [--range today\|7d\|30d\|all] [--provider <slug>] [--host <name>] [--scan] [--json]` | 跨机 LLM token 消耗统计与按渠道/模型/项目/主机拆解 |
| `quota-watch dashboard` | 交互式 TUI |
| `quota-watch config add/list/test/remove <provider>` | 管理渠道 |
| `quota-watch daemon start [--lan]` | 后台采集 + API(`--lan` 绑 `0.0.0.0` + token 认证,供局域网/隧道访问) |
| `quota-watch mcp` | 以 stdio 运行 MCP Server —— 让 agent 宿主读取额度状态 |

## MCP(面向 agent 派单)

`quota-watch mcp` 以 stdio 提供四个 MCP 工具:

| 工具 | 回答什么 |
|---|---|
| `get_quota_overview` | 全部渠道(或按 `provider` 过滤单个渠道):窗口、剩余 %、重置时间、燃烧预测、上次轮询新鲜度 |
| `recommend_channel` | 按可派单余量排序的渠道清单(感知数据陈旧与报错);LibTV、Google Colab 这类非模型派单账户只列出、不参与排名——它们的积分/算力换不来模型派单;因上游限流而等待的渠道,只要上次读数在 2 小时内仍参与排名(原因里会注明) |
| `quote_libtv` | LibTV 实时积分报价与余量核对(覆盖视频/图片/音频/文本):复用本机 `libtv` 登录态直调画布算价接口,按模型与具体参数(含参考视频/图/音频及各模式折扣)返回实付积分、原价、实时折扣和当前余额可跑次数;不传 `model`(或传 `models`/`query`)可并排比价 |
| `get_token_usage` | 汇总全部已接入主机与本机 CLI 日志的 LLM token 消耗(支持 `range` / `provider` / `host` / `tz_offset_min` 过滤),返回总消耗、每日趋势、分渠道/分模型/分项目/分主机拆解 |

接入宿主示例(Claude Code):

```bash
claude mcp add quota-watch -- node "$PWD/packages/cli/dist/index.js" mcp
```

**远程机器**用同一组工具走 streamable HTTP:daemon 的
HTTPS API 同时把 MCP 挂在 `/mcp`,同一 Bearer token 鉴权——经 frp 隧道任何服务器都能
连。TLS 证书默认只有 127.0.0.1 的 SAN;要加入隧道公网 IP,在首次生成证书前给 daemon
环境设 `QUOTA_WATCH_CERT_EXTRA_SANS="IP:<公网IP>"`(macOS launchd 模板已内置),
删掉 `~/.quota-watch/certs/server.{crt,key}` 后重启。CA 与各设备的 pin 不受影响。
远程机器上:

```bash
mkdir -p ~/.quota-watch && scp mac:~/.quota-watch/certs/ca.crt ~/.quota-watch/
echo 'export NODE_EXTRA_CA_CERTS="$HOME/.quota-watch/ca.crt"' >> ~/.shell_env
claude mcp add quota-watch --transport http https://<公网IP>:3737/mcp \
  --header "Authorization: Bearer <~/.quota-watch/config.json 里的 api token>"
```

## 支持的渠道

| 渠道 | 窗口 | 凭据 |
|---|---|---|
| Claude Code | 窗口随套餐:weekly(+细分池);Ultra(原 Max 20X)已无 5h 窗口(Anthropic 2026-10 取消),低档保留 5h | 复用 `~/.claude/.credentials.json`,自动刷新。用量接口按账号限流、且与 Claude Code 自己共用额度:遇到 429/403 是有明确结束时间的等待(显示为「上游限流,等待重试」,不算失败),按服务端给的 `Retry-After` 退避,与 Claude Code 自己的读取逻辑同一套纪律;登录本身未过期却收到 401 时同样只等待、不续期——仅当登录按自身记录已过期(约 8 小时无人使用)才续期一次 |
| Codex | 5h session、7d weekly | 复用 `~/.codex/auth.json` —— 即你的 **ChatGPT** 登录;显示的是 ChatGPT 套餐(Plus/Pro)里的 Codex 额度,自动刷新 |
| GLM-CN | 5h session、7d weekly | Coding Plan API key |
| OpenCode Go | 5h session、7d weekly、1mo monthly | Console API key（`OPENCODE_API_KEY`；美元级精确窗口）——遗留 `auth` cookie + workspace id 仍可用 |
| Kimi | 5h session、1mo monthly（Kimi 已取消 7d weekly，仅接口仍返回 7d 比例时显示） | Kimi Code API key |
| Antigravity | 5h + weekly Gemini 池(接口返回时也含 Claude+GPT 池) | 直接调用官方 `agy` CLI（`agy usage --json`，v1.5.22+），最小轮询间隔 5 分钟——无需打开桌面端，`agy` 自己持有登录态（`agy login`）与系统钥匙串/令牌文件 |
| Grok | 月度 credits | 复用 `grok login` / cliproxyapi 共享的 xAI OAuth 存储(`~/.cli-proxy-api/xai-*.json`),自动刷新 |
| Command Code | 5h session、7d weekly、1mo monthly(credits) | GOAT/Pro/Max 计划 API key（`user_…`）;每轮轮询实时读取 `~/.shell_env` 的 `$COMMANDCODE_API_KEY`（DB 值仅回退） |
| Suno | 月度生成积分（`credits (1mo)`）+ 剩余月度下载次数（`downloads`） | 仅使用 quota-watch 独立持有的 Suno MCP OAuth 令牌（`~/.quota-watch/suno-oauth.json`，0600），直调 `https://api.suno.com/mcp`（`account-usage`）并按 RFC 8707 自动续期；绝不读取、轮换或回退到 Claude Code / Codex / Antigravity 外部凭据（Suno 为 15 分钟单次轮换刷新令牌，共享会互杀） |
| ElevenLabs | 月度语音积分（`credits (1mo)`，含精确重置时间）+ 剩余积分余额（`balance (credits)`） | API key（`xi-api-key`，需 `user_read` 权限，直调 `GET /v1/user/subscription`）；每轮轮询实时读取 `~/.shell_env` 的 `$ELEVENLABS_API_KEY`（DB 值仅回退） |
| Google Flow | 总 credits 余额(+ 多账号时按账号拆分子窗口) | 调用本机 `flow` CLI（`flow credits --detail`），由 CLI 自己读取 `FLOWPROXY_URL`、`~/.shell_env` 中的 `FLOWPROXY_API_KEY` 与 Tailscale 直连配置 |
| Google Colab | Compute Units (CU) 余额(+ 运行中实例数与每小时消耗速率) | 复用官方 `colab` CLI（`google-colab-cli`），直接跑 `colab --auth oauth2 usage`，由官方 CLI 自己负责钥匙串读写、续期与查询 |
| AutoDL | 账户可用余额(CNY，有代金券时额外显示代金券余额，运行中实例数与每小时消耗在套餐标展示) | 按量付费开发者 Token（`Authorization: <token>` 无 `Bearer` 前缀），直调 `POST /api/v1/dev/wallet/balance` + `POST /api/v1/dev/instance/pro/list`；每轮轮询实时读取 `~/.shell_env` 的 `$AUTODL_TOKEN`（DB 值仅回退） |
| Dreamina | 积分余额(+ VIP 档位) | 复用官方 `dreamina` CLI 自己的 OAuth 登录态——积分 API 带请求签名,只有二进制能签,适配器跑 `dreamina user_credit` |
| LibTV | 每期会员积分(1mo,带重置时间)+ 赠送积分(生成优先扣这个池子)+ 账户总可用积分 | 复用官方 `libtv` CLI 的登录态(`~/.libtv/credentials.json`,或 `$LIBTV_TOKEN`——与 CLI 的优先级一致)。CLI 本身不报积分,适配器用这份登录态直接调 LibTV 自己的会员接口;接口无公开文档,对方改了需要跟着修。赠送积分接口不报总量——进度条按「会员额度之外的全部积分」推算;一旦账户里有充值积分就不再显示这条,不猜 |
| DeepSeek | 账户余额(CNY/USD) | 按量付费 API key;每轮轮询实时读取 `~/.shell_env` 的 `$DEEPSEEK_API_KEY`（DB 值仅回退） |
| OpenRouter | 累计 credits vs 用量 | 按量付费 API key;每轮轮询实时读取 `~/.shell_env` 的 `$OPENROUTER_API_KEY`（DB 值仅回退） |
| AIHubMix | 账户余额(USD) | console.aihubmix.com → 设置里的系统访问令牌(Manage Key);sk- 推理 key 查不了余额 |
| OrcaRouter | 账户余额(USD) + 按模型的免费额度 | 按量付费 API key;每轮轮询实时读取 `~/.shell_env` 的 `$ORC_ROUTER_API_KEY`（DB 值仅回退） |

*路线图:* **GitHub Copilot** 适配器(月度请求额度)已实现,但凭据接入尚未接进 app。

OpenCode Go 窗口语义(服务端定义):5h 是真滚动窗口;**weekly 周一 00:00 UTC 重置**;
**monthly 按你的账单周期时间戳重置**,不是自然月。

同时启用 OpenCode Go 与 Command Code 时,看板、CLI 与 MCP 会同步
`deepseek` / `opencode-go` wrapper 的溢出规则:OpenCode Go 三个窗口都有余量时只显示它;
任一窗口用尽(或其状态读不到)时自动改显示 Command Code GOAT,OpenCode Go 重置后再切回。
两者后台都保持采集;手动关掉任一渠道即退出这套联动并停止采集该渠道。两边都用尽时同时显示。

## 架构

```
quota-watch/
├── packages/core/    统一配额模型(窗口 kind)+ providers + 调度器
│                     + daemon HTTP API + CLI 凭据复用/刷新
├── packages/cli/     status · tokens · config · dashboard · daemon · mcp(stdio server)
├── packages/web/     Next.js 看板、用量分析、渠道设置与登录，:3000
├── scripts/          push-tokens.py(远程执行机增量上报本机 token 日志)
└── deploy/mac/       launchd agent:daemon + web(+ 可选 frp 隧道)
```

daemon 是中枢:轮询各家、把快照与 token 台账存进 SQLite、对外提供一个 HTTPS API(`/health`、
`/quota`、`/poll`、`/tokens`、`/tokens/ingest`、`/mcp`)。网页仪表盘与 MCP 客户端都是它的视图。

采集请求如果是断在网络路径上(代理切节点、DNS、路由抖动),10 秒后补采一次,不等下一轮;
这类失败还在时,`/quota` 用 `poll.network: true` 标出该渠道——仪表盘显示「网络不通」,
而不是「采集失败」。

渠道显示什么,以它最近一次成功采集带回来的为准。上游不再返回的窗口——套餐变动取消了某项
限制(Codex 从 Plus 升回 Pro 后 5 小时窗口消失)、上游改名——在那一次采集后就从所有界面消失,
不会停在旧读数上;它的历史保留一天,以备它回来。

渠道的采集状态分四种:`ok`;`rate_limited`,上游限流,沿用上一次读数;`auth_expired`,登录失效——
仪表盘提示重新登录,`recommend_channel` 不再推荐该渠道;`error`。`poll.lastOkAt` 是当前读数
最近一次被确认的时间。

## 配置

`~/.quota-watch/config.json`(按需创建):

```json
{
  "poll": { "fastMs": 10000, "baseMs": 15000, "idleMs": 60000 },
  "api":  { "host": "127.0.0.1", "port": 3737, "token": null },
  "hiddenWindows": { "antigravity": ["Claude+GPT (5h)", "Claude+GPT (weekly)"] }
}
```

daemon API 对回环客户端免认证;非回环(局域网/公网)客户端需带
`Authorization: Bearer <api.token>`,由 `daemon start --lan` 自动生成。

`hiddenWindows` 让指定窗口不再出现在任何界面上——网页、`status` 以及 `get_quota_overview` / `recommend_channel` 两个 MCP 工具(被隐藏的池子也不会再拉低该渠道的派单评分)。按「渠道标识 + 窗口完整名称」配置。只是不显示:采集照常进行,删掉这条规则,窗口连同历史一起回来。daemon 只在启动时读取这个文件,改完要重启 daemon(网页那边即时生效)。

## 隐私

- **Claude / Codex / LibTV** 复用官方 CLI 已在磁盘上存好的 token —— 无需粘贴。前两家由 quota-watch 就地刷新;LibTV 的登录态以 `libtv login` 最后写入的为准(过期后重新登录)。Google Colab 直接调用本机 `colab` CLI，由 CLI 自己读写系统钥匙串里的登录态。
- **Antigravity** 直接调用官方 `agy` CLI（`agy usage --json`），quota-watch 不读取也不提取任何 Antigravity OAuth 令牌。
- 你提供的凭据(GLM / Kimi / OpenCode Go)只写进本机 `~/.quota-watch/data.db`(权限 600)。
- 凭据只留在本地,只用于调各家自己的配额接口,从不上传。网页只收到凭据的**字段名**。

## 许可

[MIT](LICENSE)
