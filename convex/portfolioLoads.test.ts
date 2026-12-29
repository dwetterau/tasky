// Portfolio names, tickers and figures below are synthetic.
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth")>()),
  getAuthUserId: vi.fn(async () => "user-1"),
}));
vi.mock("./apiKeys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./apiKeys")>()),
  decryptApiKey: vi.fn(async (value: string) => value),
}));

import { api, internal } from "./_generated/api";
import { decodeHistory } from "./lib/compactHistory";
import { withAssumedHoldings } from "./lib/assumedHoldings";
import { createAccountSnapshotPayload } from "./lib/accountSnapshots";
import schema from "./schema";
import { modules } from "./test.setup";

const userId = "user-1";
const NOW = Date.parse("2026-03-06T18:00:00Z");
let requests: string[];

function snapshotRecord(account: string, date: string, value: number) {
  return {
    id: `${account}-${date}`,
    fields: {
      "Snapshot JSON": JSON.stringify(
        createAccountSnapshotPayload({
          accountRecordId: account,
          accountName: account,
          date,
          capturedAt: Date.parse(`${date}T22:00:00Z`),
          positions: [
            {
              positionRecordId: `${account}-p`,
              ticker: "AAA",
              name: "Alpha",
              quantity: 10,
              costBasis: 50,
              value,
              marketDate: date,
              previousMarketDate: "2026-03-04",
              previousValue: value - 10,
            },
          ],
        }),
      ),
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const url = new URL(input);
      const table = decodeURIComponent(url.pathname.split("/").at(-1)!);
      requests.push(table);
      const account = url.searchParams.get("view") === "viwA" ? "acc1" : "acc2";
      const from = /'(.+)'/.exec(url.searchParams.get("filterByFormula") ?? "");
      const records =
        table === "Positions"
          ? [
              {
                id: `${account}-p`,
                createdTime: "2026-01-01T00:00:00Z",
                fields: {
                  Ticker: "AAA",
                  Name: "Alpha",
                  Quantity: 10,
                  Value: 120,
                  "Cost Basis": 50,
                  Account: [account],
                  Notes: "never cached",
                },
              },
            ]
          : ["2026-01-15", "2026-03-04", "2026-03-05"]
              .filter((date) => date >= from![1]!)
              .flatMap((date) => [
                snapshotRecord("acc1", date, 120),
                snapshotRecord("acc2", date, 120),
              ]);
      return Response.json({ records });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function setup() {
  const t = convexTest(schema, modules);
  const portfolioId = await t.run(async (ctx) => {
    for (const [type, value] of [
      ["portfolio_airtable_api_key", "key"],
      ["portfolio_airtable_base_id", "base"],
    ] as const) {
      await ctx.db.insert("apiKeys", {
        userId,
        type,
        encryptedValue: value,
        iv: "iv",
        name: type,
        keyVersion: 1,
        updatedAt: 0,
      });
    }
    const ids = [];
    for (const [index, view] of ["viwA", "viwB"].entries()) {
      ids.push(
        await ctx.db.insert("portfolios", {
          userId,
          name: `Portfolio ${index}`,
          airtableViewId: view,
          startDate: "2026-01-01",
          isDefault: index === 0,
          displayOrder: index,
          createdAt: 0,
          updatedAt: 0,
        }),
      );
    }
    return ids[0]!;
  });
  return { t, portfolioId };
}

it("answers from Airtable once, then from the cache", async () => {
  const { t, portfolioId } = await setup();

  const first = await t.action(api.portfolio.getSnapshot, {
    allPortfolios: true,
    client: "web",
  });
  expect(first.status).toBe("ok");
  expect(first.summary).toMatchObject({
    totalCurrentValue: 240,
    dayReturn: 20,
    latestPriceDate: "2026-03-05",
  });
  await t.finishInProgressScheduledFunctions();
  await vi.waitFor(async () => {
    const state = await t.run((ctx) =>
      ctx.db.query("portfolioSnapshotCacheStates").first(),
    );
    expect(state!.buildStartedAt).toBeUndefined();
  });

  // The build leaves the cache stale, so one read checks for newer days.
  requests = [];
  const second = await t.action(api.portfolio.getSnapshot, {
    allPortfolios: true,
  });
  expect(second).toEqual(first);
  expect(requests).toEqual(["Account Snapshots"]);

  // Other portfolios and all of history need nothing more from Airtable.
  requests = [];
  const single = await t.action(api.portfolio.getSnapshot, { portfolioId });
  expect(single.summary.totalCurrentValue).toBe(120);
  const history = await t.action(api.portfolio.getCompactHistory, {
    allPortfolios: true,
    client: "web",
  });
  const legacy = await t.action(api.portfolio.getSnapshotHistory, {
    allPortfolios: true,
  });
  expect(requests).toEqual([]);
  expect(decodeHistory(history.data).map((point) => point.date)).toEqual([
    "2026-01-15",
    "2026-03-04",
    "2026-03-05",
  ]);
  expect(decodeHistory(history.data)).toEqual(
    legacy.points.map((point) => ({
      date: point.date,
      totalValue: point.totalValue,
      totalCostBasis: point.totalCostBasis,
      holdings: point.holdings,
    })),
  );

  // Positions are asked for again after five minutes, unless anything will do.
  vi.setSystemTime(NOW + 10 * 60_000);
  const stale = await t.action(api.portfolio.getSnapshot, {
    portfolioId,
    allowStale: true,
  });
  expect(stale.positionsFetchedAt).toBe(NOW);
  expect(requests).toEqual([]);
  const fresh = await t.action(api.portfolio.getSnapshot, { portfolioId });
  expect(fresh.positionsFetchedAt).toBe(NOW + 10 * 60_000);
  expect(requests).toEqual(["Positions"]);

  const { loads } = await t.query(internal.portfolio.listLoadsForMcp, {
    userId,
    since: 0,
  });
  expect(loads).toHaveLength(7);
  expect(loads.find((load) => load.kind === "history")).toMatchObject({
    airtableRequests: 0,
    status: "ok",
  });
  expect(loads.at(-1)).toMatchObject({
    kind: "snapshot",
    client: "web",
    allPortfolios: true,
    airtableRequests: 3,
  });
  const stored = await t.run((ctx) =>
    ctx.db.query("portfolioPositionRecords").collect(),
  );
  expect(JSON.stringify(stored)).not.toContain("never cached");
}, 20_000);

it("deletes load records after a month", async () => {
  const { t } = await setup();
  await t.run(async (ctx) => {
    for (const at of [NOW - 31 * 86_400_000, NOW - 86_400_000]) {
      await ctx.db.insert("portfolioLoads", {
        userId,
        at,
        kind: "history",
        client: "web",
        portfolioIds: [],
        allPortfolios: true,
        status: "ok",
        durationMs: 1,
        airtableRequests: 0,
        convexBytes: 0,
        responseBytes: 0,
      });
    }
  });
  await t.mutation(internal.portfolio.cleanupLoads, {});
  const kept = await t.run((ctx) => ctx.db.query("portfolioLoads").collect());
  expect(kept.map((load) => load.at)).toEqual([NOW - 86_400_000]);
});

it("starts a range on its own date, at market prices", async () => {
  // Past the first test's clock, which the Airtable throttle remembers.
  vi.setSystemTime(NOW + 60 * 60_000);
  const { t, portfolioId } = await setup();
  vi.stubEnv("ALPACA_API_KEY", "key");
  vi.stubEnv("ALPACA_SECRET_KEY", "secret");
  const airtable = fetch;
  let priceRequests = 0;
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    if (url.hostname !== "data.alpaca.markets") return await airtable(input);
    priceRequests += 1;
    return Response.json({
      bars: {
        AAA: [
          { t: "2025-12-01T05:00:00Z", c: 8 },
          { t: "2026-01-14T05:00:00Z", c: 11 },
          { t: "2026-01-15T05:00:00Z", c: 12 },
        ],
      },
    });
  });
  // The portfolio itself was only set up after the range begins.
  await t.run((ctx) => ctx.db.patch(portfolioId, { startDate: "2026-02-01" }));

  const load = async () => {
    const history = await t.action(api.portfolio.getCompactHistory, {
      portfolioId,
      startDate: "2025-12-05",
      assumeEarlier: true,
    });
    expect(history.status).toBe("ok");
    return withAssumedHoldings(decodeHistory(history.data));
  };
  const points = await load();
  expect(points[0]).toMatchObject({
    date: "2025-12-05",
    totalValue: 80,
    holdings: [{ ticker: "AAA", quantity: 10, value: 80 }],
  });
  expect(points.find((point) => point.date === "2026-01-14")).toMatchObject({
    totalValue: 110,
  });
  // Days that are over keep their price, so nothing is fetched twice.
  expect(await load()).toEqual(points);
  expect(priceRequests).toBe(1);

  const recorded = await t.action(api.portfolio.getCompactHistory, {
    portfolioId,
    startDate: "2025-12-05",
  });
  expect(
    decodeHistory(recorded.data).every((point) => point.date >= "2026-02-01"),
  ).toBe(true);
  vi.unstubAllEnvs();
}, 20_000);
