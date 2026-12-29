/** Overlays live intraday prices on a snapshot's holdings. */

import { proxyFor } from "./fundProxies";

export type LiveSession = {
  sessionDate: string;
  /** Regular trading hours; `times` can run before and after them. */
  sessionOpen: number;
  sessionClose: number;
  asOf: number;
  lastTradeAt: number;
  times: number[];
  quotes: LiveQuote[];
  /**
   * Set when the path spans several trading days: each one's regular hours,
   * and the date whose close everything is measured from.
   */
  sessions?: Array<{ date: string; open: number; close: number }>;
  baselineDate?: string;
};

export type LiveQuote = {
  ticker: string;
  price: number;
  /** The close change is measured from. */
  previousClose: number;
  /** The close before the latest session; `previousClose` when omitted. */
  lastClose?: number;
  priceAt: number;
  prices: number[];
  /** The ticker these prices were estimated from, for a mutual fund. */
  proxy?: string;
};

export type LiveHoldingInput = {
  ticker: string;
  companyName: string;
  shares: number;
  costBasis: number;
  currentPrice: number | null;
  currentValue: number;
  gainLoss: number;
  gainLossPercent: number;
  /** Part of the value, 0 to 1, whose cost is recorded; all when omitted. */
  costedFraction?: number;
  dayReturn?: number | null;
  dayReturnPercent?: number | null;
};

const STALE_TRADE_MS = 10 * 60_000;

/**
 * Whether prices are still moving. Judged by the latest trade rather than the
 * clock so that pre-market and after-hours trading count too.
 */
export function isSessionLive(session: LiveSession): boolean {
  return session.asOf - session.lastTradeAt < STALE_TRADE_MS;
}

function quotesByTicker(session: LiveSession) {
  return new Map(session.quotes.map((quote) => [quote.ticker, quote]));
}

function percentOf(change: number, basis: number): number {
  return basis > 0 ? (change / basis) * 100 : 0;
}

/**
 * Reprices holdings at the live quote and measures the day from the previous
 * close. Holdings without a quote (cash, mutual funds) keep their snapshot
 * value; they keep their snapshot day return only when that snapshot already
 * covers the live session, and are otherwise treated as flat.
 */
export function applyLiveQuotes<T extends LiveHoldingInput>(
  holdings: T[],
  session: LiveSession,
  snapshotCoversSession: boolean,
) {
  const quotes = quotesByTicker(session);
  const repriced = holdings.map((holding) => {
    const quote = quotes.get(holding.ticker.trim().toUpperCase());
    if (!quote || holding.shares <= 0) {
      const dayReturn = snapshotCoversSession ? (holding.dayReturn ?? 0) : 0;
      return {
        ...holding,
        live: false,
        dayReturn,
        dayReturnPercent: percentOf(
          dayReturn,
          holding.currentValue - dayReturn,
        ),
      };
    }
    const currentValue = holding.shares * quote.price;
    const dayReturn = holding.shares * (quote.price - quote.previousClose);
    const gainLoss =
      currentValue * (holding.costedFraction ?? 1) - holding.costBasis;
    return {
      ...holding,
      live: true,
      currentPrice: quote.price,
      currentValue,
      gainLoss,
      gainLossPercent: percentOf(gainLoss, holding.costBasis),
      dayReturn,
      dayReturnPercent: percentOf(dayReturn, currentValue - dayReturn),
    };
  });
  const totalCurrentValue = repriced.reduce(
    (sum, holding) => sum + holding.currentValue,
    0,
  );
  const dayReturn = repriced.reduce(
    (sum, holding) => sum + holding.dayReturn,
    0,
  );
  return {
    holdings: repriced,
    totalCurrentValue,
    dayReturn,
    dayReturnPercent: percentOf(dayReturn, totalCurrentValue - dayReturn),
  };
}

export type IntradaySeries = {
  key: string;
  label: string;
  name: string;
  live: boolean;
  /** The ticker a mutual fund's prices were estimated from. */
  proxy?: string;
  /**
   * Running dollars gained since the baseline, where that differs from
   * `values` minus `baseline` because share counts changed along the way.
   */
  gains?: number[];
  /** What was held going into each step of `gains`, at the price before it. */
  held?: number[];
  /** Price-only percent change, for a holding no longer held. */
  percents?: number[];
  /** Value at the previous close. */
  baseline: number;
  latestValue: number;
  latestPrice: number | null;
  /** One value per session time; flat for holdings without a live price. */
  values: number[];
};

