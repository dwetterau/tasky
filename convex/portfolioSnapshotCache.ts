import { v } from "convex/values";
import { internal } from "./_generated/api";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { decodeDays, encodeDays, mergeCachedDays } from "./lib/snapshotCache";

/** Bump to discard every stored month and copy them from Airtable again. */
export const SNAPSHOT_CACHE_FORMAT = 2;
// Longer than an action may run, so a build that died is retried.
const BUILD_LEASE_MS = 15 * 60_000;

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
      marketDate: v.optional(v.string()),
      previousMarketDate: v.optional(v.string()),
      previousValue: v.optional(v.number()),
    }),
  ),
});

const cachedMonths = v.array(
  v.object({
    accountRecordId: v.string(),
    month: v.string(),
    days: v.array(cachedSnapshotDay),
  }),
);

async function stateFor(ctx: QueryCtx | MutationCtx, userId: string) {
  return await ctx.db
    .query("portfolioSnapshotCacheStates")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .first();
}

/**
 * Says how a read should proceed. At most one caller is told to refresh a
 * stale cache; the rest keep using what is there. When there is no usable
 * cache a build is started in the background, and callers read Airtable
 * themselves until it finishes.
 */
export const claim = internalMutation({
  args: {
    userId: v.string(),
    baseId: v.string(),
    staleBefore: v.number(),
  },
  returns: v.union(
    v.object({ status: v.literal("ready") }),
    v.object({ status: v.literal("refresh"), cachedThrough: v.string() }),
    v.object({ status: v.literal("building") }),
  ),
  handler: async (ctx, { userId, baseId, staleBefore }) => {
    const now = Date.now();
    const state = await stateFor(ctx, userId);
    const current =
      state?.format === SNAPSHOT_CACHE_FORMAT && state.baseId === baseId;
    if (state && current && state.buildStartedAt === undefined) {
      if (state.checkedAt >= staleBefore) return { status: "ready" as const };
      await ctx.db.patch(state._id, { checkedAt: now });
      return {
        status: "refresh" as const,
        cachedThrough: state.cachedThrough,
      };
    }
    if (
      current &&
      state?.buildStartedAt !== undefined &&
      now - state.buildStartedAt < BUILD_LEASE_MS
    ) {
      return { status: "building" as const };
    }
    const building = {
      baseId,
      cachedThrough: "0000-01-01",
      checkedAt: 0,
      format: SNAPSHOT_CACHE_FORMAT,
      buildStartedAt: now,
    };
    if (state) await ctx.db.patch(state._id, building);
    else {
      await ctx.db.insert("portfolioSnapshotCacheStates", {
        userId,
        ...building,
      });
    }
    await ctx.scheduler.runAfter(0, internal.portfolio.buildSnapshotCache, {
      userId,
      baseId,
      startedAt: now,
    });
    return { status: "building" as const };
  },
});

/** Whether a build still owns the cache it is filling. */
export const ownsBuild = internalQuery({
  args: { userId: v.string(), startedAt: v.number() },
  returns: v.boolean(),
  handler: async (ctx, { userId, startedAt }) =>
    (await stateFor(ctx, userId))?.buildStartedAt === startedAt,
});

/**
 * Opens a finished build for reading. It is left stale so that the first read
 * picks up anything synced while the build was running.
 */
export const finishBuild = internalMutation({
  args: {
    userId: v.string(),
    startedAt: v.number(),
    cachedThrough: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, { userId, startedAt, cachedThrough }) => {
    const state = await stateFor(ctx, userId);
    if (state?.buildStartedAt !== startedAt) return null;
    await ctx.db.patch(state._id, {
      cachedThrough,
      checkedAt: 0,
      buildStartedAt: undefined,
    });
    return null;
  },
});

export const advance = internalMutation({
  args: { userId: v.string(), baseId: v.string(), cachedThrough: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId, baseId, cachedThrough }) => {
    const state = await stateFor(ctx, userId);
    if (state?.baseId === baseId && cachedThrough > state.cachedThrough) {
      await ctx.db.patch(state._id, { cachedThrough });
    }
    return null;
  },
});

