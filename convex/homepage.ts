import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
  httpAction,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { authComponent } from "./auth";
import {
  calendar,
  confirmationSchema,
  exportSchema,
  identitySchema,
  timezoneSchema,
  LIMITS,
  type TaskyExport,
} from "../packages/home-feed/src/index";
import {
  projectHomepage,
  readHomepageSource,
  type HomepageSource,
} from "./lib/homepageProjection";
import { collectHomepagePortfolio } from "./lib/homepagePortfolio";
import { projectLatestWidgets } from "./widgetData";
import { syncPortfolioForUser } from "./portfolio";
import {
  homepageHeaders,
  verifyHomepageRequest,
} from "./lib/homepageTransport";
import {
  askStatuses,
  beginAsk,
  outcomeOfExisting,
  type AskOutcome,
  type BeginAskResult,
} from "./askClaude";

// Enough for a question plus the selected text, JSON-escaped.
const ASK_BODY_LIMIT = 32_768;

/**
 * Crash-recovery window for a homepage price sync. Keep this comfortably
 * longer than the action runtime so scheduler delay cannot permit overlap.
 * A finished run releases the lease immediately.
 */
const PRICE_SYNC_LEASE_MS = 30 * 60_000;

function interval() {
  return Math.max(
    60_000,
    Math.min(
      3600_000,
      Number(process.env.HOMEPAGE_EXPORT_INTERVAL_MS) || 600_000,
    ),
  );
}

async function contentHash(envelope: TaskyExport) {
  const content = JSON.stringify({
    timezone: envelope.timezone,
    payload: envelope.payload,
    widgets: envelope.widgets?.map((widget) => ({
      ...widget,
      collectedAt: null,
    })),
    portfolio: envelope.portfolio && {
      ...envelope.portfolio,
      sourceDataAt: null,
      collectedAt: null,
    },
  });
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function postToHomepage(path: string, body: string) {
  const home = new URL(process.env.HOMEPAGE_ORIGIN!);
  if (home.protocol !== "https:" || home.origin !== process.env.HOMEPAGE_ORIGIN)
    throw new Error("Invalid homepage origin");
  const response = await fetch(`${home.origin}${path}`, {
    method: "POST",
    redirect: "error",
    headers: await homepageHeaders(
      process.env.HOMEPAGE_INGESTION_SECRET!,
      path,
      body,
    ),
    body,
    signal: AbortSignal.timeout(20_000),
  });
  await response.body?.cancel();
  return response;
}

export const enroll = internalMutation({
  args: { userId: v.string(), timezone: v.string() },
  handler: async (ctx, args) => {
    identitySchema.parse(args.userId);
    timezoneSchema.parse(args.timezone);
    const user = await authComponent.getAnyUserById(ctx, args.userId);
    if (!user) throw new Error("Unknown homepage user");
    const ids = (process.env.HOMEPAGE_ALLOWED_USER_IDS ?? "")
      .split(",")
      .map((value: string) => value.trim());
    const emails = (process.env.HOMEPAGE_ALLOWED_EMAILS ?? "")
      .toLowerCase()
      .split(",")
      .map((value: string) => value.trim())
      .filter(Boolean);
    if (
      !ids.includes(args.userId) &&
      !(user.emailVerified && emails.includes(user.email.toLowerCase()))
    )
      throw new Error("Homepage enrollment is not allowed");
    const existing = await ctx.db
      .query("homepageEnrollments")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .unique();
    if (existing) return { enrolled: true };
    const id = await ctx.db.insert("homepageEnrollments", {
      ...args,
      enabled: true,
      revision: 0,
      attempt: 0,
      nextRunAt: Date.now(),
    });
    await ctx.scheduler.runAfter(0, internal.homepage.prepare, { id });
    return { enrolled: true };
  },
});

export const prepare = internalAction({
  args: { id: v.id("homepageEnrollments") },
  handler: async (ctx, { id }) => {
    const row = await ctx.runQuery(internal.homepage.pending, { id });
    if (!row?.enabled || row.nextRunAt > Date.now()) return;
    // A payload already frozen only has to be delivered again.
    if (row.pendingBody) {
      await ctx.runMutation(internal.homepage.freeze, { id });
      return;
    }
    const portfolioSnapshot = JSON.stringify(
          await collectHomepagePortfolio(
            ctx,
            row.userId,
            (await ctx.runQuery(internal.homepage.previousPortfolio, { id })) ??
              undefined,
          ),
        );
    // Read last, so the slower portfolio collection does not age it.
    const { timezone } = row;
    const now = Date.now();
    const source: HomepageSource = await ctx.runQuery(
      internal.homepage.source,
      {
        userId: row.userId,
        timezone,
        dayStart: calendar(now, timezone).day.startAt,
      },
    );
    await ctx.runMutation(internal.homepage.freeze, {
      id,
      portfolioSnapshot,
      tasky: {
        timezone,
        payload: JSON.stringify(projectHomepage(source, timezone, now)),
      },
    });
  },
});

export const requestExport = internalMutation({
  args: { userId: v.string() },
  returns: v.object({
    scheduled: v.boolean(),
    queued: v.boolean(),
  }),
  handler: async (ctx, { userId }) => {
    const row = await ctx.db
      .query("homepageEnrollments")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    if (!row?.enabled) throw new Error("Not enrolled");
    if (row.pendingBody) {
      // Never replace an in-flight outbox payload. Queue a fresh snapshot for
      // immediately after that exact payload is acknowledged.
      await ctx.db.patch(row._id, { exportRequested: true });
      return { scheduled: false, queued: true };
    }
    await ctx.db.patch(row._id, {
      nextRunAt: Date.now(),
      exportRequested: undefined,
    });
    await ctx.scheduler.runAfter(0, internal.homepage.prepare, { id: row._id });
    return { scheduled: true, queued: false };
  },
});

async function savedPortfolio(
  ctx: QueryCtx | MutationCtx,
  id: Id<"homepageEnrollments">,
) {
  return await ctx.db
    .query("homepagePortfolioSnapshots")
    .withIndex("by_enrollment", (q) => q.eq("enrollmentId", id))
    .unique();
}

/** The portfolio module as last exported. */
export const previousPortfolio = internalQuery({
  args: { id: v.id("homepageEnrollments") },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { id }) =>
    (await savedPortfolio(ctx, id))?.snapshot ??
    (await ctx.db.get(id))?.portfolioSnapshot ??
    null,
});

