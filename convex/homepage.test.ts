import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vitest";
import schema from "./schema";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { modules } from "./test.setup";
import { projectHomepage, readHomepageSource } from "./lib/homepageProjection";
import { homepageHeaders } from "./lib/homepageTransport";
import { handleHomepageService } from "./homepage";
import { calendar } from "../packages/home-feed/src/index";

afterEach(() => vi.unstubAllEnvs());

async function project(
  ctx: Pick<QueryCtx, "db">,
  userId: string,
  timezone: string,
  now: number,
) {
  const dayStart = calendar(now, timezone).day.startAt;
  return projectHomepage(
    await readHomepageSource(ctx, userId, timezone, dayStart),
    timezone,
    now,
  );
}

describe("homepage projection and durable outbox", () => {
  it("exports only the requested user's counts and today's task details", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      const tag = await ctx.db.insert("tags", {
        userId: "b",
        name: "Private B label",
        parentId: null,
      });
      const ownTag = await ctx.db.insert("tags", {
        userId: "a",
        name: "Health",
        parentId: null,
      });
      await ctx.db.insert("signals", {
        userId: "a",
        name: "Run",
        tagIds: [ownTag, tag],
        model: {
          kind: "activity",
          target: { type: "recency", dueAfterMs: 86400_000 },
          lastOccurredAt: 0,
        },
        createdAt: 0,
        updatedAt: 0,
      });
      await ctx.db.insert("tasks", {
        userId: "a",
        content: "Today",
        tagIds: [tag],
        status: "not_started",
        priority: "urgent",
        dueDate: "2026-09-15",
      });
      await ctx.db.insert("tasks", {
        userId: "a",
        content: "Overdue",
        tagIds: [],
        status: "blocked",
        priority: "low",
        dueDate: "2026-09-14",
      });
      await ctx.db.insert("tasks", {
        userId: "a",
        content: "Closed secret",
        tagIds: [],
        status: "closed",
        priority: "urgent",
      });
      await ctx.db.insert("tasks", {
        userId: "b",
        content: "Private B task",
        tagIds: [],
        status: "in_progress",
        priority: "urgent",
      });
      await ctx.db.insert("captures", {
        userId: "a",
        text: "Inbox",
        completed: false,
      });
      await ctx.db.insert("captures", {
        userId: "b",
        text: "Private B capture",
        completed: false,
      });
    });
    const result = await t.run((ctx) =>
      project(ctx, "a", "America/New_York", Date.parse("2026-09-16T02:00:00Z")),
    );
    expect(result.tasks).toMatchObject([
      {
        title: "Today",
        status: "not_started",
        priority: "urgent",
        dueDate: "2026-09-15",
        due: "today",
        labels: [],
      },
    ]);
    expect(result.captures).toEqual([]);
    expect(result.signals[0].labels).toEqual(["Health"]);
    expect(result.counts).toEqual({
      active: 2,
      overdue: 1,
      dueToday: 1,
      captures: 1,
    });
    expect(JSON.stringify(result)).not.toContain("Private B");
    expect(JSON.stringify(result)).not.toContain("Closed secret");
  });
  it("publishes successful empty exports and retains the exact envelope through retries", async () => {
    vi.stubEnv("HOMEPAGE_EXPORT_INTERVAL_MS", undefined);
    const t = convexTest(schema, modules);
    const id = await t.run((ctx) =>
      ctx.db.insert("homepageEnrollments", {
        userId: "a",
        timezone: "America/New_York",
        enabled: true,
        revision: 0,
        nextRunAt: 0,
        attempt: 0,
      }),
    );
    await t.mutation(internal.homepage.freeze, { id });
    const first = await t.query(internal.homepage.pending, { id });
    expect(JSON.parse(first!.pendingBody!).payload.tasks).toEqual([]);
    await t.mutation(internal.homepage.deliveryResult, {
      id,
      exportId: first!.pendingExportId!,
      ok: false,
      permanent: true,
      revisionConflict: false,
    });
    await t.run((ctx) => ctx.db.patch(id, { nextRunAt: 0 }));
    await t.mutation(internal.homepage.freeze, { id });
    const retry = await t.query(internal.homepage.pending, { id });
    expect(retry!.pendingBody).toBe(first!.pendingBody);
    expect(retry!.revision).toBe(1);
    expect(retry!.lastError).toBe("configuration");
    const deliveredAt = Date.now();
    await t.mutation(internal.homepage.deliveryResult, {
      id,
      exportId: first!.pendingExportId!,
      ok: true,
      permanent: false,
      revisionConflict: false,
    });
    const delivered = await t.query(internal.homepage.pending, { id });
    expect(delivered!.nextRunAt).toBeGreaterThanOrEqual(deliveredAt + 600_000);
    expect(delivered!.nextRunAt).toBeLessThanOrEqual(Date.now() + 600_000);
    // A routine recovery tick must not prepare another export before it is due.
    await t.mutation(internal.homepage.freeze, { id });
    const waiting = await t.query(internal.homepage.pending, { id });
    expect(waiting!.revision).toBe(1);
    expect(waiting!.pendingBody).toBeUndefined();
    await t.run(async (ctx) => {
      await ctx.db.patch(id, { nextRunAt: 0 });
      await ctx.db.insert("tasks", {
        userId: "a",
        content: "New task",
        tagIds: [],
        status: "in_progress",
        priority: "high",
      });
    });
    await t.mutation(internal.homepage.freeze, { id });
    const next = await t.query(internal.homepage.pending, { id });
    expect(next!.revision).toBe(2);
    expect(JSON.parse(next!.pendingBody!).payload.counts.active).toBe(1);
    // A delayed completion for an old delivery cannot clear the new export.
    await t.mutation(internal.homepage.deliveryResult, {
      id,
      exportId: first!.pendingExportId!,
      ok: true,
      permanent: false,
      revisionConflict: false,
    });
    expect(
      (await t.query(internal.homepage.pending, { id }))!.pendingExportId,
    ).toBe(next!.pendingExportId);
  });
  it("confirms unchanged content instead of re-sending the export", async () => {
    vi.stubEnv("HOMEPAGE_EXPORT_INTERVAL_MS", undefined);
    const t = convexTest(schema, modules);
    const id = await t.run((ctx) =>
      ctx.db.insert("homepageEnrollments", {
        userId: "a",
        timezone: "America/New_York",
        enabled: true,
        revision: 0,
        nextRunAt: 0,
        attempt: 0,
      }),
    );
    await t.mutation(internal.homepage.freeze, { id });
    const first = await t.query(internal.homepage.pending, { id });
    await t.mutation(internal.homepage.deliveryResult, {
      id,
      exportId: first!.pendingExportId!,
      ok: true,
      permanent: false,
      revisionConflict: false,
    });
    const delivered = await t.query(internal.homepage.pending, { id });
    expect(delivered!.deliveredHash).toBe(first!.pendingHash);
    expect(delivered!.pendingHash).toBeUndefined();

    await t.run((ctx) => ctx.db.patch(id, { nextRunAt: 0 }));
    const confirmedAt = Date.now();
    await t.mutation(internal.homepage.freeze, { id });
    const confirmed = await t.query(internal.homepage.pending, { id });
    expect(confirmed!.revision).toBe(1);
    expect(confirmed!.pendingBody).toBeUndefined();
    expect(confirmed!.nextRunAt).toBeGreaterThanOrEqual(confirmedAt + 600_000);

    // A stale failure for an older revision is ignored.
    await t.mutation(internal.homepage.confirmFailed, { id, sourceRevision: 0 });
    expect((await t.query(internal.homepage.pending, { id }))!.deliveredHash).toBe(
      first!.pendingHash,
    );
    await t.mutation(internal.homepage.confirmFailed, { id, sourceRevision: 1 });
    const fallback = await t.query(internal.homepage.pending, { id });
    expect(fallback!.deliveredHash).toBeUndefined();
    expect(fallback!.nextRunAt).toBeLessThanOrEqual(Date.now());
    await t.mutation(internal.homepage.freeze, { id });
    const resent = await t.query(internal.homepage.pending, { id });
    expect(resent!.revision).toBe(2);
    expect(resent!.pendingHash).toBe(first!.pendingHash);
  });
  it("re-sends instead of confirming a failed portfolio collection", async () => {
    const t = convexTest(schema, modules);
    const id = await t.run((ctx) =>
      ctx.db.insert("homepageEnrollments", {
        userId: "a",
        timezone: "America/New_York",
        enabled: true,
        revision: 0,
        nextRunAt: 0,
        attempt: 0,
      }),
    );
    const portfolioSnapshot = JSON.stringify({
      id: "portfolio",
      schemaVersion: 1,
      scope: "user",
      sourceDataAt: null,
      collectedAt: null,
      freshForMs: 900_000,
      maxAgeMs: 3600_000,
      status: "unavailable",
      error: "collection_failed",
      payload: null,
    });
    for (const revision of [1, 2]) {
      await t.run((ctx) => ctx.db.patch(id, { nextRunAt: 0 }));
      await t.mutation(internal.homepage.freeze, { id, portfolioSnapshot });
      const row = await t.query(internal.homepage.pending, { id });
      expect(row!.revision).toBe(revision);
      await t.mutation(internal.homepage.deliveryResult, {
        id,
        exportId: row!.pendingExportId!,
        ok: true,
        permanent: false,
        revisionConflict: false,
      });
    }
  });
  it("abandons a conflicted envelope and advances to a fresh revision", async () => {
    const t = convexTest(schema, modules);
    const id = await t.run((ctx) =>
      ctx.db.insert("homepageEnrollments", {
        userId: "a",
        timezone: "America/New_York",
        enabled: true,
        revision: 1,
        nextRunAt: 0,
        attempt: 0,
        pendingBody: "conflicted-envelope",
        pendingExportId: "a-1",
        lastSuccessAt: 123,
        exportRequested: true,
      }),
    );

    const conflictAt = Date.now();
    await t.mutation(internal.homepage.deliveryResult, {
      id,
      exportId: "a-1",
      ok: false,
      permanent: true,
      revisionConflict: true,
    });
    const recovering = await t.query(internal.homepage.pending, { id });
    expect(recovering).toMatchObject({
      revision: 1,
      attempt: 1,
      lastError: "revision_conflict",
      lastSuccessAt: 123,
    });
    expect(recovering!.pendingBody).toBeUndefined();
    expect(recovering!.pendingExportId).toBeUndefined();
    expect(recovering!.exportRequested).toBeUndefined();
    expect(recovering!.nextRunAt).toBeGreaterThanOrEqual(conflictAt + 1000);
    expect(recovering!.nextRunAt).toBeLessThanOrEqual(Date.now() + 1000);

    await t.run((ctx) => ctx.db.patch(id, { nextRunAt: 0 }));
    await t.mutation(internal.homepage.freeze, { id });
    const fresh = await t.query(internal.homepage.pending, { id });
    expect(fresh!.revision).toBe(2);
    expect(fresh!.pendingExportId).toBe("a-2");
    expect(fresh!.pendingBody).not.toBe("conflicted-envelope");
  });
  it("bounds output text and reads", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      for (let i = 0; i < 205; i++)
        await ctx.db.insert("tasks", {
          userId: "a",
          content: "x".repeat(300),
          tagIds: [],
          status: "not_started",
          priority: "high",
        });
      await ctx.db.insert("homepageEnrollments", {
        userId: "a",
        timezone: "UTC",
        enabled: true,
        revision: 0,
        nextRunAt: 0,
        attempt: 0,
      });
    });
    const result = await t.run((ctx) =>
      project(ctx, "a", "UTC", Date.now()),
    );
    expect(result.truncated).toBe(true);
    expect(result.tasks).toEqual([]);
    expect(result.counts.active).toBe(200);
  });
  it("exports only due signals and skips Weight", async () => {
    const t = convexTest(schema, modules);
    const now = Date.parse("2026-09-16T02:00:00Z");
    await t.run(async (ctx) => {
      for (const [userId, name, lastOccurredAt, dueAfterMs] of [
        ["a", "Due signal", now - 2 * 86400_000, 86400_000],
        ["a", "Soon signal", now - 12 * 3600_000, 86400_000],
        ["a", "Weight", now - 2 * 86400_000, 86400_000],
        ["b", "Private B signal", now - 2 * 86400_000, 86400_000],
      ] as const) {
        await ctx.db.insert("signals", {
          userId,
          name,
          tagIds: [],
          model: {
            kind: "activity",
            target: { type: "recency", dueAfterMs },
            lastOccurredAt,
          },
          createdAt: now,
          updatedAt: now,
        });
      }
    });
    const result = await t.run((ctx) =>
      project(ctx, "a", "America/New_York", now),
    );
    expect(result.signals.map((signal) => signal.name)).toEqual(["Due signal"]);
  });
  it("uses the shared soon window for scorecard progress", async () => {
    const t = convexTest(schema, modules);
    const now = Date.parse("2026-10-15T12:00:00Z");
    await t.run(async (ctx) => {
      const members: Array<{
        type: "signal";
        signalId: Id<"signals">;
        role: "required";
      }> = [];
      for (const [name, model] of [
        [
          "Soon inventory",
          {
            kind: "inventory" as const,
            unit: "Pills",
            threshold: { value: 14, comparison: "atOrBelow" as const },
            flow: { amount: -1, everyDays: 1 },
            confirmedQuantity: 20,
            confirmedAt: now,
            nextFlowAt: now + 86400_000,
          },
        ],
        ...["Inventory 2", "Inventory 3", "Inventory 4"].map(
          (name) =>
            [
              name,
              {
                kind: "inventory" as const,
                unit: "Pills",
                threshold: { value: 7, comparison: "atOrBelow" as const },
                confirmedQuantity: 30,
                confirmedAt: now,
              },
            ] as const,
        ),
      ] as const) {
        const signalId = await ctx.db.insert("signals", {
          userId: "a",
          name,
          tagIds: [],
          model,
          createdAt: now,
          updatedAt: now,
        });
        members.push({
          type: "signal" as const,
          signalId,
          role: "required" as const,
        });
      }
      await ctx.db.insert("scorecards", {
        userId: "a",
        name: "Prescriptions",
        tagIds: [],
        members,
        optionalQuota: 0,
        createdAt: now,
        updatedAt: now,
      });
    });

    const result = await t.run((ctx) =>
      project(ctx, "a", "America/New_York", now),
    );

    expect(result.scorecards).toEqual([
      expect.objectContaining({
        name: "Prescriptions",
        ratio: 0.75,
        isComplete: false,
      }),
    ]);
  });
  it("exports distinct activity signals completed yesterday in the user's timezone", async () => {
    const t = convexTest(schema, modules);
    const now = Date.parse("2026-09-16T14:00:00Z");
    await t.run(async (ctx) => {
      const tagId = await ctx.db.insert("tags", {
        userId: "a",
        name: "Health",
        parentId: null,
      });
      const completedId = await ctx.db.insert("signals", {
        userId: "a",
        name: "Run",
        tagIds: [tagId],
        model: { kind: "activity", lastOccurredAt: now },
        createdAt: now,
        updatedAt: now,
      });
      const todayId = await ctx.db.insert("signals", {
        userId: "a",
        name: "Walk",
        tagIds: [],
        model: { kind: "activity", lastOccurredAt: now },
        createdAt: now,
        updatedAt: now,
      });
      for (const [signalId, effectiveAt, idempotencyKey] of [
        [completedId, Date.parse("2026-09-15T16:00:00Z"), "run-1"],
        [completedId, Date.parse("2026-09-15T20:00:00Z"), "run-2"],
        [todayId, Date.parse("2026-09-16T16:00:00Z"), "walk-1"],
      ] as const) {
        await ctx.db.insert("signalEntries", {
          userId: "a",
          signalId,
          effectiveAt,
          recordedAt: effectiveAt,
          source: "mobile",
          idempotencyKey,
          operation: { type: "activity.occurred" },
        });
      }
    });

    const result = await t.run((ctx) =>
      project(ctx, "a", "America/New_York", now),
    );

    expect(result.doneYesterday).toEqual([
      expect.objectContaining({ name: "Run", labels: ["Health"] }),
    ]);
  });
  it("reads the same source all day and still tracks deadlines by the hour", async () => {
    const t = convexTest(schema, modules);
    const timezone = "America/New_York";
    const morning = Date.parse("2026-09-16T12:00:00Z");
    const night = Date.parse("2026-09-17T03:30:00Z");
    await t.run(async (ctx) => {
      const base = { userId: "a", tagIds: [], createdAt: 0, updatedAt: 0 };
      await ctx.db.insert("signals", {
        ...base,
        name: "Stretch",
        model: {
          kind: "activity",
          target: { type: "recency", dueAfterMs: 12 * 3600_000 },
          lastOccurredAt: morning,
        },
      });
      const daily = await ctx.db.insert("signals", {
        ...base,
        name: "Read",
        model: {
          kind: "activity",
          target: { type: "period", period: "day", targetCount: 2 },
        },
      });
      await ctx.db.insert("signalEntries", {
        userId: "a",
        signalId: daily,
        effectiveAt: morning,
        recordedAt: morning,
        source: "mobile",
        idempotencyKey: "read-1",
        operation: { type: "activity.occurred" },
      });
    });
    const args = (now: number) => ({
      userId: "a",
      timezone,
      dayStart: calendar(now, timezone).day.startAt,
    });
    expect(args(night)).toEqual(args(morning));
    const source = await t.query(internal.homepage.source, args(morning));
    const names = (now: number) =>
      projectHomepage(source, timezone, now).signals.map(({ name }) => name);
    expect(names(morning)).not.toContain("Stretch");
    expect(names(night)).toContain("Stretch");
    expect(source.signals[1].progress?.completedCount).toBe(1);
  });
  it("prepares an export from the cached source and confirms it when unchanged", async () => {
    const t = convexTest(schema, modules);
    const id = await t.run(async (ctx) => {
      await ctx.db.insert("tasks", {
        userId: "a",
        content: "Task",
        tagIds: [],
        status: "not_started",
        priority: "high",
      });
      return await ctx.db.insert("homepageEnrollments", {
        userId: "a",
        timezone: "UTC",
        enabled: true,
        revision: 0,
        nextRunAt: 0,
        attempt: 0,
      });
    });
    await t.action(internal.homepage.prepare, { id });
    const first = await t.query(internal.homepage.pending, { id });
    expect(JSON.parse(first!.pendingBody!).payload.counts.active).toBe(1);
    await t.mutation(internal.homepage.deliveryResult, {
      id,
      exportId: first!.pendingExportId!,
      ok: true,
      permanent: false,
      revisionConflict: false,
    });
    await t.run((ctx) => ctx.db.patch(id, { nextRunAt: 0 }));
    await t.action(internal.homepage.prepare, { id });
    const unchanged = await t.query(internal.homepage.pending, { id });
    expect(unchanged!.revision).toBe(1);
    expect(unchanged!.pendingBody).toBeUndefined();
    expect(unchanged!.nextRunAt).toBeGreaterThan(Date.now());
  });
  it("re-reads when the timezone changed after the projection", async () => {
    const t = convexTest(schema, modules);
    const id = await t.run((ctx) =>
      ctx.db.insert("homepageEnrollments", {
        userId: "a",
        timezone: "UTC",
        enabled: true,
        revision: 0,
        nextRunAt: 0,
        attempt: 0,
      }),
    );
    await t.mutation(internal.homepage.freeze, {
      id,
      tasky: { timezone: "Asia/Tokyo", payload: "{}" },
    });
    const row = await t.query(internal.homepage.pending, { id });
    expect(JSON.parse(row!.pendingBody!).payload.localDate).toBe(
      calendar(Date.now(), "UTC").localDate,
    );
  });
  it("leaves a run that has only just come due to its own schedule", async () => {
    vi.useFakeTimers();
    try {
      const t = convexTest(schema, modules);
      const now = Date.now();
      await t.run(async (ctx) => {
        for (const [userId, late] of [
          ["a", 60_000],
          ["b", 10 * 60_000],
        ] as const)
          await ctx.db.insert("homepageEnrollments", {
            userId,
            timezone: "UTC",
            enabled: true,
            revision: 0,
            nextRunAt: now - late,
            attempt: 0,
          });
      });
      await t.mutation(internal.homepage.dispatch, {});
      const scheduled = await t.run((ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      );
      expect(scheduled).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("uses local calendar boundaries across daylight-saving changes", () => {
    const spring = calendar(
      Date.parse("2026-03-08T15:00:00Z"),
      "America/New_York",
    );
    const fall = calendar(
      Date.parse("2026-11-01T15:00:00Z"),
      "America/New_York",
    );
    expect(spring.day.endAt - spring.day.startAt).toBe(23 * 3600_000);
    expect(fall.day.endAt - fall.day.startAt).toBe(25 * 3600_000);
    expect(spring.localDate).toBe("2026-03-08");
  });
  it("keeps exporting when a legacy task has an invalid calendar date", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      for (const dueDate of ["next Friday", "2026-02-30"])
        await ctx.db.insert("tasks", {
          userId: "a",
          content: "Legacy task",
          tagIds: [],
          status: "not_started",
          priority: "high",
          dueDate,
        });
    });
    const result = await t.run((ctx) =>
      project(ctx, "a", "UTC", Date.now()),
    );
    expect(result.tasks).toEqual([]);
    expect(result.counts.active).toBe(2);
    expect(result.counts.overdue).toBe(0);
  });
});

