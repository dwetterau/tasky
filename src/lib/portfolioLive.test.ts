import { describe, expect, it } from "vitest";
import {
  applyLiveQuotes,
  buildIntradaySeries,
  buildWindowSeries,
  combinedPercents,
  isSessionLive,
  mergeIntradayTip,
  mergeLiveTip,
  withProxyQuotes,
  stackDiverging,
  type LiveHoldingInput,
  type LiveSession,
} from "./portfolioLive";

const OPEN = Date.parse("2026-11-27T14:30:00Z");
const session: LiveSession = {
  sessionDate: "2026-11-27",
  sessionOpen: OPEN,
  sessionClose: OPEN + 6.5 * 3_600_000,
  asOf: OPEN + 7 * 60_000,
  lastTradeAt: OPEN + 6 * 60_000,
  times: [OPEN, OPEN + 5 * 60_000, OPEN + 6 * 60_000],
  quotes: [
    {
      ticker: "AAA",
      price: 110,
      previousClose: 100,
      priceAt: OPEN + 6 * 60_000,
      prices: [101, 105, 110],
    },
  ],
};

function holding(overrides: Partial<LiveHoldingInput>): LiveHoldingInput {
  return {
    ticker: "AAA",
    companyName: "AAA Inc",
    shares: 10,
    costBasis: 800,
    currentPrice: 100,
    currentValue: 1000,
    gainLoss: 200,
    gainLossPercent: 25,
    dayReturn: 5,
    dayReturnPercent: 0.5,
    ...overrides,
  };
}

const fund = holding({
  ticker: "FUNDX",
  shares: 4,
  costBasis: 400,
  currentValue: 500,
  dayReturn: 20,
});
const cash = holding({
  ticker: "",
  shares: 0,
  costBasis: 250,
  currentValue: 250,
  dayReturn: 0,
});

describe("live portfolio quotes", () => {
  it("reprices quoted holdings from the previous close", () => {
    const result = applyLiveQuotes([holding({}), fund, cash], session, false);

    expect(result.holdings[0]).toMatchObject({
      live: true,
      currentPrice: 110,
      currentValue: 1100,
      dayReturn: 100,
      dayReturnPercent: 10,
      gainLoss: 300,
    });
    // No quote and a snapshot from an earlier session: held flat.
    expect(result.holdings[1]).toMatchObject({
      live: false,
      currentValue: 500,
      dayReturn: 0,
    });
    expect(result.totalCurrentValue).toBe(1850);
    expect(result.dayReturn).toBe(100);
    expect(result.dayReturnPercent).toBeCloseTo((100 / 1750) * 100);
  });

  it("keeps the snapshot day return for unquoted holdings it already covers", () => {
    const result = applyLiveQuotes([holding({}), fund], session, true);
    expect(result.holdings[1]!.dayReturn).toBe(20);
    expect(result.dayReturn).toBe(120);
  });

  it("builds value paths, flat where there is no quote", () => {
    const series = buildIntradaySeries([cash, fund, holding({})], session);
    expect(series.map((entry) => entry.label)).toEqual([
      "AAA",
      "FUNDX",
      "Cash",
    ]);
    expect(series[0]).toMatchObject({
      live: true,
      baseline: 1000,
      values: [1010, 1050, 1100],
    });
    expect(series[1]).toMatchObject({ live: false, values: [500, 500, 500] });
  });

  it("is live only with a recent trade", () => {
    expect(isSessionLive(session)).toBe(true);
    expect(
      isSessionLive({ ...session, asOf: session.lastTradeAt + 11 * 60_000 }),
    ).toBe(false);
  });
});

