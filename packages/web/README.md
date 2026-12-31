# Quota Watch · Web

Run from the workspace root with a current Node.js LTS release and pnpm:

```sh
pnpm install --frozen-lockfile
pnpm --filter @quota-watch/core build
pnpm --filter @quota-watch/web dev
```

For a production build replace the last command with `pnpm --filter @quota-watch/web build` followed by `pnpm --filter @quota-watch/web start`. The web process needs the same home directory as the collector: it reads the local SQLite database, provider metadata, daemon configuration and local CA. Protect any network deployment with the existing password/session configuration. Never check in secrets, a database, or personal screenshots.

## Navigation

- `/` shows remaining quota, media credits and GPU balances together. Old `?tab=llm|media|diffusion|gpu` links target the relevant group; `?tab=tokens` redirects to `/tokens`. Focus a model and use Up/Down or Home/End to move between models. Enter or Space opens the detail dialog. Use the arrow keys on the chart to inspect observations and Esc to return to the original service.
- `/tokens` shows usage over time as one band per service, with totals and breakdowns by provider, model, project or host. Point at a time, or focus the chart and use the arrow keys, to read that stretch of time; select a band or an entry of the legend to look at one service. Changing the time range keeps the chosen breakdown. The ledger uses a rolling interval: 7 days may intersect 8 local calendar dates. API-equivalent estimates are not charges.
- `/setup` manages collection. `/setup?id=<providerId>` opens a specific account. Removing an account deletes its stored credentials, poll state and quota snapshots. Use a disposable database when testing mutations.
- `/login` exchanges the access password for the standard 30-day session. The theme menu offers system, light and dark modes. Authenticated pages use the shared session gate; HTTP logout clears the same cookie as HTTP login.

## Web API changes

`GET /api/quota/history?providerId=<id>` is a session-protected, non-cached read. It is requested when opening a detail and if the displayed windows change. It returns `{providerId, since, until, lastOkAt, windows}` for the last seven days; each window has `windowName`, `windowKind`, `unit` and `points` with timestamp, used, total and remainingPct. Missing ID: 400. Unknown, disabled or fallback-hidden account: 404. Hidden and retired windows do not appear. No new tables, background collection or daemon endpoint.

`GET /api/quota/trends` is a session-protected, non-cached read for the overview, requested on opening and every five minutes. It returns `{[providerId]: {name, points: [[ms, value], …], month?}}`: the last seven days of the main limit (remaining percent) or balance (remaining amount) of every enabled account. A balance or a monthly limit also has `month: {spent, days, high}` for the last thirty days: what was spent, on how many days there was something to spend, and the most there was. Accounts without observations are left out.

`GET /api/tokens` also returns `slots: {stepMin, list}`: the range in equal steps aligned to local midnight by the requested offset, at most 32 of them, gaps included. The slots always add up to the totals. Each entry has `at` and, per service, `tokens`, `equivalent` and `calls`.

Snapshots are written only when readings change. The latest matching observation before the interval supplies a starting point when a successful collection is known within it. For dense windows, two-hour groups retain first, last, minimum and maximum. A change of unit discards incompatible old points. For cash, counts and other balances the plotted value is the remaining amount, not the placeholder percentage.

`POST /api/providers` accepts an optional account `id` for updates. It must match the given `slug` (404 otherwise); an ambiguous slug without an ID is rejected with 409. OpenCode Go accepts an API key or the legacy workspace ID and auth cookie pair. With `autoImport: true`, `source: "env"` requests the API key; omitting source keeps the legacy cookie import. Input secrets are never echoed.

## Checks and assets

Run `pnpm test` and `pnpm build` at the root. See [DESIGN.md](../../DESIGN.md) for the UI and regression checklist. The screenshots in the root README use example data. Service symbols in `public/brands` are from [Lobe Icons](https://github.com/lobehub/lobe-icons) (MIT, license alongside the assets; the Codex mark has a transparent background). Hanken Grotesk (variable) is bundled from Fontsource. Source Serif 4 (numbers, and Latin in titles), Noto Sans SC and Noto Serif SC are subset locally in `src/fonts`. All of them are under the SIL Open Font License. The arcs and ribbons are drawn with WebGL 2; without it the same layout is rendered in CSS and SVG. System CJK fonts supply strings outside the subset. No external image or font requests are needed.
