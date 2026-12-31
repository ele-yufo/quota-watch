import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { QuotaDB, sortSnapshotsForDisplay, providerDisplayTier, withoutHiddenWindows } from "../src/db.js";
import type { LatestSnapshot, ProviderConfig, UsageSnapshot } from "../src/db.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unlinkSync, existsSync } from "node:fs";

function tmpDbPath(): string {
  return join(tmpdir(), `qw-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

describe("QuotaDB", () => {
  let dbPath: string;
  let db: QuotaDB;

  beforeEach(() => {
    dbPath = tmpDbPath();
    db = new QuotaDB(dbPath);
  });

  afterEach(() => {
    db.close();
    if (existsSync(dbPath)) unlinkSync(dbPath);
  });

  // ── helpers ──────────────────────────────────────────────────────

  const now = () => new Date().toISOString();

  const makeProvider = (overrides?: Partial<ProviderConfig>): ProviderConfig => ({
    id: "openai-main",
    provider: "openai",
    displayName: "OpenAI Main",
    credentials: { apiKey: "***" },
    enabled: true,
    createdAt: now(),
    updatedAt: now(),
    ...overrides,
  });

  const makeSnapshot = (overrides?: Partial<UsageSnapshot>): UsageSnapshot => ({
    timestamp: now(),
    provider: "openai",
    account: "main",
    windowName: "daily",
    windowKind: "day",
    used: 50,
    total: 100,
    unit: "requests",
    resetAt: null,
    ...overrides,
  });

  // ── DB creation & migration ──────────────────────────────────────

  it("creates a database file", () => {
    expect(existsSync(dbPath)).toBe(true);
  });

  it("runs migrations without error on a fresh DB", () => {
    // constructor already ran migrations; re-opening proves tables persist
    db.close();
    const db2 = new QuotaDB(dbPath);
    const providers = db2.listProviders();
    expect(providers).toEqual([]);
    db2.close();
    // re-open so afterEach close() works
    db = new QuotaDB(dbPath);
  });

  // ── Provider CRUD ────────────────────────────────────────────────

  it("upserts and retrieves a provider", () => {
    const p = makeProvider();
    db.upsertProvider(p);

    const fetched = db.getProvider("openai-main");
    expect(fetched).toEqual(p);
  });

  it("returns null for missing provider", () => {
    expect(db.getProvider("nonexistent")).toBeNull();
  });

  it("lists all providers", () => {
    db.upsertProvider(makeProvider({ id: "p1" }));
    db.upsertProvider(makeProvider({ id: "p2", displayName: "Second" }));

    const all = db.listProviders();
    expect(all).toHaveLength(2);
    expect(all.map((p) => p.id)).toContain("p1");
    expect(all.map((p) => p.id)).toContain("p2");
  });

  it("updates a provider on upsert", () => {
    db.upsertProvider(makeProvider());
    db.upsertProvider(makeProvider({ displayName: "Updated Name", updatedAt: now() }));

    const fetched = db.getProvider("openai-main");
    expect(fetched!.displayName).toBe("Updated Name");
    expect(db.listProviders()).toHaveLength(1);
  });

  it("deletes a provider", () => {
    db.upsertProvider(makeProvider());
    db.deleteProvider("openai-main");
    expect(db.getProvider("openai-main")).toBeNull();
  });

  it("deletes a provider with snapshots and poll state (FK children first)", () => {
    // Regression: the old single-statement delete threw a FK constraint error
    // for any provider that had actually collected data — which is every real
    // provider — making the setup page's remove button silently useless.
    db.upsertProvider(makeProvider());
    db.insertSnapshot(makeSnapshot(), "openai-main");
    db.recordPoll("openai-main", "ok");

    db.deleteProvider("openai-main");

    expect(db.getProvider("openai-main")).toBeNull();
    expect(db.getLatestSnapshots()).toHaveLength(0);
    expect(db.getPollState("openai-main")).toBeNull();
  });

  it("records a rate_limited wait with its reason and keeps the last plan", () => {
    db.upsertProvider(makeProvider());
    db.recordPoll("openai-main", "ok", undefined, "Team");
    db.recordPoll("openai-main", "rate_limited", "Anthropic is rate-limiting usage reads (HTTP 429)");
    const state = db.getPollState("openai-main")!;
    expect(state.lastStatus).toBe("rate_limited");
    expect(state.lastError).toContain("rate-limiting");
    expect(state.plan).toBe("Team");
  });

  // ── Snapshot insert & query ──────────────────────────────────────

  it("clamps remaining_pct to 0 for over-limit PAYG balances", () => {
    // Over-limit OpenRouter (usage > credits) must never persist a negative
    // remaining_pct — the dashboard renders it as a negative dollar amount.
    db.upsertProvider(makeProvider({ id: "prov-1" }));

    db.insertSnapshot(
      makeSnapshot({ windowName: "credits", used: 12, total: 10, unit: "usd" }),
      "prov-1",
    );

    const rows = db.getLatestSnapshots();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.remainingPct).toBe(0);
  });

  it("inserts and queries snapshots", () => {
    // Create the provider first (FK constraint)
    db.upsertProvider(makeProvider({ id: "prov-1" }));

    const ts1 = "2026-06-30T10:00:00.000Z";
    const ts2 = "2026-06-30T11:00:00.000Z";

    db.insertSnapshot(makeSnapshot({ timestamp: ts1, used: 30 }), "prov-1");
    db.insertSnapshot(makeSnapshot({ timestamp: ts2, used: 60 }), "prov-1");

    const snaps = db.getSnapshots("prov-1", "daily", ts1);
    expect(snaps).toHaveLength(2);
    expect(snaps[0].used).toBe(30);
    expect(snaps[1].used).toBe(60);
  });

  it("filters snapshots by since", () => {
    db.upsertProvider(makeProvider({ id: "p1" }));

    db.insertSnapshot(makeSnapshot({ timestamp: "2026-06-30T10:00:00.000Z", used: 30 }), "p1");
    db.insertSnapshot(makeSnapshot({ timestamp: "2026-06-30T12:00:00.000Z", used: 60 }), "p1");

    const snaps = db.getSnapshots("p1", "daily", "2026-06-30T11:00:00.000Z");
    expect(snaps).toHaveLength(1);
    expect(snaps[0].used).toBe(60);
  });

  it("filters snapshots by provider and window", () => {
    db.upsertProvider(makeProvider({ id: "p1" }));
    db.upsertProvider(makeProvider({ id: "p2", displayName: "Provider 2" }));

    db.insertSnapshot(makeSnapshot({ windowName: "daily" }), "p1");
    db.insertSnapshot(makeSnapshot({ windowName: "monthly" }), "p1");
    db.insertSnapshot(makeSnapshot({ windowName: "daily" }), "p2");

    expect(db.getSnapshots("p1", "daily", "2000-01-01")).toHaveLength(1);
    expect(db.getSnapshots("p1", "monthly", "2000-01-01")).toHaveLength(1);
    expect(db.getSnapshots("p2", "daily", "2000-01-01")).toHaveLength(1);
  });

  // ── Data governance: change-only writes + maintenance ─────────────

  it("skips a snapshot identical to the latest row", () => {
    db.upsertProvider(makeProvider({ id: "openai-main" }));
    const snap = makeSnapshot({ timestamp: "2026-07-01T10:00:00.000Z", used: 30, total: 100, unit: "requests", resetAt: null });

    expect(db.insertSnapshot(snap, "openai-main")).toBe(true);
    // Same values, newer timestamp → skipped (no information added).
    expect(db.insertSnapshot({ ...snap, timestamp: "2026-07-01T10:10:00.000Z" }, "openai-main")).toBe(false);
    // A used value change → written.
    expect(db.insertSnapshot({ ...snap, timestamp: "2026-07-01T10:10:00.000Z", used: 31 }, "openai-main")).toBe(true);
    // Only a resetAt change → written (reset moves the window's clock).
    expect(db.insertSnapshot({ ...snap, timestamp: "2026-07-01T10:20:00.000Z", resetAt: "2026-07-01T12:00:00.000Z" }, "openai-main")).toBe(true);

    const rows = db.getSnapshots("openai-main", "daily", "2026-01-01T00:00:00.000Z");
    expect(rows).toHaveLength(3);
  });

  it("skips per provider+window independently", () => {
    db.upsertProvider(makeProvider({ id: "openai-main" }));
    const snap = makeSnapshot({ timestamp: "2026-07-01T10:00:00.000Z", used: 30 });

    db.insertSnapshot(snap, "openai-main");
    db.insertSnapshot({ ...snap, windowName: "monthly" }, "openai-main");
    // Re-insert daily — skipped even though monthly was written since.
    expect(db.insertSnapshot({ ...snap, timestamp: "2026-07-01T10:05:00.000Z" }, "openai-main")).toBe(false);
  });

  it("performMaintenance prunes old data and keeps the DB usable", () => {
    db.upsertProvider(makeProvider({ id: "openai-main" }));
    const ago = (days: number, used: number) =>
      db.insertSnapshot(
        makeSnapshot({ timestamp: new Date(Date.now() - days * 86_400_000).toISOString(), used }),
        "openai-main",
      );
    ago(60, 5);
    ago(45, 10);
    ago(0, 20);

    db.performMaintenance(30);
    // The one before the thirty days stays: they begin with its value.
    const kept = db.getSnapshots("openai-main", "daily", "2000-01-01T00:00:00.000Z");
    expect(kept.map((row) => row.used).sort((a, b) => a - b)).toEqual([10, 20]);
  });
});

describe("sortSnapshotsForDisplay", () => {
  const row = (
    providerType: string,
    displayName: string,
    windowKind: "session" | "balance",
  ): LatestSnapshot => ({
    providerId: `${providerType}-id`,
    displayName,
    providerType,
    windowName: "w",
    windowKind,
    used: 1,
    total: 100,
    unit: "requests",
    remainingPct: 99,
    resetAt: null,
    timestamp: "2026-09-21T00:00:00.000Z",
  });

  it("pins the preferred provider order; balance rows sink to the bottom", () => {
    const rows = [
      row("grok", "Grok", "session"),
      row("kimi", "Kimi", "session"),
      row("aihubmix", "AIHubMix", "balance"),
      row("glm-cn", "GLM CN", "session"),
      row("claude", "Claude Code", "session"),
      row("codex", "OpenAI Codex", "session"),
      row("antigravity", "Antigravity", "session"),
      row("commandcode", "Command Code", "session"),
      row("opencode-go", "OpenCode Go", "session"),
      row("suno", "Suno", "balance"),
      row("elevenlabs", "ElevenLabs", "balance"),
      row("flow", "Google Flow", "balance"),
      row("colab", "Google Colab", "balance"),
      row("autodl", "AutoDL", "balance"),
      row("libtv", "LibTV", "balance"),
      row("dreamina", "Dreamina", "balance"),
    ];
    expect(sortSnapshotsForDisplay(rows).map((r) => r.displayName)).toEqual([
      "Claude Code",
      "OpenAI Codex",
      "Antigravity",
      "GLM CN",
      "Command Code",
      "OpenCode Go",
      "Kimi",
      "Grok",
      "LibTV",
      "Google Flow",
      "Dreamina",
      "ElevenLabs",
      "Suno",
      "Google Colab",
      "AutoDL",
      "AIHubMix",
    ]);
  });

  it("keeps a pinned balance row (negative priority) above the PAYG block", () => {
    // Dreamina's VIP credits are a pinned balance (-1): it must NOT sink below
    // the progress-bar providers, only below unpinned balances' superiors.
    const rows = [
      row("aihubmix", "AIHubMix", "balance"),
      row("deepseek", "DeepSeek", "balance"),
      row("dreamina", "Dreamina", "balance"),
      row("claude", "Claude Code", "session"),
    ];
    expect(sortSnapshotsForDisplay(rows).map((r) => r.displayName)).toEqual([
      "Claude Code",
      "Dreamina",
      "AIHubMix",
      "DeepSeek",
    ]);
  });

  it("providerDisplayTier: a pinned balance-only provider ranks with progress-bar providers", () => {
    // Same exception as the snapshot sort — otherwise the /quota provider
    // tiers keep Dreamina below Antigravity while the snapshot sort floats it,
    // and the two surfaces disagree.
    expect(providerDisplayTier([])).toBe(2);
    expect(providerDisplayTier([row("aihubmix", "AIHubMix", "balance")])).toBe(1);
    expect(providerDisplayTier([row("dreamina", "Dreamina", "balance")])).toBe(0);
    // LibTV (-7) .. Suno (-3), Colab (-2), AutoDL (-1) are pinned above PAYG
    expect(providerDisplayTier([row("suno", "Suno", "balance")])).toBe(0);
    expect(providerDisplayTier([row("elevenlabs", "ElevenLabs", "balance")])).toBe(0);
    expect(providerDisplayTier([row("autodl", "AutoDL", "balance")])).toBe(0);
    expect(providerDisplayTier([row("flow", "Google Flow", "balance")])).toBe(0);
    expect(providerDisplayTier([row("libtv", "LibTV", "balance")])).toBe(0);
    expect(providerDisplayTier([row("colab", "Google Colab", "balance")])).toBe(0);
    expect(providerDisplayTier([row("claude", "Claude Code", "session")])).toBe(0);
    expect(
      providerDisplayTier([
        row("dreamina", "Dreamina", "balance"),
        row("claude", "Claude Code", "session"),
      ]),
    ).toBe(0);
  });
});

describe("withoutHiddenWindows", () => {
  const snap = (providerType: string, windowName: string): LatestSnapshot => ({
    providerId: `${providerType}-id`,
    displayName: providerType,
    providerType,
    windowName,
    windowKind: "session",
    used: 1,
    total: 100,
    unit: "percent",
    remainingPct: 99,
    resetAt: null,
    timestamp: "2026-11-26T00:00:00.000Z",
  });

  it("drops only the named windows of the named provider", () => {
    const rows = [
      snap("antigravity", "Claude+GPT (5h)"),
      snap("antigravity", "Gemini (5h)"),
      snap("claude", "Claude+GPT (5h)"), // same name, other provider — a rule is per slug
      snap("antigravity", "Claude+GPT (weekly)"),
    ];
    const kept = withoutHiddenWindows(rows, { antigravity: ["Claude+GPT (5h)", "Claude+GPT (weekly)"] });
    expect(kept.map((r) => `${r.providerType}:${r.windowName}`)).toEqual([
      "antigravity:Gemini (5h)",
      "claude:Claude+GPT (5h)",
    ]);
    // the input is not mutated — callers hand the same rows to other readers
    expect(rows).toHaveLength(4);
  });

  it("is the identity when nothing is configured", () => {
    const rows = [snap("antigravity", "Claude+GPT (5h)")];
    expect(withoutHiddenWindows(rows, undefined)).toBe(rows);
    expect(withoutHiddenWindows(rows, {})).toEqual(rows);
  });
});
