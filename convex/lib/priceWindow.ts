/** Shapes several days of intraday bars into one multi-session price path. */

import type { IntradayBar } from "./intradayQuotes";

export type WindowSession = {
  /** Trading date in New York, YYYY-MM-DD. */
  date: string;
  open: number;
  close: number;
};

export type WindowQuote = {
  ticker: string;
  /** Price at the close before the window: what change is measured from. */
  previousClose: number;
  /** Price at the close before the window's final session. */
  lastClose: number;
  price: number;
  priceAt: number;
  /** One price per entry of `times`. */
  prices: number[];
};

export type PriceWindow = {
  baselineDate: string;
  sessions: WindowSession[];
  asOf: number;
  times: number[];
  quotes: WindowQuote[];
};

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** A New York wall-clock time ("HH:MM" or "HHMM") on a date, as a timestamp. */
export function newYorkTime(date: string, clock: string): number {
  const match = /^(\d{2}):?(\d{2})$/.exec(clock);
  const guess = Date.parse(
    `${date}T${match ? `${match[1]}:${match[2]}` : "00:00"}:00.000Z`,
  );
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(guess));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((entry) => entry.type === type)?.value ?? 0);
  // What the guess reads as on a New York clock tells us the zone's offset.
  const shown = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
  );
  return guess - (shown - guess);
}

/**
 * Regular-hours price paths across `sessions`, measured from the close of the
 * `baseline` session before them. Bars with no trades are skipped by the feed,
 * so the last price carries forward; a ticker with no bars at all is left out.
 */
export function buildPriceWindow(input: {
  baseline: WindowSession;
  sessions: WindowSession[];
  bars: Record<string, IntradayBar[] | undefined>;
  barMs: number;
  now: number;
}): PriceWindow | null {
  const { baseline, barMs, now } = input;
  const sessions = input.sessions
    .filter((session) => session.open <= now)
    .sort((a, b) => a.open - b.open);
  if (sessions.length === 0) return null;

  // Each time is tagged with its session so the last session's start is known.
  const times: number[] = [];
  const sessionOf: number[] = [];
  sessions.forEach((session, index) => {
    const end = Math.min(session.close, now);
    for (let time = session.open; time <= end; time += barMs) {
      times.push(time);
      sessionOf.push(index);
    }
    if (times.at(-1)! < end && end === session.close) {
      times.push(end);
      sessionOf.push(index);
    }
  });
  const lastSessionStart = sessionOf.indexOf(sessions.length - 1);

  const quotes = Object.entries(input.bars).flatMap(([ticker, tickerBars]) => {
    const byStart = new Map(
      (tickerBars ?? []).map((bar) => [Date.parse(bar.t), bar]),
    );
    const starts = [...byStart.keys()].sort((a, b) => a - b);
    if (starts.length === 0) return [];
    const before = starts.filter(
      (start) => start >= baseline.open && start < baseline.close,
    );
    const firstInWindow = starts.find((start) => start >= sessions[0]!.open);
    const previousClose =
      before.length > 0
        ? byStart.get(before.at(-1)!)!.c
        : firstInWindow !== undefined
          ? byStart.get(firstInWindow)!.o
          : null;
    if (!positive(previousClose)) return [];

    let running = previousClose;
    const prices = times.map((time, index) => {
      const session = sessions[sessionOf[index]!]!;
      if (time === session.open) {
        // The opening print shows the overnight gap.
        const opening = byStart.get(time);
        if (positive(opening?.o)) running = opening.o;
      } else {
        const bar = byStart.get(time - barMs);
        if (positive(bar?.c)) running = bar.c;
      }
      return running;
    });
    return [
      {
        ticker,
        previousClose,
        lastClose:
          lastSessionStart > 0 ? prices[lastSessionStart - 1]! : previousClose,
        price: prices.at(-1)!,
        priceAt: times.at(-1)!,
        prices,
      },
    ];
  });
  if (quotes.length === 0) return null;

  return { baselineDate: baseline.date, sessions, asOf: now, times, quotes };
}
