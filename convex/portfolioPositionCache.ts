import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";

/** Cached views fetched at or after `fetchedSince`; the rest are left out. */
export const readViews = internalQuery({
  args: {
    userId: v.string(),
    baseId: v.string(),
    viewIds: v.array(v.string()),
    fetchedSince: v.number(),
    includeRecords: v.boolean(),
  },
  returns: v.array(
    v.object({
      viewId: v.string(),
      fetchedAt: v.number(),
      accountRecordIds: v.array(v.string()),
      data: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, args) => {
    const views = await Promise.all(
      args.viewIds.map(async (viewId) => {
        const row = await ctx.db
          .query("portfolioPositionViews")
          .withIndex("by_user_view", (q) =>
            q.eq("userId", args.userId).eq("viewId", viewId),
          )
          .first();
        if (
          !row ||
          row.baseId !== args.baseId ||
          row.fetchedAt < args.fetchedSince
        ) {
          return null;
        }
        const records = args.includeRecords
          ? await ctx.db.get(row.recordsId)
          : null;
        if (args.includeRecords && !records) return null;
        return {
          viewId,
          fetchedAt: row.fetchedAt,
          accountRecordIds: row.accountRecordIds,
          ...(records ? { data: records.data } : {}),
        };
      }),
    );
    return views.filter((view) => view !== null);
  },
});

export const storeViews = internalMutation({
  args: {
    userId: v.string(),
    baseId: v.string(),
    fetchedAt: v.number(),
    views: v.array(
      v.object({
        viewId: v.string(),
        contentHash: v.string(),
        accountRecordIds: v.array(v.string()),
        data: v.string(),
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, { userId, baseId, fetchedAt, views }) => {
    for (const { viewId, contentHash, accountRecordIds, data } of views) {
      const row = await ctx.db
        .query("portfolioPositionViews")
        .withIndex("by_user_view", (q) =>
          q.eq("userId", userId).eq("viewId", viewId),
        )
        .first();
      // A slower, older read must not replace a newer one.
      if (row && row.fetchedAt > fetchedAt) continue;
      if (!row) {
        const recordsId = await ctx.db.insert("portfolioPositionRecords", {
          userId,
          data,
        });
        await ctx.db.insert("portfolioPositionViews", {
          userId,
          baseId,
          viewId,
          fetchedAt,
          contentHash,
          accountRecordIds,
          recordsId,
        });
        continue;
      }
      if (row.contentHash !== contentHash) {
        await ctx.db.replace(row.recordsId, { userId, data });
      }
      await ctx.db.patch(row._id, {
        baseId,
        fetchedAt,
        contentHash,
        accountRecordIds,
      });
    }
    return null;
  },
});

/**
 * Backdates a user's views so the next load reads positions from Airtable, as
 * after a sync. Which accounts they cover stays known.
 */
export const expire = internalMutation({
  args: { userId: v.string(), fetchedAt: v.number() },
  returns: v.null(),
  handler: async (ctx, { userId, fetchedAt }) => {
    const rows = await ctx.db
      .query("portfolioPositionViews")
      .withIndex("by_user_view", (q) => q.eq("userId", userId))
      .collect();
    for (const row of rows) {
      if (row.fetchedAt > fetchedAt) await ctx.db.patch(row._id, { fetchedAt });
    }
    return null;
  },
});
