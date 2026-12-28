import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";
import schema from "./schema";
import { internal } from "./_generated/api";
import { modules } from "./test.setup";
import {
  buildPortfolioSnapshotHistory,
  createAccountSnapshotPayload,
} from "./lib/accountSnapshots";
import {
  batchMonths,
  decodeDays,
  encodeDays,
  fromCachedDay,
  groupSnapshotsByMonth,
  mergeCachedDays,
  toCachedDay,
} from "./lib/snapshotCache";

function snapshot(
  accountRecordId: string,
  date: string,
  value: number,
  capturedAt = 1,
) {
  return createAccountSnapshotPayload({
    accountRecordId,
    accountName: `Account ${accountRecordId}`,
    date,
    capturedAt,
    source: "statement",
    positions: [
      {
        positionRecordId: `${accountRecordId}-p1`,
        ticker: "AAA",
        name: "Alpha",
        quantity: 10,
        costBasis: 500,
        value,
        marketDate: date,
        previousValue: value - 1,
      },
    ],
  });
}

describe("snapshot cache shaping", () => {
  it("groups by account and month, keeping the latest capture of a day", () => {
    const months = groupSnapshotsByMonth([
      snapshot("a1", "2026-03-31", 100),
      snapshot("a1", "2026-04-01", 110, 1),
      snapshot("a1", "2026-04-01", 120, 2),
      snapshot("a2", "2026-04-01", 50),
    ]);
    expect(
      months.map((month) => [
        month.accountRecordId,
        month.month,
        month.days.map((day) => day.totalValue),
      ]),
    ).toEqual([
      ["a1", "2026-03", [100]],
      ["a1", "2026-04", [120]],
      ["a2", "2026-04", [50]],
    ]);
  });

  it("round-trips everything the history view reads", () => {
    const original = [
      snapshot("a1", "2026-04-01", 100),
      snapshot("a1", "2026-04-02", 110),
      snapshot("a2", "2026-04-01", 50),
      snapshot("a2", "2026-04-02", 55),
    ];
    const restored = groupSnapshotsByMonth(original).flatMap((month) =>
      month.days.map((day) => fromCachedDay(month.accountRecordId, day)),
    );
    expect(buildPortfolioSnapshotHistory(restored, ["a1", "a2"])).toEqual(
      buildPortfolioSnapshotHistory(original, ["a1", "a2"]),
    );
    expect(restored[0]!.source).toBe("statement");
  });

  it("replaces re-read days and keeps the rest in date order", () => {
    const merged = mergeCachedDays(
      [
        toCachedDay(snapshot("a1", "2026-04-01", 100)),
        toCachedDay(snapshot("a1", "2026-04-03", 300)),
      ],
      [
        toCachedDay(snapshot("a1", "2026-04-03", 330)),
        toCachedDay(snapshot("a1", "2026-04-02", 200)),
      ],
    );
    expect(merged.map((day) => [day.date, day.totalValue])).toEqual([
      ["2026-04-01", 100],
      ["2026-04-02", 200],
      ["2026-04-03", 330],
    ]);
  });

  it("batches months without splitting one", () => {
    const months = groupSnapshotsByMonth([
      snapshot("a1", "2026-01-05", 1),
      snapshot("a1", "2026-01-06", 1),
      snapshot("a1", "2026-02-05", 1),
      snapshot("a1", "2026-03-05", 1),
    ]);
    expect(
      batchMonths(months, 2).map((batch) => batch.map((month) => month.month)),
    ).toEqual([["2026-01"], ["2026-02", "2026-03"]]);
  });
});

describe("snapshot cache encoding", () => {
  it("restores days exactly, with market values on the newest two", () => {
    const day = (date: string, quantity: number, value: number) =>
      toCachedDay({
        ...createAccountSnapshotPayload({
          accountRecordId: "a1",
          accountName: date < "2026-04-03" ? "Old name" : "New name",
          date,
          capturedAt: 5,
          positions: [
            {
              positionRecordId: "p1",
              ticker: "AAA",
              name: "Alpha",
              quantity,
              costBasis: 500.25,
              value,
              marketDate: date,
              previousMarketDate: "2026-03-31",
              previousValue: value - 1.5,
            },
            // The same holding twice on one day.
            {
              positionRecordId: "p2",
              ticker: "AAA",
              name: "Alpha",
              quantity: 3,
              costBasis: 1,
              value: 30,
            },
            {
              positionRecordId: "p3",
              ticker: "",
              name: "Cash",
              quantity: 0,
              costBasis: 20,
              value: 20,
            },
          ],
        }),
        ...(date === "2026-04-01" ? { source: "statement" as const } : {}),
      });
    const days = [
      day("2026-04-01", 10, 100),
      day("2026-04-02", 10, 101.5),
      day("2026-04-03", 12.3456789, 120),
      day("2026-04-04", 12.3456789, 121),
    ];
    const withoutMarket = days.map((entry, index) =>
      index >= 2
        ? entry
        : {
            ...entry,
            positions: entry.positions.map(
              ({ ticker, name, quantity, value, costBasis }) => ({
                ticker,
                name,
                quantity,
                value,
                costBasis,
              }),
            ),
          },
    );
    const encoded = encodeDays(days);
    expect(decodeDays(encoded)).toEqual(withoutMarket);
    // Re-encoding what was read back is stable, so unchanged months are
    // recognised and not rewritten.
    expect(encodeDays(decodeDays(encoded))).toBe(encoded);
  });

  it("drops only floating-point noise from amounts", () => {
    const noisy = toCachedDay(snapshot("a1", "2026-04-01", 0.1 + 0.2));
    expect(decodeDays(encodeDays([noisy]))[0]!.positions[0]!.value).toBe(0.3);
  });
});