/**
 * What an export says about tasks, signals and scorecards. This is a query,
 * apart from `freeze`, because only queries are cached: most runs find nothing
 * changed and need no database reads for it.
 */
export const source = internalQuery({
  args: { userId: v.string(), timezone: v.string(), dayStart: v.number() },
  handler: (ctx, args): Promise<HomepageSource> =>
    readHomepageSource(ctx, args.userId, args.timezone, args.dayStart),
});

export const freeze = internalMutation({
  args: {
    id: v.id("homepageEnrollments"),
    portfolioSnapshot: v.optional(v.string()),
    tasky: v.optional(v.object({ timezone: v.string(), payload: v.string() })),
  },
  handler: async (ctx, { id, portfolioSnapshot, tasky }) => {
    const row = await ctx.db.get(id);
    if (!row?.enabled || row.nextRunAt > Date.now()) return;
    if (!row.pendingBody) {
      const now = Date.now();
      // Read here only if the caller's projection is missing or was made for a
      // timezone the user has since left.
      const payload =
        tasky?.timezone === row.timezone
          ? JSON.parse(tasky.payload)
          : projectHomepage(
              await readHomepageSource(
                ctx,
                row.userId,
                row.timezone,
                calendar(now, row.timezone).day.startAt,
              ),
              row.timezone,
              now,
            );
      const widgets = await projectLatestWidgets(ctx, row.userId, now);
      const sourceRevision = row.revision + 1;
      const exportId = `${row.userId}-${sourceRevision}`;
      const envelope = exportSchema.parse({
        schemaVersion: 1,
        userId: row.userId,
        timezone: row.timezone,
        exportId,
        sourceRevision,
        exportedAt: now,
        payload,
        ...(widgets.length > 0 ? { widgets } : {}),
        ...(portfolioSnapshot
          ? { portfolio: JSON.parse(portfolioSnapshot) }
          : {}),
      });
      const hash = await contentHash(envelope);
      // A failed portfolio collection re-sends cached data with its old
      // timestamps, which a confirmation would wrongly refresh.
      if (hash === row.deliveredHash && !envelope.portfolio?.error) {
        await ctx.db.patch(id, { nextRunAt: now + interval() });
        await ctx.scheduler.runAfter(0, internal.homepage.confirm, {
          id,
          sourceRevision: row.revision,
          body: JSON.stringify(
            confirmationSchema.parse({
              schemaVersion: 1,
              userId: row.userId,
              timezone: row.timezone,
              sourceRevision: row.revision,
              confirmedAt: now,
            }),
          ),
        });
        await ctx.scheduler.runAfter(interval(), internal.homepage.prepare, {
          id,
        });
        return;
      }
      const body = JSON.stringify(envelope);
      if (new TextEncoder().encode(body).length > LIMITS.bytes)
        throw new Error("Homepage export exceeds limit");
      await ctx.db.patch(id, {
        pendingBody: body,
        pendingExportId: exportId,
        pendingHash: hash,
        revision: sourceRevision,
        attempt: 0,
        portfolioSnapshot: undefined,
      });
      if (portfolioSnapshot) {
        const saved = await savedPortfolio(ctx, id);
        if (saved) {
          await ctx.db.patch(saved._id, { snapshot: portfolioSnapshot });
        } else {
          await ctx.db.insert("homepagePortfolioSnapshots", {
            enrollmentId: id,
            snapshot: portfolioSnapshot,
          });
        }
      }
    }
    // A lease prevents the cron from double-dispatching while an action is running.
    await ctx.db.patch(id, { nextRunAt: Date.now() + 5 * 60_000 });
    await ctx.scheduler.runAfter(0, internal.homepage.deliver, { id });
  },
});
// Every export schedules the next one itself. This only recovers runs that
// were lost, so it leaves a run that is due but still collecting alone rather
// than starting the same work twice.
const DISPATCH_GRACE_MS = 3 * 60_000;
export const dispatch = internalMutation({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("homepageEnrollments")
      .withIndex("by_enabled_next_run", (q) =>
        q.eq("enabled", true).lte("nextRunAt", Date.now() - DISPATCH_GRACE_MS),
      )
      .take(25);
    for (const row of rows)
      await ctx.scheduler.runAfter(0, internal.homepage.prepare, {
        id: row._id,
      });
  },
});
export const pending = internalQuery({
  args: { id: v.id("homepageEnrollments") },
  handler: (ctx, { id }) => ctx.db.get(id),
});
export const deliveryResult = internalMutation({
  args: {
    id: v.id("homepageEnrollments"),
    exportId: v.string(),
    ok: v.boolean(),
    permanent: v.boolean(),
    revisionConflict: v.boolean(),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.id);
    if (!row || row.pendingExportId !== args.exportId) return;
    const attempt = row.attempt + 1;
    const retryWithFreshRevision = !args.ok && args.revisionConflict;
    const runQueuedExport = args.ok && row.exportRequested === true;
    const delay = retryWithFreshRevision
      ? Math.min(60_000, 1000 * 2 ** Math.min(row.attempt, 6))
      : args.ok
        ? runQueuedExport
          ? 0
          : interval()
        : args.permanent
          ? 3600_000
          : Math.min(900_000, 10_000 * 2 ** Math.min(attempt, 7));
    await ctx.db.patch(row._id, {
      nextRunAt: Date.now() + delay,
      attempt: args.ok ? 0 : attempt,
      lastError: args.ok
        ? undefined
        : retryWithFreshRevision
          ? "revision_conflict"
          : args.permanent
            ? "configuration"
            : "delivery_failed",
      ...(args.ok || retryWithFreshRevision
        ? {
            pendingBody: undefined,
            pendingExportId: undefined,
            pendingHash: undefined,
            deliveredHash: args.ok ? row.pendingHash : undefined,
            exportRequested: undefined,
          }
        : {}),
      ...(args.ok ? { lastSuccessAt: Date.now() } : {}),
    });
    await ctx.scheduler.runAfter(delay, internal.homepage.prepare, {
      id: row._id,
    });
  },
});
export const deliver = internalAction({
  args: { id: v.id("homepageEnrollments") },
  handler: async (ctx, { id }) => {
    const row = await ctx.runQuery(internal.homepage.pending, { id });
    if (!row?.enabled || !row.pendingBody || !row.pendingExportId) return;
    let ok = false;
    let permanent = false;
    let revisionConflict = false;
    try {
      const response = await postToHomepage("/internal/tasky", row.pendingBody);
      ok = response.ok;
      revisionConflict = response.status === 409;
      permanent =
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 429;
    } catch {
      /* Record a coarse code only; never log source data or credentials. */
    }
    await ctx.runMutation(internal.homepage.deliveryResult, {
      id,
      exportId: row.pendingExportId,
      ok,
      permanent,
      revisionConflict,
    });
  },
});
export const confirm = internalAction({
  args: {
    id: v.id("homepageEnrollments"),
    sourceRevision: v.number(),
    body: v.string(),
  },
  handler: async (ctx, { id, sourceRevision, body }) => {
    let ok = false;
    try {
      ok = (await postToHomepage("/internal/tasky/confirm", body)).ok;
    } catch {
      /* Never log source data or credentials. */
    }
    if (!ok)
      await ctx.runMutation(internal.homepage.confirmFailed, {
        id,
        sourceRevision,
      });
  },
});
export const confirmFailed = internalMutation({
  args: { id: v.id("homepageEnrollments"), sourceRevision: v.number() },
  handler: async (ctx, { id, sourceRevision }) => {
    const row = await ctx.db.get(id);
    if (!row?.enabled || row.revision !== sourceRevision || row.pendingBody)
      return;
    // A full export re-establishes the homepage's copy or enters the normal
    // delivery backoff.
    await ctx.db.patch(id, { deliveredHash: undefined, nextRunAt: Date.now() });
    await ctx.scheduler.runAfter(0, internal.homepage.prepare, { id });
  },
});