describe("diverging stack", () => {
  it("tapers a series to nothing where it crosses zero", () => {
    const { times, bands } = stackDiverging(
      [0, 10, 20],
      [
        [5, 5, 5],
        [4, -4, -4],
      ],
    );

    // The second series crosses zero halfway between the first two times.
    expect(times).toEqual([0, 5, 10, 20]);
    expect(bands[1]!.runs).toEqual([
      [
        { time: 0, lower: 5, upper: 9 },
        // Ends empty on top of the first series, not down at the losses.
        { time: 5, lower: 5, upper: 5 },
      ],
      [
        { time: 5, lower: 0, upper: 0 },
        { time: 10, lower: -4, upper: 0 },
        { time: 20, lower: -4, upper: 0 },
      ],
    ]);
    expect(bands[0]!.runs).toHaveLength(1);
    expect(bands[0]!.upper).toEqual([5, 5, 5, 5]);
  });

  it("piles gains up and losses down in order", () => {
    const { bands } = stackDiverging(
      [0, 10],
      [
        [1, 2],
        [-3, -1],
        [2, 2],
      ],
    );
    expect(bands.map((band) => [band.lower[1], band.upper[1]])).toEqual([
      [0, 2],
      [-1, 0],
      [2, 4],
    ]);
  });
});

describe("fund proxies", () => {
  const voo = {
    ticker: "VOO",
    price: 505,
    previousClose: 500,
    priceAt: OPEN,
    prices: [502, 505],
  };
  const withVoo = { ...session, quotes: [voo] };
  const fund = [{ ticker: "vfiax", currentPrice: 400 }];

  it("moves a mutual fund with its exchange-traded stand-in", () => {
    const [, estimate] = withProxyQuotes(withVoo, fund, false).quotes;
    // The fund's 400 is its price at the previous close.
    expect(estimate).toMatchObject({
      ticker: "VFIAX",
      proxy: "VOO",
      previousClose: 400,
      price: 404,
    });
    expect(estimate!.prices[0]).toBeCloseTo(401.6);
  });

  it("anchors on the latest price once the snapshot covers the session", () => {
    const [, estimate] = withProxyQuotes(withVoo, fund, true).quotes;
    expect(estimate!.price).toBe(400);
    expect(estimate!.previousClose).toBeCloseTo(400 / 1.01);
  });

  it("leaves funds without a stand-in or a price alone", () => {
    expect(
      withProxyQuotes(
        withVoo,
        [
          { ticker: "ZZZZX", currentPrice: 10 },
          { ticker: "VFIAX", currentPrice: null },
        ],
        false,
      ).quotes,
    ).toHaveLength(1);
  });
});

describe("multi-day window", () => {
  const DAY = 86_400_000;
  const window: LiveSession = {
    sessionDate: "2026-11-25",
    sessionOpen: OPEN - DAY,
    sessionClose: OPEN + 1000,
    asOf: OPEN + 500,
    lastTradeAt: OPEN + 500,
    baselineDate: "2026-11-23",
    sessions: [
      { date: "2026-11-24", open: OPEN - DAY, close: OPEN - DAY + 1000 },
      { date: "2026-11-25", open: OPEN, close: OPEN + 1000 },
    ],
    times: [OPEN - DAY, OPEN - DAY + 1000, OPEN, OPEN + 500],
    quotes: [
      {
        ticker: "AAA",
        previousClose: 100,
        price: 108,
        priceAt: OPEN + 500,
        prices: [101, 104, 106, 108],
      },
    ],
  };

  it("weights each move by the shares held at the time", () => {
    const [series] = buildWindowSeries(
      [holding({ shares: 10 })],
      [
        { date: "2026-11-23", holdings: [] },
        {
          date: "2026-11-24",
          holdings: [{ ticker: "AAA", name: "AAA Inc", quantity: 4, value: 1 }],
        },
      ],
      window,
    );

    // Nothing held overnight into the 24th, 4 shares that day and overnight,
    // then today's 10 shares: 0, 4 x 3, 4 x 2, 10 x 2.
    expect(series!.gains).toEqual([0, 12, 20, 40]);
    // Percent ignores share counts altogether.
    expect(series!.values).toEqual([1010, 1040, 1060, 1080]);
    expect(series!.baseline).toBe(1000);
  });

  it("counts shares in an account that was not being recorded yet", () => {
    const [series] = buildWindowSeries(
      [holding({ shares: 10 })],
      [
        {
          date: "2026-11-23",
          holdings: [{ ticker: "AAA", name: "AAA Inc", quantity: 4, value: 1 }],
          untracked: [{ ticker: "AAA", quantity: 6 }],
        },
        {
          date: "2026-11-24",
          holdings: [
            { ticker: "AAA", name: "AAA Inc", quantity: 10, value: 1 },
          ],
        },
      ],
      window,
    );

    // All 10 shares were held throughout, so dollars track the price change.
    expect(series!.gains).toEqual([10, 40, 60, 80]);
  });

  it("keeps the gain of a holding sold during the window", () => {
    const series = buildWindowSeries(
      [],
      [
        {
          date: "2026-11-23",
          holdings: [{ ticker: "AAA", name: "AAA Inc", quantity: 5, value: 1 }],
        },
        { date: "2026-11-24", holdings: [] },
      ],
      window,
    );

    expect(series).toHaveLength(1);
    // Held only overnight into the 24th: 5 x 1.
    expect(series[0]!.gains).toEqual([5, 5, 5, 5]);
    expect(series[0]!.latestValue).toBe(0);
    expect(series[0]!.percents!.at(-1)).toBeCloseTo(8);
  });

  it("extends the path with a newer live price", () => {
    const live = {
      ...session,
      sessionDate: "2026-11-25",
      asOf: OPEN + 800,
      lastTradeAt: OPEN + 700,
      quotes: [{ ...session.quotes[0]!, price: 109 }],
    };
    const merged = mergeLiveTip(window, live);
    expect(merged.times.at(-1)).toBe(OPEN + 700);
    expect(merged.quotes[0]!.prices.at(-1)).toBe(109);
    // An older or after-hours trade changes nothing.
    expect(mergeLiveTip(window, { ...live, lastTradeAt: OPEN + 400 })).toBe(
      window,
    );
    expect(mergeLiveTip(window, { ...live, lastTradeAt: OPEN + 2000 })).toBe(
      window,
    );
  });
});

