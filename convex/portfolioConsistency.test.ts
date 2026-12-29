/**
 * Invents many households at random and checks that every figure the portfolio
 * pages show agrees with the others: across portfolios, ranges and holdings.
 * Every account, ticker and amount is synthetic.
 */
import { describe, it } from "vitest";
import {
  buildPortfolioSnapshotHistory,
  createAccountSnapshotPayload,
  type AccountSnapshotPayload,
} from "./lib/accountSnapshots";
import { withAssumedHoldings } from "./lib/assumedHoldings";
import { toDailyCloses } from "./lib/dailyCloses";
import {
  findBaseline,
  isPeriod,
  measurePerformance,
  shiftDate,
  type Horizon,
} from "./lib/portfolioPeriod";
import { aggregateHoldingsByTicker, calculateHolding } from "./portfolio";

// Split up so that no single test comes near the time limit.
const BATCHES = 8;
const WORLDS_PER_BATCH = 50;
const DAYS = 130;
const TODAY = "2026-12-28";
const HORIZONS: Horizon[] = ["1w", "1m", "3m", "ytd", "total"];
const TICKERS = ["AAA", "BBB", "CCC", "DDD", "EEE"];

/** Mulberry32: small, seeded, so a failing world can be run again. */
function randomFrom(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const DATES = Array.from({ length: DAYS }, (_, day) => {
  const date = new Date(`${TODAY}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - (DAYS - 1 - day));
  return date.toISOString().slice(0, 10);
});

function dateAt(day: number): string {
  return DATES[day]!;
}

type Lot = { quantity: number; cost: number };

function inventWorld(seed: number) {
  const random = randomFrom(seed);
  const between = (low: number, high: number) => low + random() * (high - low);
  const prices = new Map(
    TICKERS.map((ticker) => {
      let price = between(5, 400);
      return [
        ticker,
        // Markets are closed at weekends.
        DATES.map((date) =>
          [0, 6].includes(new Date(date).getUTCDay())
            ? price
            : (price *= between(0.95, 1.055)),
        ),
      ];
    }),
  );
  // A split changes the quoted price from one day to the next.
  const split =
    random() < 0.3
      ? { ticker: "AAA", day: Math.floor(between(20, 120)), ratio: 4 }
      : null;
  const quoted = (ticker: string, day: number) =>
    prices.get(ticker)![day]! /
    (split?.ticker === ticker && day >= split.day ? split.ratio : 1);

  const trades = random() < 0.7;
  const accounts = Array.from({ length: 1 + Math.floor(random() * 4) }, (_, i) => {
    const firstDay = random() < 0.5 ? 0 : Math.floor(between(1, DAYS - 2));
    const monthly = random() < 0.2;
    const lots = new Map<string, Lot>();
    for (const ticker of TICKERS) {
      if (random() < 0.5) {
        const quantity = Math.ceil(between(1, 900));
        lots.set(ticker, {
          quantity,
          cost: quantity * quoted(ticker, 0) * between(0.02, 0.9),
        });
      }
    }
    if (lots.size === 0) {
      lots.set("AAA", { quantity: 50, cost: 50 * quoted("AAA", 0) * 0.1 });
    }
    return {
      id: `account-${i}`,
      firstDay,
      monthly,
      lots,
      cash: between(10, 20_000),
      costMissing: random() < 0.15,
    };
  });

  const snapshots: AccountSnapshotPayload[] = [];
  for (let day = 0; day < DAYS; day += 1) {
    for (const account of accounts) {
      if (split?.day === day) {
        const lot = account.lots.get(split.ticker);
        if (lot) lot.quantity *= split.ratio;
      }
      // A trade on the very day of a split cannot be told apart from it.
      if (trades && day > account.firstDay && day !== split?.day && random() < 0.05) {
        const ticker = TICKERS[Math.floor(random() * TICKERS.length)]!;
        const price = quoted(ticker, day);
        const lot = account.lots.get(ticker);
        if (lot && random() < 0.6) {
          const sold = random() < 0.3 ? 1 : between(0.05, 0.9);
          account.cash += lot.quantity * sold * price;
          lot.quantity *= 1 - sold;
          lot.cost *= 1 - sold;
          if (sold === 1) account.lots.delete(ticker);
        } else if (lot || ticker !== split?.ticker) {
          // Nothing recorded shows a split that happened while a ticker was
          // not held, so it is not bought anew here.
          const quantity = between(1, 300);
          account.lots.set(ticker, {
            quantity: (lot?.quantity ?? 0) + quantity,
            cost: (lot?.cost ?? 0) + quantity * price,
          });
        }
      }
      const recorded =
        day >= account.firstDay &&
        (!account.monthly ||
          day === account.firstDay ||
          day === DAYS - 1 ||
          dateAt(day).endsWith("-30"));
      if (!recorded) continue;
      snapshots.push(
        createAccountSnapshotPayload({
          accountRecordId: account.id,
          accountName: account.id,
          date: dateAt(day),
          capturedAt: day,
          positions: [
            ...[...account.lots].map(([ticker, lot]) => ({
              positionRecordId: `${account.id}-${ticker}`,
              ticker,
              name: ticker,
              quantity: lot.quantity,
              costBasis: account.costMissing ? 0 : lot.cost,
              value: lot.quantity * quoted(ticker, day),
            })),
            {
              positionRecordId: `${account.id}-cash`,
              ticker: "",
              name: "Cash",
              quantity: 0,
              costBasis: account.cash,
              value: account.cash,
            },
          ],
        }),
      );
    }
  }

  const holdingsOf = (ids: string[]) =>
    aggregateHoldingsByTicker(
      accounts
        .filter((account) => ids.includes(account.id))
        .flatMap((account) => [
          ...[...account.lots].map(([ticker, lot]) => ({
            id: `${account.id}-${ticker}`,
            fields: {
              Ticker: ticker,
              Name: ticker,
              Quantity: lot.quantity,
              Value: lot.quantity * quoted(ticker, DAYS - 1),
              ...(account.costMissing ? {} : { "Cost Basis": lot.cost }),
            },
          })),
          {
            id: `${account.id}-cash`,
            fields: { Name: "Cash", Value: account.cash },
          },
        ])
        .map(calculateHolding),
    );
  /** Price moves with the split taken out. */
  const trueReturn = (ticker: string, from: string) => {
    const path = prices.get(ticker)!;
    const day = DATES.indexOf(from);
    return (path[DAYS - 1]! / path[day]! - 1) * 100;
  };
  // What the market closed at, adjusted for the split as price feeds are.
  const closes = new Map(
    TICKERS.map((ticker) => [
      ticker,
      toDailyCloses(
        prices.get(ticker)!.map((price, day) => ({
          date: dateAt(day),
          close: price / (split?.ticker === ticker ? split.ratio : 1),
        })),
        dateAt(0),
        TODAY,
      ),
    ]),
  );
  return {
    accounts,
    snapshots,
    earlier: { from: dateAt(0), through: TODAY, closes },
    holdingsOf,
    trueReturn,
    hasTrades: trades,
    hasMonthly: accounts.some((account) => account.monthly),
    split,
  };
}

function near(actual: number, expected: number, scale: number, label: string) {
  // Written so that a NaN fails too.
  if (!(Math.abs(actual - expected) <= 1e-6 * Math.max(1, Math.abs(scale)))) {
    throw new Error(`${label}: ${actual} is not ${expected}`);
  }
}

describe("portfolio figures agree with each other", () => {
  it.each(
    Array.from({ length: BATCHES }, (_, batch) => batch * WORLDS_PER_BATCH + 1),
  )(`holds across ${WORLDS_PER_BATCH} invented households from %i`, (first) => {
    for (let seed = first; seed < first + WORLDS_PER_BATCH; seed += 1) {
      const world = inventWorld(seed);
      const ids = world.accounts.map((account) => account.id);
      const scopes = [ids, ...ids.map((id) => [id]), ids.slice(0, 2)].map(
        (scope) => ({
          name: scope.join("+"),
          points: withAssumedHoldings(
            buildPortfolioSnapshotHistory(
              world.snapshots,
              scope,
              world.earlier,
            ),
          ),
          holdings: world.holdingsOf(scope),
        }),
      );
      for (const horizon of HORIZONS) {
        const seen = new Map<string, number>();
        const totals: number[] = [];
        for (const { name, points, holdings } of scopes) {
          const label = `world ${seed}, ${horizon}, ${name}`;
          const baseline = findBaseline(points, horizon, TODAY, TODAY);
          // The range starts on its own date, not on an account's first day.
          if (isPeriod(horizon)) {
            const start = shiftDate(TODAY, horizon);
            const expected = start < dateAt(0) ? dateAt(0) : start;
            const gap = Date.parse(expected) - Date.parse(baseline!.date);
            if (gap < 0 || gap > 3 * 86_400_000) {
              throw new Error(`${label}: starts ${baseline!.date}`);
            }
          }
          const { holdings: measured, total } = measurePerformance({
            holdings,
            horizon,
            points,
            baselineDate: baseline?.date ?? null,
          });
          totals.push(total.valueChange ?? 0);
          const value = holdings.reduce((sum, h) => sum + h.currentValue, 0);

          near(
            measured.reduce((sum, entry) => sum + entry.allocation!, 0),
            100,
            100,
            `${label}: allocations`,
          );

          for (const entry of measured) {
            const { ticker, currentPrice } = entry.holding;
            const at = `${label}, ${ticker || "cash"}`;
            if (entry.returnPercent !== null && entry.perShareChange !== null) {
              near(
                (entry.perShareChange / (currentPrice! - entry.perShareChange)) *
                  100,
                entry.returnPercent,
                100,
                `${at}: per-share change against return`,
              );
            }
            if (!isPeriod(horizon) || !ticker) continue;
            if (!world.hasTrades && entry.returnSince !== null) {
              throw new Error(`${at}: starts late, ${entry.returnSince}`);
            }
            // The return is the ticker's own, whichever portfolio it is in.
            if (entry.returnPercent !== null) {
              const from = entry.returnSince ?? baseline!.date;
              if (!world.hasMonthly) {
                near(
                  entry.returnPercent,
                  world.trueReturn(ticker, from),
                  100,
                  `${at}: return since ${from}`,
                );
                const key = `${ticker} ${from}`;
                near(
                  entry.returnPercent,
                  seen.get(key) ?? entry.returnPercent,
                  100,
                  `${at}: return in another portfolio`,
                );
                seen.set(key, entry.returnPercent);
              }
            }
            near(
              entry.effects!.priceEffect + entry.effects!.quantityEffect,
              entry.valueChange!,
              value,
              `${at}: change against its sources`,
            );
            if (!world.hasTrades && !world.split && !world.hasMonthly) {
              near(
                entry.effects!.quantityEffect,
                0,
                value,
                `${at}: shares changed without a trade`,
              );
            }
          }

          if (isPeriod(horizon)) {
            near(total.recordedValue, 0, value, `${label}: recorded later`);
            // Start and change account for today's value.
            near(
              baseline!.totalValue + total.valueChange!,
              value,
              value,
              `${label}: value`,
            );
          } else {
            near(
              measured.reduce((sum, e) => sum + (e.valueChange ?? 0), 0),
              total.valueChange ?? 0,
              value,
              `${label}: total gain`,
            );
          }
        }
        // Separate portfolios add up to All, except that an account recorded
        // rarely is priced in between only from what the others recorded.
        if (world.hasMonthly) continue;
        const [all, ...single] = totals.slice(0, 1 + ids.length);
        near(
          single.reduce((sum, change) => sum + change, 0),
          all!,
          1e6,
          `world ${seed}, ${horizon}: portfolios against All`,
        );
      }
    }
  });
});