/** Each holding's value through the session, largest holding first. */
export function buildIntradaySeries(
  holdings: LiveHoldingInput[],
  session: LiveSession,
): IntradaySeries[] {
  const quotes = quotesByTicker(session);
  return holdings
    .filter((holding) => holding.currentValue > 0)
    .map((holding) => {
      const key = holding.ticker.trim().toUpperCase();
      const quote = holding.shares > 0 ? quotes.get(key) : undefined;
      const base = {
        key,
        label: key || "Cash",
        name: holding.companyName,
      };
      if (!quote) {
        return {
          ...base,
          live: false,
          baseline: holding.currentValue,
          latestValue: holding.currentValue,
          latestPrice: holding.currentPrice,
          values: session.times.map(() => holding.currentValue),
        };
      }
      return {
        ...base,
        live: true,
        proxy: quote.proxy,
        baseline: holding.shares * quote.previousClose,
        latestValue: holding.shares * quote.price,
        latestPrice: quote.price,
        values: quote.prices.map((price) => holding.shares * price),
      };
    })
    .sort(
      (a, b) => b.latestValue - a.latestValue || a.key.localeCompare(b.key),
    );
}

/**
 * Percent change of several holdings together at each time, compounded step by
 * step against what was held going into it. Without share changes this is just
 * the change in their combined value.
 */
export function combinedPercents(
  series: IntradaySeries[],
  length: number,
): number[] {
  let growth = 1;
  return Array.from({ length }, (_, index) => {
    let held = 0;
    let gained = 0;
    for (const entry of series) {
      const before = index === 0 ? entry.baseline : entry.values[index - 1]!;
      if (entry.gains && entry.held) {
        held += entry.held[index]!;
        gained +=
          entry.gains[index]! - (index === 0 ? 0 : entry.gains[index - 1]!);
      } else {
        held += before;
        gained += entry.values[index]! - before;
      }
    }
    if (held > 0) growth *= 1 + gained / held;
    return (growth - 1) * 100;
  });
}

export type StackedPoint = { time: number; lower: number; upper: number };

export type StackedBand = {
  /** Extent at each of the stack's `times`; empty (lower = upper) at zero. */
  lower: number[];
  upper: number[];
  /**
   * The band split into stretches that stay on one side of zero. A stretch
   * tapers to nothing where its series crosses zero, so it never has to jump
   * from the gains pile to the losses pile.
   */
  runs: StackedPoint[][];
};

/**
 * Stacks series that can be positive or negative: positives pile up from zero
 * and negatives pile down, in the order given. The time at which any series
 * crosses zero is added to the grid, so every series keeps one sign between
 * neighbouring times.
 */
export function stackDiverging(
  times: number[],
  series: number[][],
): { times: number[]; bands: StackedBand[] } {
  const crossings = new Set<number>();
  for (const values of series) {
    for (let index = 0; index + 1 < times.length; index += 1) {
      const from = values[index]!;
      const to = values[index + 1]!;
      if (from * to < 0) {
        crossings.add(
          times[index]! +
            ((times[index + 1]! - times[index]!) * from) / (from - to),
        );
      }
    }
  }
  const grid = [...new Set([...times, ...crossings])].sort((a, b) => a - b);

  // Each series resampled onto the grid; its own crossing lands on exactly 0.
  const resampled = series.map((values) => {
    let segment = 0;
    return grid.map((time) => {
      while (segment + 2 < times.length && times[segment + 1]! < time) {
        segment += 1;
      }
      const start = times[segment]!;
      const end = times[segment + 1] ?? start;
      const from = values[segment]!;
      const to = values[segment + 1] ?? from;
      if (time <= start || end === start) return from;
      if (time >= end) return to;
      if (from * to < 0 && crossings.has(time)) {
        const crossing = start + ((end - start) * from) / (from - to);
        if (crossing === time) return 0;
      }
      return from + ((to - from) * (time - start)) / (end - start);
    });
  });

  const gains = grid.map(() => 0);
  const losses = grid.map(() => 0);
  const bands = resampled.map((values) => {
    const lower: number[] = [];
    const upper: number[] = [];
    const runs: StackedPoint[][] = [];
    let run: StackedPoint[] = [];
    let runSide = 0;
    const closeRun = () => {
      if (run.length > 1) runs.push(run);
      run = [];
      runSide = 0;
    };
    values.forEach((value, index) => {
      const time = grid[index]!;
      const gainsAt = gains[index]!;
      const lossesAt = losses[index]!;
      // Where this series would sit on either side if it had any height.
      const emptyAt = (side: number): StackedPoint => {
        const at = side > 0 ? gainsAt : lossesAt;
        return { time, lower: at, upper: at };
      };
      const side = Math.sign(value);
      if (side === 0) {
        if (runSide !== 0) run.push(emptyAt(runSide));
        closeRun();
        lower.push(0);
        upper.push(0);
        return;
      }
      if (runSide !== side) {
        closeRun();
        runSide = side;
        // Start from nothing at the zero this stretch grows out of.
        if (index > 0 && values[index - 1] === 0) {
          const previous = index - 1;
          const at = side > 0 ? gains[previous]! : losses[previous]!;
          run.push({ time: grid[previous]!, lower: at, upper: at });
        }
      }
      const from = side > 0 ? gainsAt : lossesAt;
      const to = from + value;
      (side > 0 ? gains : losses)[index] = to;
      const point = {
        time,
        lower: Math.min(from, to),
        upper: Math.max(from, to),
      };
      lower.push(point.lower);
      upper.push(point.upper);
      run.push(point);
    });
    closeRun();
    return { lower, upper, runs };
  });
  return { times: grid, bands };
}