const provisionSecret = "fixture-provision-only-32-bytes-long-secret";
const syncPath = "/api/homepage/sync-prices";
type HomepageHarness = ReturnType<typeof convexTest>;

async function enrollHomepageUser(t: HomepageHarness, userId = "a") {
  return await t.run((ctx) =>
    ctx.db.insert("homepageEnrollments", {
      userId,
      timezone: "America/New_York",
      enabled: true,
      revision: 0,
      nextRunAt: 0,
      attempt: 0,
    }),
  );
}

async function postSync(
  t: HomepageHarness,
  body: string,
  secret = provisionSecret,
) {
  const headers = await homepageHeaders(secret, syncPath, body);
  return await t.action(async (ctx) => {
    const response = await handleHomepageService(
      ctx,
      new Request(`https://tasky.example.test${syncPath}`, {
        method: "POST",
        headers,
        body,
      }),
    );
    return { status: response.status, body: await response.text() };
  });
}

describe("homepage price sync route", () => {
  it("rejects a missing or mismatched provisioning signature", async () => {
    vi.stubEnv("HOMEPAGE_PROVISIONING_SECRET", provisionSecret);
    const t = convexTest(schema, modules);
    const id = await enrollHomepageUser(t);
    const body = JSON.stringify({ userId: "a" });
    const unsigned = await t.action(async (ctx) => {
      const response = await handleHomepageService(
        ctx,
        new Request(`https://tasky.example.test${syncPath}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      );
      return response.status;
    });
    expect(unsigned).toBe(401);
    const unenrolled = await postSync(t, JSON.stringify({ userId: "b" }));
    const headers = await homepageHeaders(provisionSecret, syncPath, body);
    const tampered = await t.action(async (ctx) => {
      const response = await handleHomepageService(
        ctx,
        new Request(`https://tasky.example.test${syncPath}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ userId: "b" }),
        }),
      );
      return response.status;
    });
    expect(unenrolled.status).toBe(400);
    expect(tampered).toBe(401);
    const untouched = await t.query(internal.homepage.pending, { id });
    expect(untouched!.priceSyncStartedAt).toBeUndefined();
    expect(untouched!.revision).toBe(0);
  });

  it("starts one sync for the signed enrolled user and ignores a held lease", async () => {
    vi.stubEnv("HOMEPAGE_PROVISIONING_SECRET", provisionSecret);
    const t = convexTest(schema, modules);
    const id = await enrollHomepageUser(t);
    const started = await postSync(t, JSON.stringify({ userId: "a" }));
    expect(started.status).toBe(200);
    expect(JSON.parse(started.body)).toEqual({ started: true });
    await t.finishAllScheduledFunctions(() => {});
    const finished = await t.query(internal.homepage.pending, { id });
    expect(finished!.priceSyncStartedAt).toBeUndefined();
    expect(finished!.revision).toBe(0);
    expect(finished!.pendingBody).toBeUndefined();

    const heldAt = Date.now();
    await t.run((ctx) => ctx.db.patch(id, { priceSyncStartedAt: heldAt }));
    const repeat = await postSync(t, JSON.stringify({ userId: "a" }));
    expect(repeat.status).toBe(200);
    expect(JSON.parse(repeat.body)).toEqual({ started: false });
    expect((await t.query(internal.homepage.pending, { id }))!.priceSyncStartedAt).toBe(
      heldAt,
    );
    await t.run((ctx) =>
      ctx.db.patch(id, { priceSyncStartedAt: Date.now() - 30 * 60_000 - 1 }),
    );
    const expired = await postSync(t, JSON.stringify({ userId: "a" }));
    expect(expired.status).toBe(200);
    expect(JSON.parse(expired.body)).toEqual({ started: true });
    await t.finishAllScheduledFunctions(() => {});
    expect((await t.query(internal.homepage.pending, { id }))!.revision).toBe(0);
  });

  it("releases the lease without exporting when price sync does not succeed", async () => {
    const t = convexTest(schema, modules);
    const id = await enrollHomepageUser(t);
    const startedAt = Date.now();
    await t.run((ctx) => ctx.db.patch(id, { priceSyncStartedAt: startedAt }));
    expect(
      await t.action(internal.homepage.runPriceSync, {
        userId: "a",
        startedAt,
      }),
    ).toBeNull();
    const row = await t.query(internal.homepage.pending, { id });
    expect(row!.priceSyncStartedAt).toBeUndefined();
    expect(row!.nextRunAt).toBe(0);
    expect(row!.revision).toBe(0);
  });
});
