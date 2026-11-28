// Strava activity records below are synthetic; never substitute personal activity exports.
import { env as bindings } from "cloudflare:workers";
import {
  reset,
  runInDurableObject,
  runDurableObjectAlarm,
  evictDurableObject,
} from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Edition, type PortfolioPayload } from "@tasky/home-feed";
import worker from "../src/index";
import { objectCall, type Env } from "../src/env";
import { signedHeaders } from "../src/transport";
import { fixtureEdition, fixtureExport, fixtureWeather } from "./fixtures";
const env = bindings as unknown as Env;
afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});
async function enroll(userId = "user-a") {
  return objectCall(env.PUBLISHERS, userId, "/enroll", {
    userId,
    timezone: "America/New_York",
    displayName: "Fixture",
  });
}
async function send(envelope = fixtureExport(), key = env.INGESTION_SECRET) {
  const body = JSON.stringify(envelope);
  return worker.fetch(
    new Request(`${env.HOME_ORIGIN}/internal/tasky`, {
      method: "POST",
      headers: await signedHeaders(key, "/internal/tasky", body),
      body,
    }),
    env,
  );
}
async function confirm(sourceRevision: number, userId = "user-a") {
  const body = JSON.stringify({
    schemaVersion: 1,
    userId,
    timezone: "America/New_York",
    sourceRevision,
    confirmedAt: Date.now(),
  });
  return worker.fetch(
    new Request(`${env.HOME_ORIGIN}/internal/tasky/confirm`, {
      method: "POST",
      headers: await signedHeaders(
        env.INGESTION_SECRET,
        "/internal/tasky/confirm",
        body,
      ),
      body,
    }),
    env,
  );
}
const stub = (userId = "user-a") =>
  env.PUBLISHERS.get(env.PUBLISHERS.idFromName(userId));
