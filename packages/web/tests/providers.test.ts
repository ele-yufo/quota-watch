import { beforeEach, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import { POST } from "../src/app/api/providers/route";

const store = vi.hoisted(
  () => new Map<string, { id: string; provider: string; credentials: Record<string, string> }>(),
);
vi.mock("@/lib/session", () => ({ requireSession: () => null }));
vi.mock("@/lib/daemon-fetch", () => ({ fetchDaemon: vi.fn() }));
vi.mock("@quota-watch/core", () => ({
  QuotaDB: class {
    listProviders() {
      return [...store.values()];
    }
    upsertProvider(p: { id: string; provider: string; credentials: Record<string, string> }) {
      store.set(p.id, p);
    }
    close() {}
  },
  loadAppConfig: () => ({ api: { port: 1234 } }),
  getProviderAuthMeta: () => ({
    authKind: "api-key",
    envVar: "OPENCODE_API_KEY",
    fields: ["apiKey", "workspaceId", "authCookie"].map((key) => ({ key })),
  }),
  readShellEnvVar: () => "env-credential",
  resolveOpenCodeGoCredentials: () => ({ workspaceId: "office", authCookie: "detected-cookie" }),
}));
beforeEach(() => store.clear());

async function post(payload: Record<string, unknown>) {
  return POST({ json: async () => ({ slug: "opencode-go", ...payload }) } as NextRequest);
}

it("treats Go API keys and legacy cookie pairs as alternatives without exposing them", async () => {
  expect((await post({ credentials: { authCookie: "incomplete" } })).status).toBe(400);
  for (const credentials of [
    { apiKey: "fixture" },
    { workspaceId: "home", authCookie: "fixture" },
  ]) {
    const res = await post({ credentials });
    expect(res.ok).toBe(true);
    expect(await res.json()).not.toHaveProperty("credentials");
    expect([...store.values()][0].credentials).toEqual(credentials);
  }
  await post({ autoImport: true, source: "env" });
  expect([...store.values()][0].credentials).toEqual({ apiKey: "env-credential" });
  await post({ autoImport: true });
  expect([...store.values()][0].credentials).toEqual({
    workspaceId: "office",
    authCookie: "detected-cookie",
  });
});

it("edits only the requested account and refuses ambiguous or stale selections", async () => {
  for (const id of ["one", "two"])
    store.set(id, { id, provider: "opencode-go", credentials: { apiKey: id } });
  expect((await post({ apiKey: "new" })).status).toBe(409);
  expect((await post({ apiKey: "new", id: "gone" })).status).toBe(404);
  expect((await post({ apiKey: "new", id: "two" })).status).toBe(200);
  expect(store.get("one")?.credentials.apiKey).toBe("one");
  expect(store.get("two")?.credentials.apiKey).toBe("new");
});
