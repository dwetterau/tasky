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

describe("snapshot cache storage", () => {
  const userId = "user-1";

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

    const fromApril = await t.query(
      internal.portfolioSnapshotCache.readAccountDays,
      { userId, accountRecordId: "a1", fromMonth: "2026-04" },
    );
    expect(fromApril.map((day) => [day.date, day.totalValue])).toEqual([
      ["2026-04-01", 115],
      ["2026-04-02", 120],
    ]);
    const everything = await t.query(
      internal.portfolioSnapshotCache.readAccountDays,
      { userId, accountRecordId: "a1", fromMonth: "0000-00" },
    );
    expect(everything.map((day) => day.date)).toEqual([
      "2026-03-31",
      "2026-04-01",
      "2026-04-02",
    ]);
    // Another user's cache is separate.
    expect(
      await t.query(internal.portfolioSnapshotCache.readAccountDays, {
        userId: "user-2",
        accountRecordId: "a1",
        fromMonth: "0000-00",
      }),
    ).toEqual([]);
  });

  it("tracks freshness and clears completely", async () => {
    const t = convexTest(schema, modules);
    const state = { baseId: "base-1", cachedThrough: "2026-04-02", checkedAt: 99 };
    await t.mutation(internal.portfolioSnapshotCache.setState, { userId, state });
    expect(
      await t.query(internal.portfolioSnapshotCache.getState, { userId }),
    ).toEqual(state);

    await t.mutation(internal.portfolioSnapshotCache.markStale, { userId });
    expect(
      await t.query(internal.portfolioSnapshotCache.getState, { userId }),
    ).toEqual({ ...state, checkedAt: 0 });

    await t.mutation(internal.portfolioSnapshotCache.upsertMonths, {
      userId,
      months: groupSnapshotsByMonth([snapshot("a1", "2026-04-01", 110)]),
    });
    expect(
      await t.mutation(internal.portfolioSnapshotCache.clearBatch, { userId }),
    ).toBe(false);
    expect(
      await t.query(internal.portfolioSnapshotCache.getState, { userId }),
    ).toBeNull();
    expect(
      await t.query(internal.portfolioSnapshotCache.readAccountDays, {
        userId,
        accountRecordId: "a1",
        fromMonth: "0000-00",
      }),
    ).toEqual([]);
  });
});