/**
 * Adds estimated quotes for mutual funds that have none, by applying their
 * exchange-traded stand-in's moves to the fund's own last known price. That
 * price is the fund's value at the latest close when the snapshot already
 * covers the session, and at the close before it otherwise.
 */
export function withProxyQuotes(
  session: LiveSession,
  holdings: Array<Pick<LiveHoldingInput, "ticker" | "currentPrice">>,
  snapshotCoversSession: boolean,
): LiveSession {
  const quotes = quotesByTicker(session);
  const estimated = holdings.flatMap((holding): LiveQuote[] => {
    const ticker = holding.ticker.trim().toUpperCase();
    const proxy = proxyFor(ticker);
    const source = proxy ? quotes.get(proxy) : undefined;
    if (!proxy || !source || quotes.has(ticker) || !holding.currentPrice) {
      return [];
    }
    const anchor = snapshotCoversSession
      ? source.price
      : (source.lastClose ?? source.previousClose);
    if (!(anchor > 0)) return [];
    const scale = holding.currentPrice / anchor;
    return [
      {
        ticker,
        proxy,
        price: source.price * scale,
        previousClose: source.previousClose * scale,
        lastClose: (source.lastClose ?? source.previousClose) * scale,
        priceAt: source.priceAt,
        prices: source.prices.map((price) => price * scale),
      },
    ];
  });
  return estimated.length === 0
    ? session
    : { ...session, quotes: [...session.quotes, ...estimated] };
}

export type PriceWindowInput = {
  baselineDate: string;
  sessions: Array<{ date: string; open: number; close: number }>;
  asOf: number;
  times: number[];
  quotes: LiveQuote[];
};

/** A multi-day price window in the shape the intraday views consume. */
export function windowToSession(window: PriceWindowInput): LiveSession {
  const first = window.sessions[0]!;
  const last = window.sessions.at(-1)!;
  return {
    sessionDate: last.date,
    sessionOpen: first.open,
    sessionClose: last.close,
    asOf: window.asOf,
    lastTradeAt: window.times.at(-1) ?? window.asOf,
    times: window.times,
    quotes: window.quotes,
    sessions: window.sessions,
    baselineDate: window.baselineDate,
  };
}

/**
 * Extends a multi-day window with the latest live prices, so its last point
 * keeps up between the window's own, slower refreshes.
 */
export function mergeLiveTip(
  window: LiveSession,
  live: LiveSession | null,
): LiveSession {
  const last = window.sessions?.at(-1);
  if (!live || !last || live.sessionDate !== last.date) return window;
  const tipAt = live.lastTradeAt;
  const lastTime = window.times.at(-1) ?? -Infinity;
  // Only regular-hours trades newer than the window's own last point.
  if (tipAt <= lastTime || tipAt < last.open || tipAt > last.close) {
    return window;
  }
  const liveQuotes = quotesByTicker(live);
  return {
    ...window,
    asOf: live.asOf,
    lastTradeAt: tipAt,
    times: [...window.times, tipAt],
    quotes: window.quotes.map((quote) => {
      const price = liveQuotes.get(quote.ticker)?.price ?? quote.price;
      return {
        ...quote,
        price,
        priceAt: tipAt,
        prices: [...quote.prices, price],
      };
    }),
  };
}

/**
 * Brings today's price path up to date with a prices-only poll. Returns null
 * when the poll belongs to another trading day, so the path has to be loaded
 * again.
 */
export function mergeIntradayTip(
  path: LiveSession,
  live: LiveSession,
): LiveSession | null {
  if (live.sessionDate !== path.sessionDate) return null;
  const tipAt = live.lastTradeAt;
  const extend = tipAt > (path.times.at(-1) ?? Infinity);
  const liveQuotes = quotesByTicker(live);
  return {
    ...path,
    asOf: live.asOf,
    lastTradeAt: tipAt,
    times: extend ? [...path.times, tipAt] : path.times,
    quotes: path.quotes.map((quote) => {
      const latest = liveQuotes.get(quote.ticker);
      const price = latest?.price ?? quote.price;
      return {
        ...quote,
        price,
        previousClose: latest?.previousClose ?? quote.previousClose,
        priceAt: latest?.priceAt ?? quote.priceAt,
        prices: extend ? [...quote.prices, price] : quote.prices,
      };
    }),
  };
}