describe("snapshot cache storage", () => {
  const userId = "user-1";
  const read = async (
    t: ReturnType<typeof convexTest>,
    fromMonth: string,
    user = userId,
  ) =>
    (
      await t.query(internal.portfolioSnapshotCache.readMonths, {
        userId: user,
        accountRecordIds: ["a1"],
        fromMonth,
      })
    ).flatMap(({ data }) =>
      decodeDays(data).map((day) => [day.date, day.totalValue]),
    );

  it("stores months, merges later writes and reads from a month onward", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.portfolioSnapshotCache.upsertMonths, {
      userId,
      months: groupSnapshotsByMonth([
        snapshot("a1", "2026-03-31", 100),
        snapshot("a1", "2026-04-01", 110),
        snapshot("a2", "2026-04-01", 50),
      ]),
    });
    await t.mutation(internal.portfolioSnapshotCache.upsertMonths, {
      userId,
      months: groupSnapshotsByMonth([
        snapshot("a1", "2026-04-01", 115, 2),
        snapshot("a1", "2026-04-02", 120),
      ]),
    });
    expect(await read(t, "2026-04")).toEqual([
      ["2026-04-01", 115],
      ["2026-04-02", 120],
    ]);
    expect(await read(t, "0000-00")).toEqual([
      ["2026-03-31", 100],
      ["2026-04-01", 115],
      ["2026-04-02", 120],
    ]);
    // Another user's cache is separate.
    expect(await read(t, "0000-00", "user-2")).toEqual([]);

    expect(
      await t.mutation(internal.portfolioSnapshotCache.clearBatch, { userId }),
    ).toBe(false);
    expect(await read(t, "0000-00")).toEqual([]);
  });

  const setState = (
    t: ReturnType<typeof convexTest>,
    state: { cachedThrough: string; checkedAt: number; format?: number },
  ) =>
    t.run(async (ctx) => {
      await ctx.db.insert("portfolioSnapshotCacheStates", {
        userId,
        baseId: "base-1",
        format: 2,
        ...state,
      });
    });

  it("lets one reader refresh a stale cache while others use it", async () => {
    const t = convexTest(schema, modules);
    await setState(t, { cachedThrough: "2026-04-02", checkedAt: 10 });
    const claim = () =>
      t.mutation(internal.portfolioSnapshotCache.claim, {
        userId,
        baseId: "base-1",
        staleBefore: 1_000,
      });
    expect(await claim()).toEqual({
      status: "refresh",
      cachedThrough: "2026-04-02",
    });
    expect(await claim()).toEqual({ status: "ready" });
    await t.mutation(internal.portfolioSnapshotCache.markStale, { userId });
    expect((await claim()).status).toBe("refresh");
  });

  it("takes synced snapshots, and refetches when days were missed", async () => {
    const t = convexTest(schema, modules);
    await setState(t, { cachedThrough: "2026-04-02", checkedAt: 10 });
    const sync = (date: string, contiguousFrom: string) =>
      t.mutation(internal.portfolioSnapshotCache.recordSynced, {
        userId,
        baseId: "base-1",
        date,
        contiguousFrom,
        months: groupSnapshotsByMonth([snapshot("a1", date, 130)]),
      });
    const state = () =>
      t.run(async (ctx) => {
        const row = await ctx.db.query("portfolioSnapshotCacheStates").first();
        return [row!.cachedThrough, row!.checkedAt];
      });
    await sync("2026-04-03", "2026-03-31");
    expect(await state()).toEqual(["2026-04-03", 10]);
    expect(await read(t, "2026-04")).toEqual([["2026-04-03", 130]]);

    await sync("2026-04-20", "2026-04-17");
    expect(await state()).toEqual(["2026-04-03", 0]);
  });
});
