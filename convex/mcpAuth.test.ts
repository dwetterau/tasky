/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import componentSchema from "../node_modules/@convex-dev/better-auth/dist/component/schema.js";
import { components, internal } from "./_generated/api";
import schema from "./schema";
import { modules } from "./test.setup";

const componentModules = import.meta.glob(
  "../node_modules/@convex-dev/better-auth/dist/component/**/*.js",
);
const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  const t = convexTest(schema, modules);
  t.registerComponent("betterAuth", componentSchema, componentModules);
  return t;
}
type T = ReturnType<typeof setup>;
const client = (clientId: string) => ({
  name: "Synthetic client",
  clientId,
  type: "public",
  redirectURLs: "http://localhost:8787/callback",
});
async function insert(
  t: T,
  table: "oauthApplication" | "oauthConsent" | "oauthAccessToken",
  rows: Record<string, unknown>[],
) {
  await t.run(async (ctx) => {
    // The component's tables are only reachable through its own context.
    for (const row of rows)
      await ctx.runMutation(components.betterAuth.adapter.create, {
        input: { model: table, data: row },
      });
  });
}
async function clientIds(t: T) {
  return t.run(async (ctx) => {
    const result = await ctx.runQuery(components.betterAuth.adapter.findMany, {
      model: "oauthApplication",
      paginationOpts: { numItems: 5000, cursor: null },
    });
    return result.page.map((row: { clientId: string }) => row.clientId).sort();
  });
}

test("prunes old unreferenced clients across batches and keeps the rest", async () => {
  const t = setup();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  await insert(t, "oauthApplication", [
    client("consented"),
    client("tokened"),
    ...Array.from({ length: 1200 }, (_, i) => client(`junk-${i}`)),
  ]);
  await insert(t, "oauthConsent", [
    {
      clientId: "consented",
      userId: "user-1",
      scopes: "openid",
      consentGiven: true,
    },
  ]);
  await insert(t, "oauthAccessToken", [
    {
      clientId: "tokened",
      userId: "user-1",
      accessToken: "a",
      refreshToken: "r",
    },
    // A token whose client row is absent must not break the run.
    {
      clientId: "trusted-client",
      userId: "user-1",
      accessToken: "b",
      refreshToken: "s",
    },
  ]);
  vi.setSystemTime(new Date("2026-01-10T00:00:00Z"));
  await insert(t, "oauthApplication", [client("just-registered")]);
  vi.setSystemTime(new Date("2026-01-10T01:00:00Z"));

  await t.mutation(internal.mcpAuth.pruneClients, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);

  expect(await clientIds(t)).toEqual([
    "consented",
    "just-registered",
    "tokened",
  ]);

  // Once its grace period passes, a client nobody authorized is removed too.
  vi.setSystemTime(new Date("2026-01-10T00:00:00Z").getTime() + DAY + 1);
  await t.mutation(internal.mcpAuth.pruneClients, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(await clientIds(t)).toEqual(["consented", "tokened"]);
});