/** Makes the next read ask Airtable for recent days again. */
export const markStale = internalMutation({
  args: { userId: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId }) => {
    const state = await stateFor(ctx, userId);
    if (state) await ctx.db.patch(state._id, { checkedAt: 0 });
    return null;
  },
});

type CachedMonths = (typeof cachedMonths)["type"];

async function writeMonths(
  ctx: MutationCtx,
  userId: string,
  months: CachedMonths,
) {
  for (const { accountRecordId, month, days } of months) {
    const existing = await ctx.db
      .query("portfolioSnapshotArchive")
      .withIndex("by_user_account_month", (q) =>
        q
          .eq("userId", userId)
          .eq("accountRecordId", accountRecordId)
          .eq("month", month),
      )
      .first();
    if (!existing) {
      await ctx.db.insert("portfolioSnapshotArchive", {
        userId,
        accountRecordId,
        month,
        data: encodeDays(days),
      });
      continue;
    }
    const data = encodeDays(mergeCachedDays(decodeDays(existing.data), days));
    // Most re-read days have not changed, and writes are billed too.
    if (data !== existing.data) await ctx.db.patch(existing._id, { data });
  }
}

export const upsertMonths = internalMutation({
  args: { userId: v.string(), months: cachedMonths },
  returns: v.null(),
  handler: async (ctx, { userId, months }) => {
    await writeMonths(ctx, userId, months);
    return null;
  },
});

/**
 * Adds the snapshots a sync just wrote to Airtable, so the next read does not
 * have to fetch them back.
 */
export const recordSynced = internalMutation({
  args: {
    userId: v.string(),
    baseId: v.string(),
    date: v.string(),
    /** The cache must reach this day for `date` to follow on without a gap. */
    contiguousFrom: v.string(),
    months: cachedMonths,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const state = await stateFor(ctx, args.userId);
    if (
      !state ||
      state.baseId !== args.baseId ||
      state.format !== SNAPSHOT_CACHE_FORMAT ||
      state.buildStartedAt !== undefined
    ) {
      return null;
    }
    await writeMonths(ctx, args.userId, args.months);
    if (state.cachedThrough < args.contiguousFrom) {
      // Days in between are missing; let the next read fetch them.
      await ctx.db.patch(state._id, { checkedAt: 0 });
    } else if (args.date > state.cachedThrough) {
      await ctx.db.patch(state._id, { cachedThrough: args.date });
    }
    return null;
  },
});

/** The stored months of the given accounts from a month onward, oldest first. */
export const readMonths = internalQuery({
  args: {
    userId: v.string(),
    accountRecordIds: v.array(v.string()),
    fromMonth: v.string(),
  },
  returns: v.array(
    v.object({ accountRecordId: v.string(), data: v.string() }),
  ),
  handler: async (ctx, { userId, accountRecordIds, fromMonth }) => {
    const byAccount = await Promise.all(
      accountRecordIds.map((accountRecordId) =>
        ctx.db
          .query("portfolioSnapshotArchive")
          .withIndex("by_user_account_month", (q) =>
            q
              .eq("userId", userId)
              .eq("accountRecordId", accountRecordId)
              .gte("month", fromMonth),
          )
          .collect(),
      ),
    );
    return byAccount
      .flat()
      .map(({ accountRecordId, data }) => ({ accountRecordId, data }));
  },
});

/**
 * Deletes one batch of a user's cached months, in the old format or the
 * current one. Returns whether more remain, so the caller can repeat until the
 * cache is empty.
 */
export const clearBatch = internalMutation({
  args: { userId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { userId }) => {
    const [legacy, months] = await Promise.all([
      ctx.db
        .query("portfolioSnapshotMonths")
        .withIndex("by_user_account_month", (q) => q.eq("userId", userId))
        .take(50),
      ctx.db
        .query("portfolioSnapshotArchive")
        .withIndex("by_user_account_month", (q) => q.eq("userId", userId))
        .take(50),
    ]);
    for (const month of [...legacy, ...months]) await ctx.db.delete(month._id);
    return legacy.length === 50 || months.length === 50;
  },
});

/** Discards the cache state so the next read starts a new build. */
export const reset = internalMutation({
  args: { userId: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId }) => {
    const state = await stateFor(ctx, userId);
    if (state) await ctx.db.delete(state._id);
    return null;
  },
});
