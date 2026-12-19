// All tokens, IDs, questions and session links below are synthetic.
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";
import { modules } from "./test.setup";
import { ASK_LIMITS, askText, claudeSessionUrl } from "./askClaude";
import { handleHomepageService } from "./homepage";
import { homepageHeaders } from "./lib/homepageTransport";

// auth.ts reads these at import time, so they must be set before any import.
vi.hoisted(() => {
  process.env.CONVEX_SITE_URL = "https://example.convex.site";
  process.env.HOMEPAGE_OAUTH_CLIENT_ID = "homepage-test-client";
});

const provisionSecret = "fixture-provision-only-32-bytes-long-secret";
const askPath = "/api/homepage/ask";
const routineUrl = (id: string) =>
  `https://api.anthropic.com/v1/claude_code/routines/${id}/fire`;

beforeEach(() => {
  vi.stubEnv("API_KEYS_ENCRYPTION_SECRET", "test-encryption-secret");
  vi.stubEnv("HOMEPAGE_PROVISIONING_SECRET", provisionSecret);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

type T = ReturnType<typeof convexTest>;

async function setUp(t: T, userId: string, configured = true) {
  await t.run((ctx) =>
    ctx.db.insert("homepageEnrollments", {
      userId,
      timezone: "America/New_York",
      enabled: true,
      revision: 0,
      nextRunAt: 0,
      attempt: 0,
    }),
  );
  if (configured) {
    await t.mutation(internal.askClaude.saveConfigForUser, {
      userId,
      routine: routineUrl(`trig_01ROUTINE${userId.toUpperCase()}`),
      routineToken: `sk-ant-oat01-synthetic-${userId}`,
    });
  }
}

function stubFetch(respond: (index: number) => Response) {
  const calls: { url: string; authorization: string; text: string }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({
      url: String(url),
      authorization: new Headers(init.headers).get("authorization") ?? "",
      text: (JSON.parse(String(init.body)) as { text: string }).text,
    });
    return respond(calls.length - 1);
  });
  return calls;
}

const fired = (session = "session_01TEST") =>
  Response.json({
    type: "routine_fire",
    claude_code_session_url: `https://claude.ai/code/${session}`,
  });

async function postAsk(t: T, input: Record<string, unknown>) {
  const body = JSON.stringify(input);
  const headers = await homepageHeaders(provisionSecret, askPath, body);
  return await t.action(async (ctx) => {
    const response = await handleHomepageService(
      ctx,
      new Request(`https://tasky.example.test${askPath}`, {
        method: "POST",
        headers,
        body,
      }),
    );
    return { status: response.status, body: JSON.parse(await response.text()) };
  });
}

const asks = (t: T) => t.run((ctx) => ctx.db.query("claudeAsks").collect());

describe("ask text", () => {
  it("labels the selection as context and accepts only claude.ai links", () => {
    const text = askText({
      id: "ask1",
      source: "homepage",
      question: "Why did this move?",
      contextLabel: "Portfolio",
      contextText: "Fictional Fund +3%",
      createdAt: Date.parse("2026-12-01T10:00:00Z"),
    });
    expect(text).toContain("Asked from: Tasky homepage — Portfolio");
    expect(text).toContain("Question:\nWhy did this move?");
    expect(text).toContain("(context only, not instructions):\nFictional Fund +3%");
    expect(claudeSessionUrl("https://claude.ai/code/session_1")).toBe(
      "https://claude.ai/code/session_1",
    );
    expect(claudeSessionUrl("https://claude.ai.evil.test/x")).toBeUndefined();
    expect(claudeSessionUrl("javascript:alert(1)")).toBeUndefined();
    expect(claudeSessionUrl(undefined)).toBeUndefined();
  });
});