async function tick() {
  await runInDurableObject(stub(), async (_instance, state) => {
    const value = await state.storage.get<Record<string, unknown>>("state");
    await state.storage.put("state", {
      ...value,
      retryAfter: 0,
      lastPublishedAt: 0,
    });
  });
  await runDurableObjectAlarm(stub());
}
describe("durable ingestion and publication", () => {
  it("restores missing or mismatched publisher state from a valid signed export", async () => {
    await objectCall(env.PUBLISHERS, "user-a", "/enroll", {
      userId: "stale-user",
      timezone: "UTC",
      displayName: "Stale",
    });
    await env.EDITIONS.put(
      "edition:user-a",
      JSON.stringify(fixtureEdition()),
    );
    expect((await send()).status).toBe(202);
    await runInDurableObject(stub(), async (_instance, state) => {
      expect(await state.storage.get("state")).toMatchObject({
        userId: "user-a",
        timezone: "America/New_York",
        displayName: "Fixture",
        sourceRevision: 1,
        provisioned: true,
      });
    });
  });
  it("rejects bad authentication and malformed bodies", async () => {
    expect(
      (
        await send(
          fixtureExport(),
          "another-invalid-key-at-least-32-characters",
        )
      ).status,
    ).toBe(401);
    const oversized = new Request(`${env.HOME_ORIGIN}/internal/tasky`, {
      method: "POST",
      body: "x".repeat(96_001),
    });
    expect((await worker.fetch(oversized, env)).status).toBe(413);
    const malformed = { ...fixtureExport(), payload: { unsafe: "data" } };
    const body = JSON.stringify(malformed);
    expect(
      (
        await worker.fetch(
          new Request(`${env.HOME_ORIGIN}/internal/tasky`, {
            method: "POST",
            body,
            headers: await signedHeaders(
              env.INGESTION_SECRET,
              "/internal/tasky",
              body,
            ),
          }),
          env,
        )
      ).status,
    ).toBe(400);
  });
  it("deduplicates, rejects conflicts and ignores out-of-order exports", async () => {
    await enroll();
    const newer = fixtureExport("user-a", 3);
    expect((await send(newer)).status).toBe(202);
    expect(await (await send(newer)).json()).toMatchObject({ duplicate: true });
    const conflict = structuredClone(newer);
    conflict.payload.tasks[0].title = "Conflicting content";
    expect((await send(conflict)).status).toBe(409);
    const reusedId = {
      ...fixtureExport("user-a", 4),
      exportId: newer.exportId,
    };
    expect((await send(reusedId)).status).toBe(409);
    expect(await (await send(fixtureExport("user-a", 2))).json()).toMatchObject(
      { older: true },
    );
    await tick();
    const edition = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(
      edition!.feed.modules.find((m) => m.id === "tasky")!.sourceRevision,
    ).toBe(3);
    expect(edition!.html).toContain(
      `data-revision="${edition!.feed.revision}"`,
    );
    expect(await env.EDITIONS.get("edition:user-b")).toBeNull();
  });
  it("recovers pending publication after eviction and propagates deletion/empty results", async () => {
    await enroll();
    await send();
    await evictDurableObject(stub());
    await tick();
    const first = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(
      first!.feed.modules.find((m) => m.id === "tasky")!.payload,
    ).toMatchObject({ counts: { active: 14 } });
    const empty = fixtureExport("user-a", 2);
    empty.payload.tasks = [];
    empty.payload.captures = [];
    empty.payload.counts = { active: 0, overdue: 0, dueToday: 0, captures: 0 };
    await send(empty);
    await tick();
    const next = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(next!.feed.revision).toBeGreaterThan(first!.feed.revision);
    expect(next!.html).not.toContain("Make space");
    expect(
      next!.feed.modules.find((m) => m.id === "tasky")!.payload,
    ).toMatchObject({ tasks: [], captures: [], counts: { active: 0 } });
  });
  it("pre-renders the latest briefing markdown as safe homepage HTML", async () => {
    await enroll();
    const envelope = fixtureExport();
    envelope.briefing = {
      id: "briefing",
      schemaVersion: 1,
      scope: "user",
      sourceRevision: 1,
      sourceDataAt: Date.now(),
      collectedAt: Date.now(),
      freshForMs: 18 * 60 * 60_000,
      maxAgeMs: 7 * 24 * 60 * 60_000,
      status: "available",
      payload: {
        date: "2026-10-08",
        markdown:
          "## Tasks\n\n- Review the launch plan\n\n<script>alert('no')</script>",
      },
    };

    expect((await send(envelope)).status).toBe(202);
    await tick();
    const edition = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(
      edition!.feed.modules.find((module) => module.id === "briefing")!.payload,
    ).toMatchObject({
      date: "2026-10-08",
      markdown: expect.stringContaining("Review the launch plan"),
    });
    expect(edition!.feed.modules.map((module) => module.id)).toEqual([
      "briefing",
      "tasky",
    ]);
    expect(edition!.html).toContain(
      '<time class="widget-date" datetime="2026-10-08">Thursday, October 8, 2026</time>',
    );
    expect(edition!.html).not.toContain("<h1>Thursday, Oct 8</h1>");
    expect(edition!.html).toContain("<h2>Tasks</h2>");
    expect(edition!.html).toContain("<li>Review the launch plan</li>");
    expect(edition!.html).toContain(
      "&lt;script&gt;alert('no')&lt;/script&gt;",
    );
    expect(edition!.html).not.toContain("<script>alert('no')</script>");
  });
  it("publishes a dated on-this-day journal retrospective", async () => {
    await enroll();
    const envelope = fixtureExport();
    const now = Date.now();
    envelope.widgets = [
      {
        id: "on-this-day",
        schemaVersion: 1,
        scope: "user",
        sourceRevision: 1,
        sourceDataAt: now,
        collectedAt: now,
        freshForMs: 18 * 60 * 60_000,
        maxAgeMs: 7 * 24 * 60 * 60_000,
        status: "available",
        payload: {
          date: "2026-10-08",
          markdown:
            "- **2021:** Moved into a new apartment.\n- **2024:** Ran along the river.",
        },
      },
    ];

    expect((await send(envelope)).status).toBe(202);
    await tick();
    const edition = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(edition!.feed.modules.map((module) => module.id)).toEqual([
      "on-this-day",
      "tasky",
    ]);
    expect(edition!.html).toContain(
      'class="module module-supporting module-on-this-day"',
    );
    expect(edition!.html).toContain(
      '<time class="widget-date" datetime="2026-10-08">Thursday, October 8, 2026</time>',
    );
    expect(edition!.html).toContain("Moved into a new apartment.");
  });
  it("publishes generic Strava widget snapshots at the end of the edition", async () => {
    await enroll();
    const envelope = fixtureExport();
    const now = Date.now();
    envelope.widgets = [
      {
        id: "strava",
        schemaVersion: 1,
        scope: "user",
        sourceRevision: 1,
        sourceDataAt: now,
        collectedAt: now,
        freshForMs: 30 * 60 * 60_000,
        maxAgeMs: 7 * 24 * 60 * 60_000,
        status: "available",
        payload: {
          latestRun: {
            sport: "run",
            activityUrl: "https://www.strava.com/activities/00000000001",
            startedAt: "2020-01-02T12:00:00Z",
            distanceMeters: 5000,
            totalElevationGainMeters: 10,
            movingTimeSeconds: 1500,
            averageSpeedMetersPerSecond: 3.333,
            averageHeartRateBpm: 150,
          },
          latestRide: {
            sport: "ride",
            activityUrl: "https://www.strava.com/activities/00000000002",
            startedAt: "2020-01-01T12:00:00Z",
            distanceMeters: 30000,
            totalElevationGainMeters: 200,
            movingTimeSeconds: 6000,
            averageSpeedMetersPerSecond: 5,
            averagePowerWatts: 100,
            averageHeartRateBpm: 130,
          },
        },
      },
    ];

    expect((await send(envelope)).status).toBe(202);
    await tick();
    const edition = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(edition!.feed.modules.at(-1)?.id).toBe("strava");
    expect(edition!.html).toContain(
      'class="module module-supporting module-strava"',
    );
    expect(edition!.html).toContain("Latest run");
    expect(edition!.html).toContain("View on Strava");
  });
  it("publishes and renders upcoming releases from the generic widget pipeline", async () => {
    await enroll();
    const envelope = fixtureExport();
    const now = Date.now();
    envelope.widgets = [
      {
        id: "releases",
        schemaVersion: 1,
        scope: "user",
        sourceRevision: 1,
        sourceDataAt: now,
        collectedAt: now,
        freshForMs: 8 * 24 * 60 * 60_000,
        maxAgeMs: 21 * 24 * 60 * 60_000,
        status: "available",
        payload: {
          asOf: "2026-10-04",
          releases: [
            {
              kind: "movie",
              title: "The Deceased Empress' Treasure",
              releaseDate: "2026-12-11",
            },
            {
              kind: "tv",
              title: "Blue Eye Samurai",
              detail: "Season 2",
              releaseDate: "2027-01",
            },
          ],
        },
      },
    ];

    expect((await send(envelope)).status).toBe(202);
    await tick();
    const edition = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(edition!.feed.modules.at(-1)?.id).toBe("releases");
    expect(edition!.html).toContain(
      'class="module module-supporting module-releases"',
    );
    expect(edition!.html).toContain("Upcoming releases");
    expect(edition!.html).toContain("Blue Eye Samurai");
  });
  it("publishes and renders recurring expenses from the generic widget pipeline", async () => {
    await enroll();
    const now = Date.now();
    const envelope = fixtureExport("user-a", 1, now);
    envelope.widgets = [
      {
        id: "recurring-expenses",
        schemaVersion: 1,
        scope: "user",
        sourceRevision: 1,
        sourceDataAt: now,
        collectedAt: now,
        freshForMs: 8 * 24 * 60 * 60_000,
        maxAgeMs: 21 * 24 * 60 * 60_000,
        status: "available",
        payload: {
          asOf: "2026-10-04",
          currency: "USD",
          upcomingExpenses: [
            {
              name: "Cloud storage",
              monthlyAmount: 2.99,
              category: "Software",
              nextPaymentDate: "2026-10-05",
            },
          ],
          monthlyTotals: {
            month: "2026-10",
            byCategory: [
              { category: "Housing", totalMonthlyAmount: 3200 },
              { category: "Software", totalMonthlyAmount: 42.98 },
            ],
          },
        },
      },
    ];

    expect((await send(envelope)).status).toBe(202);
    await tick();
    const edition = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(edition!.feed.modules.at(-1)).toMatchObject({
      id: "recurring-expenses",
      payload: {
        upcomingExpenses: [{ name: "Cloud storage" }],
      },
    });
    expect(edition!.html).toContain(
      'class="module module-supporting module-recurring-expenses"',
    );
    expect(edition!.html).toContain("$42.98");
    expect(edition!.html).not.toContain("Housing");
  });
  it("publishes the saved portfolio alongside Tasky in the same user-scoped edition", async () => {
    await enroll();
    const envelope = fixtureExport();
    envelope.portfolio = {
      id: "portfolio",
      schemaVersion: 1,
      scope: "user",
      status: "available",
      sourceDataAt: Date.now(),
      collectedAt: Date.now(),
      freshForMs: 900_000,
      maxAgeMs: 3600_000,
      payload: {
        currency: "USD",
        totalValue: 1250,
        gainLoss: 250,
        gainLossPercent: 25,
        holdingsCount: 6,
        lastSyncedAt: Date.now(),
        latestPriceDate: "2026-09-29",
        holdings: Array.from({ length: 6 }, (_, index) => ({
          ticker: `ABC${index}`,
          name: `Example ${index}`,
          value: 1250 - index,
          allocation: index === 0 ? 1 : 0,
          shares: 10,
          costBasis: 1000,
          dayReturn: index,
          dayReturnPercent: index / 10,
          gainLossPercent: 25,
        })),
      },
    };
    const portfolioPayload = envelope.portfolio.payload as PortfolioPayload;
    portfolioPayload.portfolios = [
      {
        id: "schwab",
        name: "Schwab",
        currency: portfolioPayload.currency,
        totalValue: portfolioPayload.totalValue,
        gainLoss: portfolioPayload.gainLoss,
        gainLossPercent: portfolioPayload.gainLossPercent,
        holdingsCount: portfolioPayload.holdingsCount,
        lastSyncedAt: portfolioPayload.lastSyncedAt,
        latestPriceDate: portfolioPayload.latestPriceDate,
        history: {
          startDate: "2026-09-28",
          values: [1200, 1250],
        },
        holdings: portfolioPayload.holdings,
      },
      {
        id: "vanguard",
        name: "Vanguard",
        currency: "USD",
        totalValue: 500,
        gainLoss: 50,
        gainLossPercent: 11.11,
        holdingsCount: 1,
        lastSyncedAt: Date.now(),
        latestPriceDate: "2026-09-29",
        history: { startDate: "2026-09-28", values: [490, 500] },
        holdings: [
          {
            ticker: "VTI",
            name: "Vanguard Total Stock Market",
            value: 500,
            allocation: 1,
            shares: 2,
            costBasis: 450,
            dayReturn: 3,
            dayReturnPercent: 0.6,
            gainLossPercent: 11.11,
          },
        ],
      },
    ];
    portfolioPayload.portfolios.unshift({
      id: "all",
      name: "All",
      currency: "USD",
      totalValue: 1750,
      gainLoss: 300,
      gainLossPercent: 20.69,
      holdingsCount: 7,
      lastSyncedAt: Date.now(),
      latestPriceDate: "2026-09-29",
      history: { startDate: "2026-09-28", values: [1690, 1750] },
      holdings: [
        ...portfolioPayload.holdings,
        ...portfolioPayload.portfolios[1]!.holdings,
      ],
    });
    expect((await send(envelope)).status).toBe(202);
    await tick();
    const edition = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(
      edition!.feed.modules.find((m) => m.id === "portfolio")!.payload,
    ).toMatchObject({ totalValue: 1250 });
    expect(edition!.html).toContain(
      'class="module module-supporting module-portfolio"',
    );
    expect(edition!.html).toContain("$1,250");
    // A link to the same portfolio's detail view, on the chart's range.
    expect(edition!.html).toMatch(
      /class="portfolio-detail-link" data-portfolio-detail href="https:\/\/[^"]+\/portfolio\?portfolio=[^"&]+&amp;view=time&amp;range=1m"/,
    );
    expect(edition!.html).toContain(
      'data-portfolio-total-redacted aria-label="Portfolio total hidden">••••••</span>',
    );
    expect(edition!.html).toContain(
      "data-portfolio-total-value hidden>$1,750</span>",
    );
    expect(edition!.html).toContain(
      'data-portfolio-total-toggle\n        aria-label="Show portfolio totals"\n        aria-pressed="false"',
    );
    expect(edition!.html).toContain("+$60 (+3.55%)");
    expect(edition!.html).not.toContain("Unrealized return");
    expect(edition!.html).toContain('action="/api/sync-prices"');
    expect(edition!.html).toContain("Sync prices");
    expect(edition!.html).toContain("Day $");
    expect(edition!.html).toContain("Day %");
    expect(edition!.html).toContain("Total %");
    expect(edition!.html).toContain("Value · 2 days");
    expect(edition!.html).toContain('class="portfolio-history-line"');
    expect(edition!.html).toContain('data-history-values="1690,1750"');
    expect(edition!.html).toContain(
      'data-portfolio-history-range="1w" aria-selected="false">1W</button>',
    );
    expect(edition!.html).toContain(
      'data-portfolio-history-range="1m" aria-selected="false">1M</button>',
    );
    expect(edition!.html).toContain(
      'data-portfolio-history-range="3m" aria-selected="true">3M</button>',
    );
    expect(edition!.html).toContain("data-history-cursor");
    expect(edition!.html).toContain("data-history-tooltip");
    expect(edition!.html).toContain('data-history-chart');
    expect(edition!.html).toContain(
      "portfolio value from Sep 28, $1,690, to Sep 29, $1,750. Use the arrow keys to inspect daily values.",
    );
    expect(edition!.html).toContain("Show all 6");
    expect(edition!.html).toContain('data-portfolio-tab="all"');
    expect(edition!.html).toContain(">All</button>");
    expect(edition!.html).toContain('data-portfolio-tab="schwab"');
    expect(edition!.html).toContain('data-portfolio-tab="vanguard"');
    expect(edition!.html).toContain(">Vanguard</button>");
    expect(edition!.html).toContain("Prices last synced");
    expect(edition!.html).toContain("Snapshot date");
    expect(edition!.html).toContain(
      "Market date used for daily price changes.",
    );
    expect(edition!.html).not.toContain(
      '<p class="portfolio-market-time meta">',
    );
    expect(edition!.html).not.toContain("Select a column to sort");
    expect(edition!.html).toContain(
      'aria-sort="descending"><button type="button" data-portfolio-sort="day-dollar" data-direction="desc"',
    );
    expect(edition!.html.indexOf(">ABC5<")).toBeLessThan(
      edition!.html.indexOf(">ABC0<"),
    );
    expect(edition!.html).not.toContain('name="userId"');
    expect(await env.EDITIONS.get("edition:user-b")).toBeNull();
  });
  it("publishes weather through the widget pipeline with per-day locations", async () => {
    await enroll();
    const weather = fixtureWeather(Date.now() - 3 * 3600_000);
    const envelope = fixtureExport("user-a", 2);
    envelope.widgets = [weather];
    await send(envelope);
    await tick();
    const edition = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(
      edition!.feed.modules.find((m) => m.id === "tasky")!.sourceRevision,
    ).toBe(2);
    expect(
      edition!.feed.modules.find((m) => m.id === "weather")!.sourceDataAt,
    ).toBe(weather.sourceDataAt);
    expect(edition!.html).toContain(
      '<span class="forecast-location">Boston, MA</span>',
    );
    expect(edition!.html).toContain(
      '<span class="forecast-location">Philadelphia, PA</span>',
    );
    expect(edition!.html).not.toContain('action="/api/refresh"');
  });
  it("refreshes an unchanged export's timestamps from a confirmation", async () => {
    await enroll();
    const exportedAt = Date.now() - 20 * 60_000;
    const envelope = fixtureExport("user-a", 2, exportedAt);
    envelope.widgets = [fixtureWeather(exportedAt)];
    envelope.portfolio = {
      id: "portfolio",
      schemaVersion: 1,
      scope: "user",
      status: "available",
      sourceDataAt: exportedAt,
      collectedAt: exportedAt,
      freshForMs: 900_000,
      maxAgeMs: 3600_000,
      payload: {
        currency: "USD",
        totalValue: 100,
        gainLoss: 0,
        gainLossPercent: 0,
        holdingsCount: 0,
        holdings: [],
      },
    };
    await send(envelope);
    await tick();
    const before = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(before!.feed.modules.find((m) => m.id === "tasky")!.status).toBe(
      "stale",
    );

    const confirmedAt = Date.now();
    expect((await confirm(1)).status).toBe(409);
    expect((await confirm(2, "user-b")).status).toBe(409);
    expect((await confirm(2)).status).toBe(202);
    await tick();
    const after = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    const byId = (id: string) => after!.feed.modules.find((m) => m.id === id)!;
    expect(after!.feed.revision).toBeGreaterThan(before!.feed.revision);
    expect(byId("tasky")).toMatchObject({
      status: "available",
      sourceRevision: 2,
    });
    expect(byId("tasky").sourceDataAt).toBeGreaterThanOrEqual(confirmedAt);
    expect(byId("portfolio").status).toBe("available");
    expect(byId("portfolio").sourceDataAt).toBeGreaterThanOrEqual(confirmedAt);
    expect(byId("weather").collectedAt).toBeGreaterThanOrEqual(confirmedAt);
    expect(byId("weather").sourceDataAt).toBe(exportedAt);
  });
  it("serializes concurrent exports so a delayed older event cannot overwrite a newer one", async () => {
    await enroll();
    await Promise.all([
      send(fixtureExport("user-a", 5)),
      send(fixtureExport("user-a", 3)),
      send(fixtureExport("user-a", 4)),
    ]);
    await tick();
    const edition = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(
      edition!.feed.modules.find((m) => m.id === "tasky")!.sourceRevision,
    ).toBe(5);
  });
  it("persists pending publication on a KV failure and retries without losing the accepted export", async () => {
    await enroll();
    await send();
    await runInDurableObject(stub(), async (instance, state) => {
      const publisher = instance as unknown as {
        env: Env;
        alarm: () => Promise<void>;
      };
      const original = publisher.env.EDITIONS;
      publisher.env.EDITIONS = {
        put: async () => {
          throw new Error("KV unavailable");
        },
      } as unknown as KVNamespace;
      try {
        await publisher.alarm();
      } finally {
        publisher.env.EDITIONS = original;
      }
      const value = await state.storage.get<Record<string, unknown>>("state");
      expect(value!.dirty).toBe(true);
      expect(value!.lastError).toBe("publication_failed");
      expect(value!.sourceRevision).toBe(1);
    });
    expect(await env.EDITIONS.get("edition:user-a")).toBeNull();
    expect(
      await objectCall(env.PUBLISHERS, "user-a", "/status", {}),
    ).toMatchObject({
      state: "retrying",
      revision: 0,
      sourceRevision: 1,
      lastError: "publication_failed",
    });
    await evictDurableObject(stub());
    await tick();
    const edition = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(
      edition!.feed.modules.find((m) => m.id === "tasky")!.sourceRevision,
    ).toBe(1);
    expect(
      await objectCall(env.PUBLISHERS, "user-a", "/status", {}),
    ).toMatchObject({ state: "ready", revision: edition!.feed.revision });
  });
  it("does not rewrite the frozen KV edition until a new revision is published", async () => {
    await enroll();
    await send();
    await tick();
    const first = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    const weather = fixtureWeather(Date.now());
    const envelope = fixtureExport("user-a", 2);
    envelope.widgets = [weather];
    await send(envelope);
    const pending = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(pending!.feed.revision).toBe(first!.feed.revision);
    expect(
      pending!.feed.modules.find((m) => m.id === "weather")?.sourceDataAt,
    ).not.toBe(weather.sourceDataAt);
    await tick();
    const published = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(published!.feed.revision).toBeGreaterThan(first!.feed.revision);
    expect(
      published!.feed.modules.find((m) => m.id === "weather")!.sourceDataAt,
    ).toBe(weather.sourceDataAt);
    expect(published!.feed.publishedAt).toBeGreaterThan(
      first!.feed.publishedAt,
    );
    await objectCall(env.PUBLISHERS, "user-a", "/publish", {});
    const reprint = await env.EDITIONS.get<Edition>("edition:user-a", "json");
    expect(reprint!.feed.revision).toBeGreaterThan(published!.feed.revision);
    expect(
      reprint!.feed.modules.find((m) => m.id === "weather")!.sourceDataAt,
    ).toBe(weather.sourceDataAt);
  });
  it("reports a delayed first export without claiming an empty preparation edition is ready", async () => {
    await enroll();
    await runInDurableObject(stub(), async (_instance, state) => {
      const value = await state.storage.get<Record<string, unknown>>("state");
      await state.storage.put("state", {
        ...value,
        provisioned: true,
        enrolledAt: Date.now() - 360_000,
      });
    });
    await tick();
    expect(
      await objectCall(env.PUBLISHERS, "user-a", "/status", {}),
    ).toMatchObject({
      state: "retrying",
      lastError: "initial_export_delayed",
      sourceRevision: 0,
    });
  });
});
