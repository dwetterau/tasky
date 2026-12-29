import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";

const dailyClosesRow = v.object({
  ticker: v.string(),
  from: v.string(),
  through: v.string(),
  closes: v.array(v.number()),
  fetchedAt: v.number(),
});

export const read = internalQuery({
  args: { tickers: v.array(v.string()) },
  returns: v.array(dailyClosesRow),
  handler: async (ctx, { tickers }) => {
    const rows = await Promise.all(
      tickers.map((ticker) =>
        ctx.db
          .query("portfolioDailyCloses")
          .withIndex("by_ticker", (q) => q.eq("ticker", ticker))
          .first(),
      ),
    );
    return rows.flatMap((row) =>
      row
        ? [
            {
              ticker: row.ticker,
              from: row.from,
              through: row.through,
              closes: row.closes,
              fetchedAt: row.fetchedAt,
            },
          ]
        : [],
    );
  },
});

/** Replaces whole rows, so that each keeps to one split basis. */
export const write = internalMutation({
  args: { rows: v.array(dailyClosesRow) },
  returns: v.null(),
  handler: async (ctx, { rows }) => {
    for (const row of rows) {
      const existing = await ctx.db
        .query("portfolioDailyCloses")
        .withIndex("by_ticker", (q) => q.eq("ticker", row.ticker))
        .first();
      if (existing) await ctx.db.replace(existing._id, row);
      else await ctx.db.insert("portfolioDailyCloses", row);
    }
    return null;
  },
});
