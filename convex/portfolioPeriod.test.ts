// Every ticker and figure below is synthetic.
import { describe, expect, it } from "vitest";
import {
  buildPortfolioSnapshotHistory,
  createAccountSnapshotPayload,
} from "./lib/accountSnapshots";
import {
  dayGain,
  findBaseline,
  measurePerformance,
  shiftDate,
} from "./lib/portfolioPeriod";
import { aggregateHoldingsByTicker, calculateHolding } from "./portfolio";

type Row = [ticker: string, quantity: number, cost: number, value: number];

function snapshot(account: string, date: string, rows: Row[]) {
  return createAccountSnapshotPayload({
    accountRecordId: account,
    accountName: account,
    date,
    capturedAt: 1,
    positions: rows.map(([ticker, quantity, costBasis, value]) => ({
      positionRecordId: `${account}-${ticker}`,
      ticker,
      name: ticker,
      quantity,
      costBasis,
      value,
    })),
  });
}

function record(id: string, fields: Record<string, unknown>) {
  return calculateHolding({ id, fields });
}

describe("performance over a range", () => {
  it("gives a late-recorded holding the same loss alone and in All", () => {
    const snapshots = [
      snapshot("old", "2026-09-28", [["AAA", 10, 900, 1000]]),
      snapshot("old", "2026-10-08", [["AAA", 10, 900, 1000]]),
      // Bought long ago at $1, first recorded near its peak, partly sold.
      snapshot("late", "2026-10-08", [["ZZZ", 100, 100, 16_000]]),
      snapshot("old", "2026-12-28", [["AAA", 10, 900, 1100]]),
      snapshot("late", "2026-12-28", [["ZZZ", 60, 60, 9000]]),
    ];
    const measure = (accounts: string[]) => {
      const points = buildPortfolioSnapshotHistory(snapshots, accounts);
      const today = "2026-12-28";
      const baseline = findBaseline(points, "3m", today, today)!;
      const holdings = [
        record("z", {
          Ticker: "ZZZ",
          Quantity: 60,
          Value: 9000,
          "Cost Basis": 60,
        }),
        ...(accounts.includes("old")
          ? [
              record("a", {
                Ticker: "AAA",
                Quantity: 10,
                Value: 1100,
                "Cost Basis": 900,
              }),
            ]
          : []),
      ];
      return measurePerformance({
        holdings,
        horizon: "3m",
        points,
        baselineDate: baseline.date,
      });
    };

    const alone = measure(["late"]);
    const all = measure(["old", "late"]);
    for (const entry of [alone.holdings[0]!, all.holdings[0]!]) {
      expect(entry.holding.ticker).toBe("ZZZ");
      expect(entry.returnPercent).toBeCloseTo(-6.25);
      expect(entry.valueChange).toBeCloseTo(-7000);
      expect(entry.perShareChange).toBeCloseTo(-10);
    }
    expect(alone.holdings[0]!.returnSince).toBeNull();
    expect(all.holdings[0]!.returnSince).toBe("2026-10-08");
    expect(all.total.valueChange).toBeCloseTo(-6900);
    expect(all.total.recordedValue).toBeCloseTo(16_000);
  });

  it("does not let an account recorded monthly hide the other days", () => {
    const points = buildPortfolioSnapshotHistory(
      [
        snapshot("daily", "2026-11-30", [["AAA", 1, 50, 100]]),
        snapshot("daily", "2026-12-01", [["AAA", 1, 50, 110]]),
        snapshot("daily", "2026-12-31", [["AAA", 1, 50, 120]]),
        snapshot("monthly", "2026-11-30", [["AAA", 2, 50, 200]]),
        snapshot("monthly", "2026-12-31", [["AAA", 2, 50, 240]]),
        // Not yet complete: the monthly account may still be recorded.
        snapshot("daily", "2027-01-04", [["AAA", 1, 50, 130]]),
      ],
      ["daily", "monthly"],
    );
    expect(points.map((point) => [point.date, point.totalValue])).toEqual([
      ["2026-11-30", 300],
      ["2026-12-01", 330],
      ["2026-12-31", 360],
    ]);
  });

  it("does not read a stock split as a loss", () => {
    const { holdings, total } = measurePerformance({
      holdings: [
        record("a", { Ticker: "AAA", Quantity: 40, Value: 1100, "Cost Basis": 500 }),
      ],
      horizon: "1m",
      points: [
        { date: "2026-12-01", holdings: [{ ticker: "AAA", quantity: 10, value: 1000 }] },
        // Four for one on a day the price also rose 5%.
        { date: "2026-12-02", holdings: [{ ticker: "AAA", quantity: 40, value: 1050 }] },
      ],
      baselineDate: "2026-12-01",
    });
    expect(holdings[0]!.returnPercent).toBeCloseTo(10);
    expect(holdings[0]!.effects!.quantityEffect).toBeCloseTo(0);
    expect(total.returnPercent).toBeCloseTo(10);
  });

  it("starts ranges on real days, and the year to date in this year", () => {
    expect(shiftDate("2026-12-31", "3m")).toBe("2026-09-30");
    expect(shiftDate("2026-03-31", "1m")).toBe("2026-02-28");
    expect(shiftDate("2026-12-28", "3m")).toBe("2026-09-28");
    const points = [{ date: "2026-12-18" }, { date: "2026-12-31" }];
    expect(findBaseline(points, "ytd", "2026-12-31", "2027-01-02")).toEqual({
      date: "2026-12-31",
    });
  });
});

describe("gains that are not known", () => {
  it("measures a day by price, not by shares traded since the snapshot", () => {
    const previous = { quantity: 100, value: 1000 };
    const holding = { ticker: "AAA", shares: 60, currentValue: 660 };
    expect(dayGain(holding, previous)!.amount).toBeCloseTo(60);
    expect(dayGain(holding, previous)!.percent).toBeCloseTo(10);
    expect(dayGain(holding, undefined)).toBeNull();
    expect(
      dayGain({ ticker: "", shares: 0, currentValue: 5000 }, previous),
    ).toEqual({ amount: 0, percent: 0 });
  });

  it("leaves a missing cost basis out of the total gain", () => {
    const holdings = aggregateHoldingsByTicker([
      record("a", { Ticker: "AAA", Quantity: 1, Value: 150, "Cost Basis": 100 }),
      record("b", { Ticker: "AAA", Quantity: 10, Value: 1500 }),
      record("c", { Ticker: "BBB", Quantity: 1, Value: 900 }),
      record("d", { Ticker: "CCC", Quantity: 1, Value: 50, "Cost Basis": 0 }),
    ]);
    const { holdings: measured, total } = measurePerformance({
      holdings,
      horizon: "total",
      points: [],
      baselineDate: null,
    });
    const entry = (ticker: string) =>
      measured.find(({ holding }) => holding.ticker === ticker)!;
    expect(entry("AAA").returnPercent).toBeCloseTo(50);
    expect(entry("AAA").valueChange).toBeCloseTo(50);
    expect(entry("BBB").returnPercent).toBeNull();
    // A cost entered as zero is a real cost.
    expect(entry("CCC").valueChange).toBeCloseTo(50);
    expect(total.valueChange).toBeCloseTo(100);
  });
});
