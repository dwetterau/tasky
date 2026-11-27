import { describe, expect, it } from "vitest";
import {
  createAccountSnapshotPayload,
  parseAccountSnapshotPayload,
} from "./lib/accountSnapshots";
import {
  fillSnapshotGap,
  findSnapshotGaps,
  planPriceHistoryBackfill,
} from "./lib/snapshotBackfill";

function snapshot(accountRecordId: string, date: string, value = 1000) {
  return createAccountSnapshotPayload({
    accountRecordId,
    accountName: `Account ${accountRecordId}`,
    date,
    capturedAt: 1,
    positions: [
      {
        positionRecordId: `${accountRecordId}-p1`,
        ticker: "AAA",
        name: "Alpha",
        quantity: 10,
        costBasis: 500,
        value,
      },
      {
        positionRecordId: `${accountRecordId}-cash`,
        ticker: "",
        name: "Cash",
        quantity: 0,
        costBasis: 50,
        value: 50,
      },
    ],
  });
}

describe("planPriceHistoryBackfill", () => {
  const positions = [
    {
      positionRecordId: "p1",
      accountRecordId: "a1",
      ticker: "AAA",
      name: "Alpha",
      quantity: 20,
      costBasis: 1000,
    },
    {
      positionRecordId: "p2",
      accountRecordId: "a1",
      ticker: "BBB",
      name: "Beta",
      quantity: 0,
      costBasis: 0,
    },
    {
      positionRecordId: "p3",
      accountRecordId: "a2",
      ticker: "CCC",
      name: "Gamma",
      quantity: 5,
      costBasis: 250,
    },
  ];

  it("groups rows into one snapshot per account and day", () => {
    const payloads = planPriceHistoryBackfill({
      rows: [
        { positionRecordId: "p1", date: "2026-01-05", closePrice: 10, quantity: 10 },
        { positionRecordId: "p2", date: "2026-01-05", closePrice: 4, quantity: 25 },
        { positionRecordId: "p3", date: "2026-01-05", closePrice: 7, quantity: 5 },
        { positionRecordId: "p1", date: "2026-01-06", closePrice: 11, quantity: 10 },
      ],
      positions,
      accountNames: new Map([["a1", "First"]]),
      firstSnapshotDateByAccount: new Map(),
      capturedAt: 42,
    });
    expect(
      payloads.map((payload) => [
        payload.date,
        payload.accountName,
        payload.totalValue,
        payload.source,
      ]),
    ).toEqual([
      ["2026-01-05", "First", 200, "price_history"],
      ["2026-01-05", "a2", 35, "price_history"],
      ["2026-01-06", "First", 110, "price_history"],
    ]);
    // Half of today's shares carries half of today's basis; a position since
    // closed has none to scale.
    expect(
      payloads[0]!.positions.map((position) => position.costBasis),
    ).toEqual([500, 0]);
  });

  it("never plans a day an account already has snapshots for", () => {
    const payloads = planPriceHistoryBackfill({
      rows: [
        { positionRecordId: "p1", date: "2026-01-05", closePrice: 10, quantity: 10 },
        { positionRecordId: "p1", date: "2026-01-06", closePrice: 10, quantity: 10 },
        { positionRecordId: "p1", date: "2026-01-07", closePrice: 10, quantity: 10 },
      ],
      positions,
      accountNames: new Map(),
      firstSnapshotDateByAccount: new Map([["a1", "2026-01-06"]]),
      capturedAt: 42,
    });
    expect(payloads.map((payload) => payload.date)).toEqual(["2026-01-05"]);
  });

  it("skips unknown positions, empty rows and days outside the range", () => {
    const payloads = planPriceHistoryBackfill({
      rows: [
        { positionRecordId: "gone", date: "2026-01-05", closePrice: 10, quantity: 1 },
        { positionRecordId: "p1", date: "2026-01-05", closePrice: 0, quantity: 1 },
        { positionRecordId: "p1", date: "2026-01-06", closePrice: 10, quantity: 0 },
        { positionRecordId: "p1", date: "2026-01-02", closePrice: 10, quantity: 1 },
        { positionRecordId: "p1", date: "2026-01-09", closePrice: 10, quantity: 1 },
      ],
      positions,
      accountNames: new Map(),
      firstSnapshotDateByAccount: new Map(),
      capturedAt: 42,
      startDate: "2026-01-05",
      endDate: "2026-01-08",
    });
    expect(payloads).toEqual([]);
  });
});

describe("snapshot gaps", () => {
  it("finds short holes but not long ones or a stopped account", () => {
    const gaps = findSnapshotGaps(
      [
        snapshot("a1", "2026-03-02"),
        snapshot("a1", "2026-03-04"),
        snapshot("a1", "2026-03-20"),
        snapshot("a2", "2026-03-02"),
        snapshot("a2", "2026-03-03"),
      ],
      5,
    );
    expect(gaps.map((gap) => [gap.accountRecordId, gap.date])).toEqual([
      ["a1", "2026-03-03"],
    ]);
    expect(gaps[0]!.previous.date).toBe("2026-03-02");
  });

  it("carries share counts forward and reprices what it can", () => {
    const [gap] = findSnapshotGaps([
      snapshot("a1", "2026-03-02", 1000),
      snapshot("a1", "2026-03-04", 1200),
    ]);
    const filled = fillSnapshotGap(
      gap!,
      new Map([["AAA", { date: "2026-03-03", close: 110 }]]),
      7,
    );
    expect(filled.date).toBe("2026-03-03");
    expect(filled.source).toBe("carried_forward");
    expect(
      filled.positions.map((position) => [
        position.ticker,
        position.quantity,
        position.value,
        position.previousValue,
      ]),
    ).toEqual([
      ["", 0, 50, 50],
      ["AAA", 10, 1100, 1000],
    ]);
    expect(filled.totalCostBasis).toBe(550);
    expect(
      parseAccountSnapshotPayload(JSON.parse(JSON.stringify(filled)))?.source,
    ).toBe("carried_forward");
  });
});
