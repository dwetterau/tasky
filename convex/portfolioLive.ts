import { v } from "convex/values";
import { action } from "./_generated/server";
import { getAuthUserId } from "./auth";
import { getAlpacaCredentials, supportsMarketPriceLookup } from "./portfolio";
import {
  buildIntradaySession,
  sessionDateOf,
  sessionHours,
  type AlpacaSnapshot,
  type CalendarDay,
  type IntradayBar,
} from "./lib/intradayQuotes";
import { buildPriceWindow, newYorkTime } from "./lib/priceWindow";

const ALPACA_STOCKS_URL = "https://data.alpaca.markets/v2/stocks";
const MAX_TICKERS = 150;
// The free Alpaca plan only serves real-time data from the IEX exchange.
const FEED = "iex";

type AlpacaCredentials = NonNullable<ReturnType<typeof getAlpacaCredentials>>;

async function alpacaGet<T>(
  path: string,
  params: Record<string, string>,
  credentials: AlpacaCredentials,
): Promise<T> {
  const response = await fetch(
    `${ALPACA_STOCKS_URL}/${path}?${new URLSearchParams(params).toString()}`,
    {
      headers: {
        "APCA-API-KEY-ID": credentials.apiKey,
        "APCA-API-SECRET-KEY": credentials.secretKey,
        Accept: "application/json",
      },
    },
  );
  if (!response.ok) {
    throw new Error(`Alpaca API error (${response.status})`);
  }
  return (await response.json()) as T;
}

type CalendarEntry = CalendarDay & { date?: string };

// Market hours for past and current dates never change, so one lookup per
// range is enough for as long as this isolate lives.
const calendarCache = new Map<string, CalendarEntry[]>();

/**
 * The market's real trading days and hours, so holidays are skipped and early
 * closes are not drawn as full days. The calendar lives on the trading API,
 * which is keyed by account type.
 */
async function fetchCalendar(
  start: string,
  end: string,
  credentials: AlpacaCredentials,
): Promise<CalendarEntry[] | null> {
  const key = `${start}:${end}`;
  const cached = calendarCache.get(key);
  if (cached) return cached;
  try {
    const host = credentials.apiKey.startsWith("PK")
      ? "paper-api.alpaca.markets"
      : "api.alpaca.markets";
    const response = await fetch(
      `https://${host}/v2/calendar?start=${start}&end=${end}`,
      {
        headers: {
          "APCA-API-KEY-ID": credentials.apiKey,
          "APCA-API-SECRET-KEY": credentials.secretKey,
          Accept: "application/json",
        },
      },
    );
    if (!response.ok) return null;
    const days = (await response.json()) as CalendarEntry[];
    if (!Array.isArray(days)) return null;
    calendarCache.set(key, days);
    return days;
  } catch {
    return null;
  }
}

/** One day's hours; standard hours are assumed when it cannot be read. */
async function fetchCalendarDay(
  date: string,
  credentials: AlpacaCredentials,
): Promise<CalendarDay | null> {
  const days = await fetchCalendar(date, date, credentials);
  return days?.find((entry) => entry.date === date) ?? null;
}

async function fetchBars(
  params: Record<string, string>,
  credentials: AlpacaCredentials,
): Promise<Record<string, IntradayBar[]>> {
  const bars: Record<string, IntradayBar[]> = {};
  let pageToken: string | undefined;
  do {
    const page = await alpacaGet<{
      bars?: Record<string, IntradayBar[]>;
      next_page_token?: string | null;
    }>(
      "bars",
      {
        ...params,
        limit: "10000",
        adjustment: "split",
        feed: FEED,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
      credentials,
    );
    for (const [ticker, tickerBars] of Object.entries(page.bars ?? {})) {
      bars[ticker] = [...(bars[ticker] ?? []), ...tickerBars];
    }
    pageToken = page.next_page_token ?? undefined;
  } while (pageToken);
  return bars;
}

function normalizeTickers(tickers: string[]): string[] {
  return [...new Set(tickers.map((ticker) => ticker.trim().toUpperCase()))]
    .filter(supportsMarketPriceLookup)
    .slice(0, MAX_TICKERS);
}

const unavailable = (message: string) => ({
  status: "unavailable" as const,
  message,
  session: null,
});

/**
 * Live prices and today's 5-minute price path for the given tickers. The
 * portfolio page polls this while its 1D view is open; nothing is stored.
 */
export const getIntraday = action({
  args: {
    tickers: v.array(v.string()),
    /**
     * Skip today's price path and return only the latest prices, for callers
     * that already have the history and just need it kept current.
     */
    pricesOnly: v.optional(v.boolean()),
  },
  returns: v.object({
    status: v.union(v.literal("ok"), v.literal("unavailable")),
    message: v.optional(v.string()),
    session: v.union(
      v.null(),
      v.object({
        sessionDate: v.string(),
        sessionOpen: v.number(),
        sessionClose: v.number(),
        asOf: v.number(),
        lastTradeAt: v.number(),
        times: v.array(v.number()),
        quotes: v.array(
          v.object({
            ticker: v.string(),
            price: v.number(),
            previousClose: v.number(),
            priceAt: v.number(),
            prices: v.array(v.number()),
          }),
        ),
      }),
    ),
  }),
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    const tickers = normalizeTickers(args.tickers);
    if (tickers.length === 0) return unavailable("No tickers to price.");

    const credentials = getAlpacaCredentials();
    if (!credentials) return unavailable("Live prices are not configured.");

    try {
      const symbols = tickers.join(",");
      const snapshotResponse = await alpacaGet<
        | Record<string, AlpacaSnapshot | null>
        | { snapshots: Record<string, AlpacaSnapshot | null> }
      >("snapshots", { symbols, feed: FEED }, credentials);
      const snapshots = (
        "snapshots" in snapshotResponse &&
        typeof snapshotResponse.snapshots === "object"
          ? snapshotResponse.snapshots
          : snapshotResponse
      ) as Record<string, AlpacaSnapshot | null>;

      const now = Date.now();
      const standardHours = sessionHours(snapshots);
      if (!standardHours) {
        return unavailable("No live prices for these holdings.");
      }
      const calendar = await fetchCalendarDay(
        sessionDateOf(standardHours),
        credentials,
      );
      const hours = sessionHours(snapshots, calendar)!;
      const preview = buildIntradaySession(snapshots, {}, now, calendar);
      if (!preview) return unavailable("No live prices for these holdings.");

      if (args.pricesOnly) {
        return {
          status: "ok" as const,
          session: {
            ...preview,
            times: [],
            quotes: preview.quotes.map((quote) => ({ ...quote, prices: [] })),
          },
        };
      }

      const bars =
        now >= hours.extendedOpen
          ? await fetchBars(
              {
                symbols: preview.quotes.map((quote) => quote.ticker).join(","),
                timeframe: "5Min",
                start: new Date(hours.extendedOpen).toISOString(),
                end: new Date(hours.extendedClose).toISOString(),
              },
              credentials,
            )
          : {};

      return {
        status: "ok" as const,
        session: buildIntradaySession(snapshots, bars, now, calendar),
      };
    } catch (error) {
      console.warn("Live portfolio prices unavailable:", error);
      return unavailable(
        error instanceof Error ? error.message : "Live prices are unavailable.",
      );
    }
  },
});