describe("mergeIntradayTip", () => {
  const poll = (overrides: Partial<LiveSession>): LiveSession => ({
    ...session,
    times: [],
    asOf: OPEN + 8 * 60_000,
    lastTradeAt: OPEN + 7 * 60_000,
    quotes: [{ ...session.quotes[0]!, price: 112, prices: [] }],
    ...overrides,
  });

  it("adds the latest price to the end of today's path", () => {
    const merged = mergeIntradayTip(session, poll({}))!;
    expect(merged.times).toEqual([...session.times, OPEN + 7 * 60_000]);
    expect(merged.quotes[0]).toMatchObject({
      price: 112,
      prices: [101, 105, 110, 112],
    });
    expect(merged.asOf).toBe(OPEN + 8 * 60_000);
  });

  it("leaves the path alone without a newer trade", () => {
    const merged = mergeIntradayTip(
      session,
      poll({ lastTradeAt: session.lastTradeAt }),
    )!;
    expect(merged.times).toEqual(session.times);
    expect(merged.quotes[0]!.prices).toHaveLength(3);
  });

  it("asks for a new path on another trading day", () => {
    expect(
      mergeIntradayTip(session, poll({ sessionDate: "2026-11-30" })),
    ).toBeNull();
  });
});

describe("combinedPercents", () => {
  const series = (
    overrides: Partial<ReturnType<typeof buildIntradaySeries>[number]>,
  ) => ({
    key: "AAA",
    label: "AAA",
    name: "AAA",
    live: true,
    baseline: 1000,
    latestValue: 0,
    latestPrice: null,
    values: [1100, 1210],
    ...overrides,
  });

  it("is the change in value while share counts hold still", () => {
    const cash = series({ baseline: 1000, values: [1000, 1000] });
    const [first, second] = combinedPercents([series({}), cash], 2);
    expect(first).toBeCloseTo(5);
    expect(second).toBeCloseTo(10.5);
  });

  it("counts what was held at the time after a sale", () => {
    // Price +10%, then nine tenths sold, then +10% on what is left.
    const sold = series({
      baseline: 100,
      values: [110, 121],
      gains: [100, 111],
      held: [1000, 110],
    });
    expect(combinedPercents([sold], 2)[1]).toBeCloseTo(21);
  });
});
