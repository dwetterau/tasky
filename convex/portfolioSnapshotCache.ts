import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { mergeCachedDays } from "./lib/snapshotCache";

export const cachedSnapshotDay = v.object({
  date: v.string(),
  accountName: v.string(),
  capturedAt: v.number(),
  totalValue: v.number(),
  totalCostBasis: v.number(),
  source: v.optional(
    v.union(
      v.literal("price_history"),
      v.literal("carried_forward"),
      v.literal("statement"),
    ),
  ),
  positions: v.array(
    v.object({
      ticker: v.string(),
      name: v.string(),
      quantity: v.number(),
      value: v.number(),
      costBasis: v.number(),
    }),
  ),
});

const cacheState = v.object({
  baseId: v.string(),
  cachedThrough: v.string(),
  checkedAt: v.number(),
});

export const getState = internalQuery({
  args: { userId: v.string() },
  returns: v.union(cacheState, v.null()),
  handler: async (ctx, { userId }) => {
    const state = await ctx.db
      .query("portfolioSnapshotCacheStates")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();
    return state
      ? {
          baseId: state.baseId,
          cachedThrough: state.cachedThrough,
          checkedAt: state.checkedAt,
        }
      : null;
  },
});

export const setState = internalMutation({
  args: { userId: v.string(), state: cacheState },
  returns: v.null(),
  handler: async (ctx, { userId, state }) => {
    const existing = await ctx.db
      .query("portfolioSnapshotCacheStates")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();
    if (existing) {
      await ctx.db.patch(existing._id, state);
    } else {
      await ctx.db.insert("portfolioSnapshotCacheStates", { userId, ...state });
    }
    return null;
  },
});

/** Makes the next history read ask Airtable for recent days again. */
export const markStale = internalMutation({
  args: { userId: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId }) => {
    const existing = await ctx.db
      .query("portfolioSnapshotCacheStates")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();
    if (existing) await ctx.db.patch(existing._id, { checkedAt: 0 });
    return null;
  },
});

export const upsertMonths = internalMutation({
  args: {
    userId: v.string(),
    months: v.array(
      v.object({
        accountRecordId: v.string(),
        month: v.string(),
        days: v.array(cachedSnapshotDay),
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, { userId, months }) => {
    for (const { accountRecordId, month, days } of months) {
      const existing = await ctx.db
        .query("portfolioSnapshotMonths")
        .withIndex("by_user_account_month", (q) =>
          q
            .eq("userId", userId)
            .eq("accountRecordId", accountRecordId)
            .eq("month", month),
        )
        .first();
      if (existing) {
        await ctx.db.patch(existing._id, {
          days: mergeCachedDays(existing.days, days),
        });
      } else {
        await ctx.db.insert("portfolioSnapshotMonths", {
          userId,
          accountRecordId,
          month,
          days,
        });
      }
    }
    return null;
  },
});

/** One account's cached days from a month onward, oldest first. */
export const readAccountDays = internalQuery({
  args: {
    userId: v.string(),
    accountRecordId: v.string(),
    fromMonth: v.string(),
  },
  returns: v.array(cachedSnapshotDay),
  handler: async (ctx, { userId, accountRecordId, fromMonth }) => {
    const months = await ctx.db
      .query("portfolioSnapshotMonths")
      .withIndex("by_user_account_month", (q) =>
        q
          .eq("userId", userId)
          .eq("accountRecordId", accountRecordId)
          .gte("month", fromMonth),
      )
      .collect();
    return months.flatMap((month) => month.days);
  },
});

/**
 * Deletes one batch of a user's cached months and its state. Returns whether
 * more remain, so the caller can repeat until the cache is empty.
 */
export const clearBatch = internalMutation({
  args: { userId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { userId }) => {
    const months = await ctx.db
      .query("portfolioSnapshotMonths")
      .withIndex("by_user_account_month", (q) => q.eq("userId", userId))
      .take(50);
    for (const month of months) await ctx.db.delete(month._id);
    if (months.length === 50) return true;
    const state = await ctx.db
      .query("portfolioSnapshotCacheStates")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();
    if (state) await ctx.db.delete(state._id);
    return false;
  },
});