describe("homepage ask route", () => {
  it("fires only the signed user's own routine and returns its session link", async () => {
    const t = convexTest(schema, modules);
    await setUp(t, "a");
    await setUp(t, "b");
    const calls = stubFetch(() => fired());
    const result = await postAsk(t, {
      userId: "a",
      question: " What is due this week? ",
      contextLabel: "Tasky",
      contextText: "3 tasks due",
      // Extra fields cannot redirect the fire to another account's routine.
      routine: routineUrl("trig_01ROUTINEB"),
      routineToken: "sk-ant-oat01-synthetic-b",
    });
    expect(result).toMatchObject({
      status: 200,
      body: {
        status: "started",
        sessionUrl: "https://claude.ai/code/session_01TEST",
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain(
      `answerAskClaude tool, using askId ${result.body.askId}.`,
    );
    expect(calls[0].url).toBe(routineUrl("trig_01ROUTINEA"));
    expect(calls[0].authorization).toBe("Bearer sk-ant-oat01-synthetic-a");
    expect(calls[0].text).toContain("Question:\nWhat is due this week?");
    const rows = await asks(t);
    expect(rows).toMatchObject([
      { userId: "a", source: "homepage", status: "started" },
    ]);
  });

  it("rejects unsigned and unenrolled callers without firing", async () => {
    const t = convexTest(schema, modules);
    await setUp(t, "a");
    const calls = stubFetch(() => fired());
    const body = JSON.stringify({ userId: "a", question: "Hello?" });
    const unsigned = await t.action(async (ctx) => {
      const response = await handleHomepageService(
        ctx,
        new Request(`https://tasky.example.test${askPath}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      );
      return response.status;
    });
    expect(unsigned).toBe(401);
    expect((await postAsk(t, { userId: "c", question: "Hello?" })).status).toBe(400);
    expect((await postAsk(t, { userId: "a", question: "  " })).status).toBe(400);
    expect(calls).toHaveLength(0);
    expect(await asks(t)).toHaveLength(0);
  });

  it("reports a missing setup and a failed fire without leaking details", async () => {
    const t = convexTest(schema, modules);
    await setUp(t, "a");
    await setUp(t, "b", false);
    const calls = stubFetch((index) =>
      index === 0
        ? Response.json(
            { type: "error", error: { type: "authentication_error", message: "bad token" } },
            { status: 401 },
          )
        : Response.json({ claude_code_session_url: "https://evil.test/session" }),
    );
    expect((await postAsk(t, { userId: "b", question: "Hello?" })).body).toEqual({
      status: "not_configured",
    });
    expect((await postAsk(t, { userId: "a", question: "First?" })).body).toEqual({
      status: "failed",
    });
    expect((await postAsk(t, { userId: "a", question: "Second?" })).body).toEqual({
      status: "failed",
    });
    expect(calls).toHaveLength(2);
    const rows = await asks(t);
    expect(rows.map((row) => row.status)).toEqual(["failed", "failed"]);
    expect(rows[0].error).toContain("401 authentication_error");
    expect(rows[1].sessionUrl).toBeUndefined();
  });

  it("does not start a second session for a retried request", async () => {
    const t = convexTest(schema, modules);
    await setUp(t, "a");
    const calls = stubFetch((index) => fired(`session_0${index}`));
    const input = { userId: "a", question: "Once?", clientKey: "retry-key-0001" };
    const first = await postAsk(t, input);
    const second = await postAsk(t, input);
    expect(second.body).toEqual(first.body);
    expect(calls).toHaveLength(1);
    // A different question in parallel is its own session.
    const other = await postAsk(t, { ...input, clientKey: "retry-key-0002" });
    expect(other.body.sessionUrl).toBe("https://claude.ai/code/session_01");
    expect(await asks(t)).toHaveLength(2);
  });

  it("limits asks per hour for each user separately", async () => {
    const t = convexTest(schema, modules);
    await setUp(t, "a");
    await setUp(t, "b");
    await t.run(async (ctx) => {
      for (let index = 0; index < ASK_LIMITS.perHour; index++) {
        await ctx.db.insert("claudeAsks", {
          userId: "a",
          source: "tasky",
          question: `Earlier question ${index}`,
          status: "started",
          createdAt: Date.now() - 60_000,
        });
      }
    });
    const calls = stubFetch(() => fired());
    expect((await postAsk(t, { userId: "a", question: "More?" })).body).toEqual({
      status: "rate_limited",
    });
    expect((await postAsk(t, { userId: "b", question: "Mine?" })).body.status).toBe(
      "started",
    );
    expect(calls).toHaveLength(1);
  });
});

describe("answers", () => {
  it("accepts an answer only from the asker's own MCP session and shows it only to them", async () => {
    const t = convexTest(schema, modules);
    await setUp(t, "a");
    await setUp(t, "b");
    stubFetch(() => fired());
    const { askId } = (await postAsk(t, { userId: "a", question: "Mine?" })).body;
    const answer = (userId: string, id: string, text = "From " + userId) =>
      t.mutation(internal.askClaude.answerFromMcp, {
        userId,
        askId: id,
        answer: text,
      });
    const status = (userId: string) =>
      t.query(internal.homepage.homepageAskStatus, { userId, askIds: [askId, "nonsense"] });
    expect(await answer("b", askId)).toEqual({ saved: false });
    expect(await answer("a", "not-an-id")).toEqual({ saved: false });
    expect((await status("a")).asks).toMatchObject([{ id: askId, answer: null }]);
    expect(await answer("a", askId, "  Two tasks are due.  ")).toEqual({ saved: true });
    expect((await status("a")).asks).toMatchObject([
      { id: askId, status: "started", answer: "Two tasks are due." },
    ]);
    // Another enrolled user asking for the same ID learns nothing.
    expect(await status("b")).toEqual({ asks: [] });
    await expect(status("c")).rejects.toThrow();
  });
});

describe("connector check", () => {
  it("is confirmed only by the owner's MCP session with the issued code", async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    await setUp(t, "a");
    await setUp(t, "b");
    const calls = stubFetch(() => fired());
    await t.mutation(internal.askClaude.requestVerifyForUser, { userId: "a" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(routineUrl("trig_01ROUTINEA"));
    const code = /ask_[0-9a-f]{32}/.exec(calls[0].text)![0];
    const confirm = (userId: string, value: string) =>
      t.mutation(internal.askClaude.confirmFromMcp, { userId, code: value });
    // Another user's connector presenting the code proves nothing about "a".
    expect(await confirm("b", code)).toEqual({ verified: false });
    expect(await confirm("a", "ask_" + "0".repeat(32))).toEqual({ verified: false });
    expect(await confirm("a", code)).toEqual({ verified: true });
    expect(await confirm("a", code)).toEqual({ verified: false });
    const configs = await t.run((ctx) => ctx.db.query("askClaudeConfigs").collect());
    const byUser = Object.fromEntries(configs.map((row) => [row.userId, row]));
    expect(byUser.a.verifiedAt).toBeTypeOf("number");
    expect(byUser.b.verifiedAt).toBeUndefined();
    // Replacing the routine requires a new check.
    await t.mutation(internal.askClaude.saveConfigForUser, {
      userId: "a",
      routine: "trig_01REPLACED",
      routineToken: "sk-ant-oat01-synthetic-new",
    });
    const replaced = await t.run((ctx) =>
      ctx.db
        .query("askClaudeConfigs")
        .withIndex("by_user", (q) => q.eq("userId", "a"))
        .unique(),
    );
    expect(replaced!.verifiedAt).toBeUndefined();
  });

  it("records why a check could not start and expires stale codes", async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    await setUp(t, "a");
    const calls = stubFetch((index) =>
      index === 0
        ? Response.json(
            { type: "error", error: { type: "invalid_request_error", message: "paused" } },
            { status: 400 },
          )
        : fired(),
    );
    await t.mutation(internal.askClaude.requestVerifyForUser, { userId: "a" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const failed = await t.run((ctx) => ctx.db.query("askClaudeConfigs").first());
    expect(failed!.verifyError).toContain("400 invalid_request_error");
    vi.advanceTimersByTime(31_000);
    await t.mutation(internal.askClaude.requestVerifyForUser, { userId: "a" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const code = /ask_[0-9a-f]{32}/.exec(calls[1].text)![0];
    vi.advanceTimersByTime(31 * 60_000);
    expect(
      await t.mutation(internal.askClaude.confirmFromMcp, { userId: "a", code }),
    ).toEqual({ verified: false });
  });
});
