// Every account, ticker and amount below is synthetic.
import { expect, it } from "vitest";
import {
  buildPortfolioSnapshotHistory,
  createAccountSnapshotPayload,
  findLateAccounts,
} from "./lib/accountSnapshots";
import {
  assumedUntil,
  recordedPoints,
  withAssumedHoldings,
} from "./lib/assumedHoldings";
import { closeOn, toDailyCloses, type DailyCloses } from "./lib/dailyCloses";
import { findBaseline, measurePerformance } from "./lib/portfolioPeriod";

function snapshot(
  account: string,
  date: string,
  positions: Array<[ticker: string, quantity: number, cost: number, value: number]>,
) {
  return createAccountSnapshotPayload({
    accountRecordId: account,
    accountName: account,
    date,
    capturedAt: 0,
    positions: positions.map(([ticker, quantity, costBasis, value]) => ({
      positionRecordId: `${account}-${ticker}`,
      ticker,
      name: ticker || "Cash",
      quantity,
      costBasis,
      value,
    })),
  });
}

const from = "2026-09-21";
const through = "2026-10-08";
const closes = (entries: Record<string, Array<[string, number]>>) =>
  new Map<string, DailyCloses>(
    Object.entries(entries).map(([ticker, bars]) => [
      ticker,
      toDailyCloses(
        bars.map(([date, close]) => ({ date, close })),
        from,
        through,
      ),
    ]),
  );

it("finds the last close on or before any day", () => {
  const series = closes({
    AAA: [
      ["2026-09-25", 10],
      ["2026-09-29", 12],
    ],
  }).get("AAA")!;
  expect(
    [
      "2026-09-20",
      "2026-09-24",
      "2026-09-25",
      "2026-09-27",
      "2026-09-28",
      "2026-09-29",
      "2026-10-08",
    ].map((date) => closeOn(series, date)),
  ).toEqual([null, null, 10, 10, 10, 12, 12]);
});

const late = [
  snapshot("late", "2026-10-08", [
    ["AAA", 100, 300, 16_000],
    ["", 0, 500, 500],
  ]),
  snapshot("late", "2026-12-28", [
    ["AAA", 100, 300, 15_400],
    ["", 0, 500, 500],
  ]),
];
const early = ["2026-09-28", "2026-10-08", "2026-12-28"].map((date) =>
  snapshot("early", date, [["BBB", 10, 100, 200]]),
);
const prices = closes({
  AAA: [
    ["2026-09-28", 145],
    ["2026-10-08", 160],
  ],
});

function measure(accounts: string[]) {
  const snapshots = [...late, ...early].filter((entry) =>
    accounts.includes(entry.accountRecordId),
  );
  const history = buildPortfolioSnapshotHistory(snapshots, accounts, {
    from,
    through,
    closes: prices,
  });
  const points = withAssumedHoldings(history);
  const baseline = findBaseline(points, "3m", "2026-12-28", "2026-12-28")!;
  const holding = {
    ticker: "AAA",
    shares: 100,
    currentPrice: 154,
    currentValue: 15_400,
    costBasis: 300,
    gainLoss: 15_100,
    gainLossPercent: 5_033,
  };
  const { holdings, total } = measurePerformance({
    holdings: [holding],
    horizon: "3m",
    points,
    baselineDate: baseline.date,
  });
  return { history, baseline, aaa: holdings[0]!, total };
}

it("measures three months from three months ago, in every portfolio", () => {
  for (const accounts of [["late"], ["late", "early"]]) {
    const { history, baseline, aaa } = measure(accounts);
    expect(baseline.date).toBe("2026-09-28");
    expect(aaa.returnPercent).toBeCloseTo((154 / 145 - 1) * 100);
    expect(aaa.returnSince).toBeNull();
    expect(aaa.valueChange).toBeCloseTo(900);
    expect(aaa.effects!.quantityEffect).toBeCloseTo(0);
    expect(assumedUntil(history, baseline.date)).toEqual(
      new Map([
        ["", "2026-10-08"],
        ["AAA", "2026-10-08"],
      ]),
    );
    expect(recordedPoints(history, null)[0]!.date).toBe(
      accounts.length === 1 ? "2026-10-08" : "2026-09-28",
    );
  }
});

it("asks for prices only where an existing account was recorded late", () => {
  expect(findLateAccounts([...late, ...early], ["late", "early"], "2026-09-28")).toEqual(
    { tickers: ["AAA"], through: "2026-10-08" },
  );
  expect(findLateAccounts(late, ["late"], "2026-10-08")).toBeNull();
  // An account whose positions all cost what they are worth is new money.
  const opened = [snapshot("new", "2026-10-08", [["AAA", 1, 160, 160]])];
  expect(findLateAccounts(opened, ["new"], from)).toBeNull();
});

it("counts from the first price when there was none before", () => {
  const points = withAssumedHoldings(
    buildPortfolioSnapshotHistory(late, ["late"], {
      from,
      through,
      closes: closes({ AAA: [["2026-10-01", 150]] }),
    }),
  );
  const on = (date: string) => points.find((point) => point.date === date)!;
  expect(on("2026-09-30").untracked).toEqual([{ ticker: "AAA", quantity: 100 }]);
  expect(on("2026-10-01").totalValue).toBe(15_500);
});
