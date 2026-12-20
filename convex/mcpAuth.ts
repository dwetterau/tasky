import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import { internalMutation, type MutationCtx } from "./_generated/server";

// A transactional claim makes refresh rotation single-use across HTTP actions.
export const claimRefresh = internalMutation({
  args: { tokenHash: v.string(), expiresAt: v.number() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    if (args.expiresAt <= Date.now()) return false;
    const existing = await ctx.db
      .query("mcpRefreshClaims")
      .withIndex("by_hash", (q) => q.eq("tokenHash", args.tokenHash))
      .unique();
    if (existing) return false;
    await ctx.db.insert("mcpRefreshClaims", args);
    return true;
  },
});
export const cleanup = internalMutation({
  args: {},
  handler: async (ctx) => {
    const expired = await ctx.db
      .query("mcpRefreshClaims")
      .withIndex("by_expiry", (q) => q.lt("expiresAt", Date.now()))
      .take(500);
    for (const row of expired) await ctx.db.delete(row._id);
  },
});

// Dynamic client registration is unauthenticated, and Better Auth never removes
// a client. MCP clients that re-register on every connection attempt therefore
// leave rows behind forever. A client is kept while a consent or token refers
// to it, or while it is new enough that an authorization may still be underway.
const CLIENT_GRACE_MS = 24 * 60 * 60 * 1000;
const CLIENT_BATCH = 500;
// Consents and tokens are a few rows per real client. Past this many the
// reference set is not trustworthy as "everything", so nothing is deleted.
const MAX_REFERENCE_ROWS = 5000;

async function referencedClientIds(ctx: MutationCtx) {
  const ids = new Set<string>();
  let rows = 0;
  for (const model of ["oauthConsent", "oauthAccessToken"] as const) {
    let cursor: string | null = null;
    for (;;) {
      const page: {
        page: { clientId?: string | null }[];
        isDone: boolean;
        continueCursor: string;
      } = await ctx.runQuery(components.betterAuth.adapter.findMany, {
        model,
        paginationOpts: { numItems: 1000, cursor },
      });
      rows += page.page.length;
      if (rows > MAX_REFERENCE_ROWS) return null;
      for (const row of page.page) if (row.clientId) ids.add(row.clientId);
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
  }
  return ids;
}

export const pruneClients = internalMutation({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    deleted: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const referenced = await referencedClientIds(ctx);
    if (!referenced) {
      console.error(
        "MCP client prune skipped: too many consent/token rows to check",
      );
      return null;
    }
    const cutoff = Date.now() - CLIENT_GRACE_MS;
    // No sort or filter: the page walks the table oldest first.
    const page: {
      page: { _id: string; _creationTime: number; clientId?: string | null }[];
      isDone: boolean;
      continueCursor: string;
    } = await ctx.runQuery(components.betterAuth.adapter.findMany, {
      model: "oauthApplication",
      paginationOpts: { numItems: CLIENT_BATCH, cursor: args.cursor ?? null },
    });
    const stale = page.page
      .filter(
        (client) =>
          client._creationTime < cutoff &&
          !(client.clientId && referenced.has(client.clientId)),
      )
      .map((client) => client._id);
    if (stale.length)
      await ctx.runMutation(components.betterAuth.adapter.deleteMany, {
        input: {
          model: "oauthApplication",
          where: [{ field: "_id", operator: "in", value: stale }],
        },
        paginationOpts: { numItems: stale.length, cursor: null },
      });
    const deleted = (args.deleted ?? 0) + stale.length;
    const reachedRecent = page.page.some((c) => c._creationTime >= cutoff);
    if (page.isDone || reachedRecent) {
      console.log(
        `MCP client prune finished: deleted ${deleted} unused clients`,
      );
      return null;
    }
    await ctx.scheduler.runAfter(0, internal.mcpAuth.pruneClients, {
      cursor: page.continueCursor,
      deleted,
    });
    return null;
  },
});