async function enrolledHomepageUser(
  ctx: QueryCtx | MutationCtx,
  userId: string,
) {
  identitySchema.parse(userId);
  return await ctx.db
    .query("homepageEnrollments")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
}

export const beginPriceSync = internalMutation({
  args: { userId: v.string() },
  returns: v.object({ started: v.boolean() }),
  handler: async (ctx, { userId }) => {
    const row = await enrolledHomepageUser(ctx, userId);
    if (!row?.enabled) throw new Error("Not enrolled");
    const now = Date.now();
    if (
      row.priceSyncStartedAt !== undefined &&
      now - row.priceSyncStartedAt < PRICE_SYNC_LEASE_MS
    ) {
      return { started: false };
    }
    await ctx.db.patch(row._id, { priceSyncStartedAt: now });
    await ctx.scheduler.runAfter(0, internal.homepage.runPriceSync, {
      userId,
      startedAt: now,
    });
    return { started: true };
  },
});

/** Records a homepage "Ask Claude" question for an enrolled user. */
export const beginHomepageAsk = internalMutation({
  args: {
    userId: v.string(),
    question: v.string(),
    contextLabel: v.optional(v.string()),
    contextText: v.optional(v.string()),
    clientKey: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<BeginAskResult> => {
    const row = await enrolledHomepageUser(ctx, args.userId);
    if (!row?.enabled) throw new Error("Not enrolled");
    return await beginAsk(ctx, { ...args, source: "homepage" });
  },
});

export const homepageAskStatus = internalQuery({
  args: { userId: v.string(), askIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const row = await enrolledHomepageUser(ctx, args.userId);
    if (!row?.enabled) throw new Error("Not enrolled");
    return await askStatuses(ctx, args.userId, args.askIds);
  },
});

export const priceSyncOwned = internalQuery({
  args: { userId: v.string(), startedAt: v.number() },
  returns: v.boolean(),
  handler: async (ctx, { userId, startedAt }) => {
    const row = await enrolledHomepageUser(ctx, userId);
    return row?.enabled === true && row.priceSyncStartedAt === startedAt;
  },
});

export const releasePriceSync = internalMutation({
  args: { userId: v.string(), startedAt: v.number() },
  returns: v.null(),
  handler: async (ctx, { userId, startedAt }) => {
    const row = await enrolledHomepageUser(ctx, userId);
    if (row?.priceSyncStartedAt === startedAt) {
      await ctx.db.patch(row._id, { priceSyncStartedAt: undefined });
    }
    return null;
  },
});

export const runPriceSync = internalAction({
  args: { userId: v.string(), startedAt: v.number() },
  returns: v.null(),
  handler: async (ctx, { userId, startedAt }) => {
    let succeeded = false;
    try {
      succeeded = (await syncPortfolioForUser(ctx, userId)).success;
      if (succeeded) {
        const owned = await ctx.runQuery(internal.homepage.priceSyncOwned, {
          userId,
          startedAt,
        });
        if (owned) {
          await ctx.runMutation(internal.homepage.requestExport, { userId });
        }
      }
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: "homepage_price_sync_failed",
          error: error instanceof Error ? error.name : "UnknownError",
        }),
      );
    } finally {
      await ctx.runMutation(internal.homepage.releasePriceSync, {
        userId,
        startedAt,
      });
    }
    return null;
  },
});