export type WindowHistoryPoint = {
  date: string;
  holdings: Array<{
    ticker: string;
    name: string;
    quantity: number;
    value: number;
  }>;
  /** Shares owned on this date in accounts not yet being snapshotted. */
  untracked?: Array<{ ticker: string; quantity: number }>;
};

/**
 * Each holding's path through a multi-day window.
 *
 * Percent change follows price alone. Dollars are a running gain that weights
 * every price move by the shares actually held at the time, taken from the
 * daily snapshots: a move during a session uses that day's share count, and
 * the overnight gap into it uses the previous day's. Shares bought or sold
 * therefore change how much later moves count without themselves registering
 * as a gain or loss.
 */
export function buildWindowSeries(
  holdings: LiveHoldingInput[],
  history: WindowHistoryPoint[],
  session: LiveSession,
): IntradaySeries[] {
  const sessions = session.sessions ?? [];
  const quotes = quotesByTicker(session);
  const points = [...history].sort((a, b) => a.date.localeCompare(b.date));
  const latestHistoryDate = points.at(-1)?.date ?? "";
  const current = new Map(
    holdings.map((holding) => [holding.ticker.trim().toUpperCase(), holding]),
  );

  const sharesOn = (key: string, date: string): number => {
    const currentShares = current.get(key)?.shares ?? 0;
    // Past the last snapshot, today's positions are the best record.
    if (date > latestHistoryDate) return currentShares;
    const point =
      points.filter((entry) => entry.date <= date).at(-1) ?? points[0];
    if (!point) return currentShares;
    // An account that only started being recorded later still held its
    // shares; counting them as zero would credit them with gains only from
    // the day recording began.
    return [...point.holdings, ...(point.untracked ?? [])]
      .filter((holding) => holding.ticker.trim().toUpperCase() === key)
      .reduce((sum, holding) => sum + holding.quantity, 0);
  };

  let sessionIndex = 0;
  const sessionOf = session.times.map((time) => {
    while (
      sessionIndex + 1 < sessions.length &&
      time >= sessions[sessionIndex + 1]!.open
    ) {
      sessionIndex += 1;
    }
    return sessionIndex;
  });

  // Holdings sold during the window still made or lost money while held.
  const formerNames = new Map<string, string>();
  for (const point of points) {
    if (point.date < (session.baselineDate ?? "")) continue;
    for (const holding of point.holdings) {
      const key = holding.ticker.trim().toUpperCase();
      if (key && holding.quantity > 0 && !current.has(key) && quotes.has(key)) {
        formerNames.set(key, holding.name);
      }
    }
  }

  const gainsFor = (key: string, quote: LiveQuote) => {
    let previous = quote.previousClose;
    let gained = 0;
    const held: number[] = [];
    const gains = quote.prices.map((price, index) => {
      const at = sessionOf[index]!;
      const overnight = session.times[index] === sessions[at]?.open;
      const date = overnight
        ? at === 0
          ? (session.baselineDate ?? sessions[0]!.date)
          : sessions[at - 1]!.date
        : sessions[at]!.date;
      const shares = sharesOn(key, date);
      held.push(shares * previous);
      gained += shares * (price - previous);
      previous = price;
      return gained;
    });
    return { gains, held };
  };

  const held = holdings
    .filter((holding) => holding.currentValue > 0)
    .map((holding): IntradaySeries => {
      const key = holding.ticker.trim().toUpperCase();
      const quote = holding.shares > 0 ? quotes.get(key) : undefined;
      const base = { key, label: key || "Cash", name: holding.companyName };
      if (!quote) {
        return {
          ...base,
          live: false,
          baseline: holding.currentValue,
          latestValue: holding.currentValue,
          latestPrice: holding.currentPrice,
          values: session.times.map(() => holding.currentValue),
        };
      }
      return {
        ...base,
        live: true,
        proxy: quote.proxy,
        baseline: holding.shares * quote.previousClose,
        latestValue: holding.shares * quote.price,
        latestPrice: quote.price,
        values: quote.prices.map((price) => holding.shares * price),
        ...gainsFor(key, quote),
      };
    });
  const former = [...formerNames].map(([key, name]): IntradaySeries => {
    const quote = quotes.get(key)!;
    return {
      key,
      label: key,
      name,
      live: true,
      baseline: 0,
      latestValue: 0,
      latestPrice: quote.price,
      values: quote.prices.map(() => 0),
      ...gainsFor(key, quote),
      percents: quote.prices.map(
        (price) => (price / quote.previousClose - 1) * 100,
      ),
    };
  });
  return [...held, ...former].sort(
    (a, b) => b.latestValue - a.latestValue || a.key.localeCompare(b.key),
  );
}