const MAX_WINDOW_DAYS = 45;
const DAY_MS = 86_400_000;

const windowUnavailable = (message: string) => ({
  status: "unavailable" as const,
  message,
  window: null,
});

/**
 * Regular-hours price paths for the given tickers from `startDate` to now,
 * for the portfolio page's 1W and 1M views. Nothing is stored.
 */
export const getWindow = action({
  args: { tickers: v.array(v.string()), startDate: v.string() },
  returns: v.object({
    status: v.union(v.literal("ok"), v.literal("unavailable")),
    message: v.optional(v.string()),
    window: v.union(
      v.null(),
      v.object({
        baselineDate: v.string(),
        sessions: v.array(
          v.object({ date: v.string(), open: v.number(), close: v.number() }),
        ),
        asOf: v.number(),
        times: v.array(v.number()),
        quotes: v.array(
          v.object({
            ticker: v.string(),
            price: v.number(),
            previousClose: v.number(),
            lastClose: v.number(),
            priceAt: v.number(),
            prices: v.array(v.number()),
          }),
        ),
      }),
    ),
  }),
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    const tickers = normalizeTickers(args.tickers);
    if (tickers.length === 0) return windowUnavailable("No tickers to price.");
    const now = Date.now();
    const startAt = Date.parse(`${args.startDate}T00:00:00.000Z`);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(args.startDate) ||
      !Number.isFinite(startAt) ||
      startAt > now ||
      now - startAt > MAX_WINDOW_DAYS * DAY_MS
    ) {
      return windowUnavailable("Unsupported date range.");
    }

    const credentials = getAlpacaCredentials();
    if (!credentials) {
      return windowUnavailable("Live prices are not configured.");
    }

    try {
      // Look far enough back to find the trading day before the window, and a
      // day ahead so "today" is included whatever the server's own date is.
      const day = (time: number) => new Date(time).toISOString().slice(0, 10);
      const calendar = await fetchCalendar(
        day(startAt - 10 * DAY_MS),
        day(now + DAY_MS),
        credentials,
      );
      if (!calendar) return windowUnavailable("Market calendar unavailable.");
      const sessions = calendar.flatMap((entry) =>
        entry.date && entry.open && entry.close
          ? [
              {
                date: entry.date,
                open: newYorkTime(entry.date, entry.open),
                close: newYorkTime(entry.date, entry.close),
              },
            ]
          : [],
      );
      const baseline = sessions
        .filter((session) => session.date < args.startDate)
        .at(-1);
      const inWindow = sessions.filter(
        (session) => session.date >= args.startDate && session.open <= now,
      );
      if (!baseline || inWindow.length === 0) {
        return windowUnavailable("No trading sessions in this range.");
      }

      // Finer bars for a week; coarser for a month keeps the path a similar
      // length.
      const barMinutes = inWindow.length <= 6 ? 15 : 30;
      const bars = await fetchBars(
        {
          symbols: tickers.join(","),
          timeframe: `${barMinutes}Min`,
          start: new Date(baseline.open).toISOString(),
          end: new Date(now).toISOString(),
        },
        credentials,
      );
      const window = buildPriceWindow({
        baseline,
        sessions: inWindow,
        bars,
        barMs: barMinutes * 60_000,
        now,
      });
      return window
        ? { status: "ok" as const, window }
        : windowUnavailable("No prices for these holdings in this range.");
    } catch (error) {
      console.warn("Portfolio price window unavailable:", error);
      return windowUnavailable(
        error instanceof Error ? error.message : "Prices are unavailable.",
      );
    }
  },
});