/** Only the homepage Worker can call these routes. Requests are HMAC-signed
 * with the provisioning secret and scoped to an enrolled user id. */
export async function handleHomepageService(
  ctx: Pick<ActionCtx, "runQuery" | "runMutation" | "runAction">,
  request: Request,
) {
  const headers = {
    "cache-control": "private, no-store",
    "content-type": "application/json",
  };
  try {
    const path = new URL(request.url).pathname;
    const limit = path === "/api/homepage/ask" ? ASK_BODY_LIMIT : 2048;
    if (Number(request.headers.get("content-length") || 0) > limit)
      return new Response("{}", { status: 413, headers });
    const reader = request.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader)
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel();
          return new Response("{}", { status: 413, headers });
        }
        chunks.push(value);
      }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const body = new TextDecoder().decode(bytes);
    if (
      !(await verifyHomepageRequest(
        request,
        body,
        process.env.HOMEPAGE_PROVISIONING_SECRET!,
      ))
    )
      return new Response("{}", { status: 401, headers });
    const input = JSON.parse(body);
    const userId = identitySchema.parse(input.userId);
    if (path === "/api/homepage/enroll") {
      const timezone = timezoneSchema.parse(input.timezone);
      const result = await ctx.runMutation(internal.homepage.enroll, {
        userId,
        timezone,
      });
      return new Response(JSON.stringify(result), { headers });
    }
    if (path === "/api/homepage/sync-prices") {
      const result = await ctx.runMutation(internal.homepage.beginPriceSync, {
        userId,
      });
      return new Response(JSON.stringify(result), { headers });
    }
    if (path === "/api/homepage/ask") {
      const text = (value: unknown) =>
        typeof value === "string" ? value : undefined;
      const begun: BeginAskResult = await ctx.runMutation(
        internal.homepage.beginHomepageAsk,
        {
          userId,
          question: String(input.question ?? ""),
          contextLabel: text(input.contextLabel),
          contextText: text(input.contextText),
          clientKey: text(input.clientKey),
        },
      );
      // The fire runs here rather than on the scheduler so the homepage gets
      // the session link in this response and never has to poll for it.
      const outcome: AskOutcome =
        begun.status === "created"
          ? await ctx.runAction(internal.askClaude.fire, { askId: begun.askId })
          : begun.status === "existing"
            ? outcomeOfExisting(begun)
            : begun;
      return new Response(JSON.stringify(outcome), { headers });
    }
    if (path === "/api/homepage/ask-status") {
      const askIds = Array.isArray(input.askIds)
        ? input.askIds.filter((id: unknown) => typeof id === "string")
        : [];
      const result = await ctx.runQuery(internal.homepage.homepageAskStatus, {
        userId,
        askIds,
      });
      return new Response(JSON.stringify(result), { headers });
    }
    return new Response("{}", { status: 404, headers });
  } catch {
    return new Response('{"error":"Homepage service request failed"}', {
      status: 400,
      headers,
    });
  }
}

export const service = httpAction(async (ctx, request) => {
  return await handleHomepageService(ctx, request);
});
