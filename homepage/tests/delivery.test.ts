import { env as bindings } from "cloudflare:workers";
import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";
import worker, { handleRequest } from "../src/index";
import {
  issueSession,
  verifySession,
  REMEMBER_COOKIE,
  SESSION_COOKIE,
  cookie,
} from "../src/auth/credentials";
import { base64ToBytes, digest } from "../src/transport";
import type { Env } from "../src/env";
import {
  browserScriptVersion,
  dailyEdition,
  renderEdition,
} from "../src/rendering/page";
import { ASK_LIMITS, askScriptVersion } from "../src/rendering/ask";
import { fixtureEdition } from "./fixtures";
const env = bindings as unknown as Env;
afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});
const request = (path: string, token?: string) =>
  new Request(`${env.HOME_ORIGIN}${path}`, {
    headers: token ? { cookie: `${SESSION_COOKIE}=${token}` } : {},
  });
const sid = () => digest("fixture-browser-handle");

describe("private delivery", () => {
  it("caches only the versioned public script, never private pages", async () => {
    const response = await handleRequest(
      request(`/assets/home.js?v=${browserScriptVersion}`),
      env,
    );
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(response.headers.has("set-cookie")).toBe(false);
    const script = await response.text();
    expect(script).toContain('addEventListener("pointermove"');
    expect(script).toContain('"ArrowLeft", "ArrowRight", "Home", "End"');
    expect(script).toContain("data-history-tooltip-change");
    expect(script).toContain("portfolioHistoryRangeStorageKey");
    expect(() => new Function(script)).not.toThrow();
    const legacy = await handleRequest(request("/assets/home.js?v=old"), env);
    expect(legacy.headers.get("cache-control")).toBe(
      "public, max-age=0, must-revalidate",
    );
  });
  it("automatically renews remembered sessions with a matching manual fallback", async () => {
    const response = await handleRequest(
      new Request(`${env.HOME_ORIGIN}/auth/renew`, {
        headers: { cookie: `${REMEMBER_COOKIE}=${"A".repeat(43)}` },
      }),
      env,
    );
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("data-auto-renew");
    expect(html).toContain(
      `/assets/home.js?v=${browserScriptVersion}`,
    );
    expect(html).toContain("Authenticating your private edition.");
    expect(html).toContain("re-authenticating with Tasky");
    expect(html).toContain('action="/auth/renew" method="post"');
    expect(html).toContain("font: inherit");
  });
  it("renders a personal daily edition with due task details and no duplicate headings", () => {
    const { feed } = fixtureEdition(
      "user-a",
      99,
      Date.parse("2026-09-16T02:00:00Z"),
    );
    feed.displayName = "Example Reader";
    const html = renderEdition(feed, env.TASKY_ORIGIN);
    expect(html).toMatch(/<h1>\s*Hello, Example\s*<\/h1>/);
    expect(html).toContain("<title>Hello, Example</title>");
    expect(html).toContain("Edition Nº 1");
    expect(html).toContain('data-revision="99"');
    expect(html).toContain("Generated <time");
    expect(html).toContain("A good week");
    expect(html).toContain("Make space for the work");
    expect(html).not.toContain("YOUR PRIVATE EDITION");
    expect(html).not.toContain("Outside your window");
    expect(html).not.toContain("Weather by AccuWeather");
    expect(html).not.toContain(">Scorecards</h3>");
    expect(html).not.toContain(">Tasky ↗</a>");
    expect(html).toContain('aria-describedby="weather-info"');
    expect(html).toContain('role="tooltip"');
    expect(html).toContain("Forecast updated");
    expect(html).toContain("Open ↗</a>");
    expect(html).not.toContain('action="/api/refresh"');
    expect(
      dailyEdition(Date.parse("2026-09-16T04:00:00Z"), feed.timezone),
    ).toBe(2);
  });
  it("authenticates before touching KV or any other service", async () => {
    const get = vi.fn();
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("No network"));
    const isolated = { ...env, EDITIONS: { get } } as unknown as Env;
    for (const token of [
      undefined,
      "malformed",
      await issueSession(
        env,
        "user-a",
        await sid(),
        Date.now() - 8 * 86400_000,
      ),
    ]) {
      expect(
        (await handleRequest(request("/api/edition", token), isolated)).status,
      ).toBe(401);
    }
    expect(get).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("serves one user-scoped envelope with zero upstream calls", async () => {
    const a = fixtureEdition("user-a");
    const b = fixtureEdition("user-b");
    const get = vi.fn(async (key: string) =>
      key === "edition:user-a" ? a : b,
    );
    const publisher = vi.fn(() => {
      throw new Error("DO forbidden on read path");
    });
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Network forbidden"));
    const isolated = {
      ...env,
      EDITIONS: { get },
      PUBLISHERS: { get: publisher },
      SESSIONS: { get: publisher },
    } as unknown as Env;
    const token = await issueSession(env, "user-a", await sid());
    for (const path of [
      "/?userId=user-b",
      "/api/edition?userId=user-b",
      "/api/status?userId=user-b",
    ]) {
      get.mockClear();
      const response = await handleRequest(request(path, token), isolated);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("referrer-policy")).toBe("same-origin");
      expect(response.headers.get("x-edition-revision")).toBe("1");
      expect(await response.text()).not.toContain("User B private task");
      expect(get).toHaveBeenCalledExactlyOnceWith("edition:user-a", "json");
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(publisher).not.toHaveBeenCalled();
  });
  it("fails closed on another user's envelope or a deployment alias", async () => {
    const token = await issueSession(env, "user-a", await sid());
    await env.EDITIONS.put(
      "edition:user-a",
      JSON.stringify(fixtureEdition("user-b")),
    );
    const response = await worker.fetch(request("/", token), env);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("User B");
    expect(
      (
        await worker.fetch(
          new Request("https://alias.workers.dev/", {
            headers: { cookie: `${SESSION_COOKIE}=${token}` },
          }),
          env,
        )
      ).status,
    ).toBe(421);
  });
  it("protects status and setup and ignores URL identity on setup", async () => {
    expect(
      (await worker.fetch(request("/api/setup?userId=user-b"), env)).status,
    ).toBe(401);
    expect((await worker.fetch(request("/api/status"), env)).status).toBe(401);
    const get = vi.fn(() => ({
      fetch: vi.fn(async () => Response.json({ state: "preparing" })),
    }));
    const idFromName = vi.fn((name: string) => name);
    const isolated = {
      ...env,
      PUBLISHERS: { get, idFromName },
    } as unknown as Env;
    const token = await issueSession(env, "user-a", await sid());
    expect(
      (
        await handleRequest(
          request("/api/setup?userId=user-b", token),
          isolated,
        )
      ).status,
    ).toBe(200);
    expect(idFromName).toHaveBeenCalledWith("user-a");
  });
  it("shows preparation or stale data without JavaScript", async () => {
    const token = await issueSession(env, "user-a", await sid());
    expect((await worker.fetch(request("/", token), env)).status).toBe(202);
    await env.EDITIONS.put(
      "edition:user-a",
      JSON.stringify(fixtureEdition("user-a", 1, Date.now() - 2 * 3600_000)),
    );
    const html = await (await worker.fetch(request("/", token), env)).text();
    expect(html).toContain("is outdated");
    expect(html).toContain("A good week");
    expect(html).not.toContain("<!--FRESHNESS-->");
  });
  it("asks Convex to sync prices for the signed-in user only", async () => {
    const token = await issueSession(env, "user-a", await sid());
    const seen: { url?: string; body?: string; headers?: Headers } = {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      seen.url = String(input);
      seen.body = String(init?.body);
      seen.headers = new Headers(init?.headers);
      return Response.json({ started: true });
    });
    const response = await worker.fetch(
      new Request(`${env.HOME_ORIGIN}/api/sync-prices?userId=user-b`, {
        method: "POST",
        headers: {
          origin: env.HOME_ORIGIN,
          accept: "application/json",
          cookie: `${SESSION_COOKIE}=${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ userId: "user-b" }),
      }),
      env,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, started: true });
    expect(seen.url).toBe(`${env.TASKY_ISSUER}/api/homepage/sync-prices`);
    expect(seen.body).toBe(JSON.stringify({ userId: "user-a" }));
    expect(seen.headers?.get("x-home-signature")).toMatch(/^[\w-]{43}$/);
    const anonymous = await worker.fetch(
      new Request(`${env.HOME_ORIGIN}/api/sync-prices`, {
        method: "POST",
        headers: { origin: env.HOME_ORIGIN, accept: "application/json" },
      }),
      env,
    );
    expect(anonymous.status).toBe(401);
  });
  it("keeps Ask Claude out of page loads until the button is used", async () => {
    const { feed } = fixtureEdition();
    const html = renderEdition(feed, env.TASKY_ORIGIN);
    // The tooltip starts hidden and appears only under highlighted text.
    expect(html).toContain(
      `hidden data-ask="/assets/ask.js?v=${askScriptVersion}" data-ask-setup="${env.TASKY_ORIGIN}/settings#ask-claude"`,
    );
    // The page references the dialog script only as data, never as a load.
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).not.toContain("ask-dialog");
    const home = await (
      await handleRequest(
        request(`/assets/home.js?v=${browserScriptVersion}`),
        env,
      )
    ).text();
    expect(home).toContain("taskyAskPending");
    expect(home).not.toContain("ask-dialog");
    const response = await handleRequest(
      request(`/assets/ask.js?v=${askScriptVersion}`),
      env,
    );
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    const script = await response.text();
    expect(script).toContain('post("/api/ask"');
    expect(() => new Function(script)).not.toThrow();
  });
  it("sends a question to Convex as the signed-in user only", async () => {
    const token = await issueSession(env, "user-a", await sid());
    const seen: { url?: string; body?: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      seen.push({ url: String(input), body: String(init?.body) });
      return Response.json({
        status: "started",
        sessionUrl: "https://claude.ai/code/session_01TEST",
      });
    });
    const ask = (body: unknown, cookieToken: string | null = token) =>
      worker.fetch(
        new Request(`${env.HOME_ORIGIN}/api/ask`, {
          method: "POST",
          headers: {
            origin: env.HOME_ORIGIN,
            accept: "application/json",
            "content-type": "application/json",
            ...(cookieToken ? { cookie: `${SESSION_COOKIE}=${cookieToken}` } : {}),
          },
          body: JSON.stringify(body),
        }),
        env,
      );
    const response = await ask({
      userId: "user-b",
      routine: "trig_01OTHER",
      question: " Why did this move? ",
      contextLabel: "Portfolio",
      contextText: "x".repeat(ASK_LIMITS.contextText + 50),
      clientKey: "retry-key-0001",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "started",
      sessionUrl: "https://claude.ai/code/session_01TEST",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe(`${env.TASKY_ISSUER}/api/homepage/ask`);
    expect(JSON.parse(seen[0].body!)).toEqual({
      userId: "user-a",
      question: "Why did this move?",
      contextLabel: "Portfolio",
      contextText: "x".repeat(ASK_LIMITS.contextText),
      clientKey: "retry-key-0001",
    });
    expect((await ask({ question: "  " })).status).toBe(400);
    expect(
      (await ask({ question: "x".repeat(ASK_LIMITS.question + 1) })).status,
    ).toBe(400);
    expect((await ask({ question: "Hello?" }, null)).status).toBe(401);
    expect(seen).toHaveLength(1);
  });
  it("checks answers as the signed-in user and only for well-formed IDs", async () => {
    const token = await issueSession(env, "user-a", await sid());
    const seen: { url: string; body: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      seen.push({ url: String(input), body: String(init?.body) });
      return Response.json({
        asks: [{ id: "abcd1234efgh", status: "started", answer: "Two." }],
      });
    });
    const status = (body: unknown, cookieToken: string | null = token) =>
      worker.fetch(
        new Request(`${env.HOME_ORIGIN}/api/ask/status`, {
          method: "POST",
          headers: {
            origin: env.HOME_ORIGIN,
            "content-type": "application/json",
            ...(cookieToken ? { cookie: `${SESSION_COOKIE}=${cookieToken}` } : {}),
          },
          body: JSON.stringify(body),
        }),
        env,
      );
    const response = await status({
      userId: "user-b",
      ids: ["abcd1234efgh", "../etc", 7, "abcd1234efgh"],
    });
    expect(await response.json()).toEqual({
      asks: [{ id: "abcd1234efgh", status: "started", answer: "Two." }],
    });
    expect(seen[0].url).toBe(`${env.TASKY_ISSUER}/api/homepage/ask-status`);
    expect(JSON.parse(seen[0].body)).toEqual({
      userId: "user-a",
      askIds: ["abcd1234efgh", "abcd1234efgh"],
    });
    expect(await (await status({ ids: ["bad id"] })).json()).toEqual({ asks: [] });
    expect((await status({ ids: ["abcd1234efgh"] }, null)).status).toBe(401);
    expect(seen).toHaveLength(1);
  });
});
describe("local credentials", () => {
  it("keeps a homepage session valid for the configured week", async () => {
    const now = Date.now();
    const token = await issueSession(env, "user-a", await sid(), now);
    expect(
      await verifySession(env, token, now + 7 * 86400_000 - 1_000),
    ).not.toBeNull();
    expect(
      await verifySession(env, token, now + 7 * 86400_000 + 1_000),
    ).toBeNull();
  });
  it("rejects bad signatures, issuer, audience, scope and type", async () => {
    const key = base64ToBytes(JSON.parse(env.SESSION_KEYS).test);
    for (const patch of [
      { iss: "https://wrong.test" },
      { aud: "mcp" },
      { scope: "tasks:read" },
      { sub: "../../user-b" },
    ]) {
      const token = await new SignJWT({
        iss: env.HOME_ORIGIN,
        aud: "tasky-homepage:read",
        sub: "user-a",
        sid: await sid(),
        scope: "homepage:read",
        ...patch,
      })
        .setProtectedHeader({ alg: "HS256", kid: "test", typ: "home+jwt" })
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(key);
      expect(await verifySession(env, token)).toBeNull();
    }
    const valid = await issueSession(env, "user-a", await sid());
    expect(await verifySession(env, `${valid.slice(0, -4)}abcd`)).toBeNull();
    expect(cookie(SESSION_COOKIE, "token", 86400)).toContain(
      "Secure; HttpOnly; SameSite=Lax; Path=/",
    );
  });
  it("supports overlapping signing keys and retires old keys", async () => {
    const token = await issueSession(env, "user-a", await sid());
    const keys = JSON.parse(env.SESSION_KEYS);
    const rotated = {
      ...env,
      SESSION_ACTIVE_KID: "next",
      SESSION_KEYS: JSON.stringify({ ...keys, next: keys.test }),
    };
    expect(await verifySession(rotated, token)).not.toBeNull();
    expect(
      await verifySession(
        { ...rotated, SESSION_KEYS: JSON.stringify({ next: keys.test }) },
        token,
      ),
    ).toBeNull();
  });
  it("rejects cross-origin session mutations", async () => {
    for (const path of [
      "/auth/logout",
      "/auth/renew",
      "/api/sync-prices",
      "/api/ask",
      "/api/ask/status",
    ]) {
      for (const origin of ["https://evil.test", "null"]) {
        const response = await worker.fetch(
          new Request(`${env.HOME_ORIGIN}${path}`, {
            method: "POST",
            headers: { origin },
          }),
          env,
        );
        expect(response.status).toBe(403);
        expect(response.headers.getSetCookie()).toHaveLength(0);
        expect(await response.text()).not.toContain(
          "This account is not allowed",
        );
      }
    }
  });
});
