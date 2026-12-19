import {
  confirmationSchema,
  editionSchema,
  exportSchema,
  LIMITS,
  withFreshness,
  type Edition,
} from "@tasky/home-feed";
import {
  HttpError,
  objectCall,
  origin,
  sessionLifetime,
  allowed,
  type Env,
} from "./env";
import { digest, limitedBody, randomToken, verifyRequest } from "./transport";
import {
  cookie,
  readCookie,
  verifySession,
  SESSION_COOKIE,
  REMEMBER_COOKIE,
  LOGIN_COOKIE,
  REMEMBER_SECONDS,
} from "./auth/credentials";
import {
  beginAuthorization,
  exchangeCode,
  type LoginAttempt,
} from "./auth/oauth";
import {
  browserScript,
  browserScriptVersion,
  freshnessBanner,
  shell,
} from "./rendering/page";
import { ASK_LIMITS, askScript, askScriptVersion } from "./rendering/ask";
import { taskyService } from "./ingestion/tasky-service";

export { UserPublisher } from "./publishing/publisher";
export { HomepageSession } from "./auth/session-object";

function privateResponse(
  body: BodyInit | null,
  status = 200,
  type = "text/html; charset=utf-8",
  extra?: HeadersInit,
) {
  const headers = new Headers(extra);
  headers.set("content-type", type);
  headers.set("cache-control", "private, no-store");
  headers.set(
    "content-security-policy",
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  headers.set("x-content-type-options", "nosniff");
  // Same-origin forms need an Origin header for CSRF validation.
  headers.set("referrer-policy", "same-origin");
  headers.set("permissions-policy", "geolocation=(), camera=(), microphone=()");
  headers.set("strict-transport-security", "max-age=31536000");
  headers.set("x-robots-tag", "noindex, nofollow");
  return new Response(body, { status, headers });
}
function redirect(path: string, cookies: string[] = []) {
  const headers = new Headers({ location: path });
  for (const value of cookies) headers.append("set-cookie", value);
  return privateResponse(null, 303, "text/html", headers);
}
function json(value: unknown, status = 200, headers?: HeadersInit) {
  return privateResponse(
    JSON.stringify(value),
    status,
    "application/json; charset=utf-8",
    headers,
  );
}
function csrf(request: Request, env: Env) {
  if (
    request.headers.get("origin") !== origin(env.HOME_ORIGIN) ||
    request.headers.get("sec-fetch-site") === "cross-site"
  )
    throw new HttpError(403, "Request origin not allowed");
}
function handle(value?: string) {
  return value && /^[\w-]{43}$/.test(value) ? value : undefined;
}
function preparing() {
  return shell(
    '<main class="preparation"><p class="eyebrow">Getting things ready</p><h2>Your first edition is on its way.</h2><p>We’re gathering a private summary from Tasky. This usually takes a minute or two. This page will check for updates automatically.</p><p><a href="/">Check again</a> · <a href="/api/setup">View setup status</a></p><noscript><p>JavaScript is off. Use “Check again” to load your edition.</p></noscript></main>',
    { script: true },
  );
}

async function restorePublisher(
  env: Env,
  envelope: ReturnType<typeof exportSchema.parse>,
) {
  let displayName = "";
  try {
    const existing = editionSchema.safeParse(
      await env.EDITIONS.get(`edition:${envelope.userId}`, "json"),
    );
    if (
      existing.success &&
      existing.data.feed.userId === envelope.userId
    ) {
      displayName = existing.data.feed.displayName;
    }
  } catch {
    // A missing or unavailable prior edition should not block recovery.
  }
  await objectCall(env.PUBLISHERS, envelope.userId, "/restore", {
    userId: envelope.userId,
    timezone: envelope.timezone,
    displayName,
  });
}

export async function handleRequest(
  request: Request,
  env: Env,
): Promise<Response> {
  const url = new URL(request.url);
  // Aliases are rejected rather than inadvertently becoming alternative login origins.
  if (url.origin !== origin(env.HOME_ORIGIN))
    return privateResponse("Unknown homepage host", 421, "text/plain");
  const asset = (
    {
      "/assets/home.js": [browserScript, browserScriptVersion],
      "/assets/ask.js": [askScript, askScriptVersion],
    } as Record<string, [string, string] | undefined>
  )[url.pathname];
  if (request.method === "GET" && asset) {
    const response = privateResponse(
      asset[0],
      200,
      "text/javascript; charset=utf-8",
    );
    response.headers.set(
      "cache-control",
      url.searchParams.get("v") === asset[1]
        ? "public, max-age=31536000, immutable"
        : "public, max-age=0, must-revalidate",
    );
    return response;
  }
  if (request.method === "POST" && url.pathname === "/internal/tasky") {
    const body = await limitedBody(request, LIMITS.bytes);
    if (!(await verifyRequest(request, body, env.INGESTION_SECRET)))
      return json({ error: "Unauthorized ingestion" }, 401);
    const parsed = exportSchema.safeParse(JSON.parse(body));
    if (!parsed.success) {
      console.warn(
        JSON.stringify({
          event: "homepage_invalid_export",
          issues: parsed.error.issues.map((issue) => ({
            code: issue.code,
            path: issue.path,
          })),
        }),
      );
      return json({ error: "Invalid export" }, 400);
    }
    let result: unknown;
    try {
      result = await objectCall(
        env.PUBLISHERS,
        parsed.data.userId,
        "/accept-tasky",
        { body },
      );
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 403) throw error;
      // A valid signed export can restore Durable Object enrollment after
      // namespace or storage loss. The Convex side already authorized this user.
      await restorePublisher(env, parsed.data);
      result = await objectCall(
        env.PUBLISHERS,
        parsed.data.userId,
        "/accept-tasky",
        { body },
      );
    }
    return json(result, 202);
  }
  if (request.method === "POST" && url.pathname === "/internal/tasky/confirm") {
    const body = await limitedBody(request, 2048);
    if (!(await verifyRequest(request, body, env.INGESTION_SECRET)))
      return json({ error: "Unauthorized ingestion" }, 401);
    const parsed = confirmationSchema.safeParse(JSON.parse(body));
    if (!parsed.success) return json({ error: "Invalid confirmation" }, 400);
    try {
      return json(
        await objectCall(
          env.PUBLISHERS,
          parsed.data.userId,
          "/confirm-tasky",
          parsed.data,
        ),
        202,
      );
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 403) throw error;
      // Only a full export can restore a missing publisher; ask for one.
      return json({ error: "Export required" }, 409);
    }
  }
  if (request.method === "GET" && url.pathname === "/auth/sign-in") {
    return privateResponse(
      shell(
        `<main class="preparation">
          <h2>Sign in to Tasky Homepage</h2>
          <p>Connect your Tasky account to open your private edition.</p>
          <p><a href="/auth/login">Sign in with Tasky →</a></p>
        </main>`,
        { showSignOut: false },
      ),
    );
  }
  if (request.method === "GET" && url.pathname === "/auth/login") {
    const { attempt, url: authorizationUrl } = await beginAuthorization(env);
    const browserHandle = randomToken();
    await objectCall(
      env.SESSIONS,
      `login:${await digest(browserHandle)}`,
      "/begin",
      attempt,
    );
    return redirect(authorizationUrl, [
      cookie(LOGIN_COOKIE, browserHandle, 600),
    ]);
  }
  if (request.method === "GET" && url.pathname === "/auth/error") {
    return privateResponse(
      shell(
        '<main class="preparation"><h2>We couldn’t finish signing you in.</h2><p>Please start again to connect your Tasky account to Tasky Homepage.</p><p><a href="/auth/login">Sign in to Tasky Homepage</a></p></main>',
        { showSignOut: false },
      ),
      401,
    );
  }
  if (request.method === "GET" && url.pathname === "/auth/callback") {
    const loginHandle = handle(readCookie(request, LOGIN_COOKIE));
    if (!loginHandle || !url.searchParams.get("state"))
      throw new HttpError(401, "Login expired. Start again.");
    const attempt = await objectCall<LoginAttempt>(
      env.SESSIONS,
      `login:${await digest(loginHandle)}`,
      "/consume",
      { state: url.searchParams.get("state") },
    );
    const { identity, refreshToken } = await exchangeCode(env, url, attempt);
    if (!allowed(env, identity.userId, identity.email, identity.emailVerified))
      throw new HttpError(
        403,
        "This account is not on the homepage allowlist.",
      );
    const remember = randomToken();
    const sid = await digest(remember);
    await objectCall(env.PUBLISHERS, identity.userId, "/enroll", {
      userId: identity.userId,
      displayName: identity.displayName,
      timezone: env.DEFAULT_TIMEZONE,
    });
    const { token } = await objectCall<{ token: string }>(
      env.SESSIONS,
      sid,
      "/remember",
      { sid, identity, refreshToken },
    );
    return redirect("/", [
      cookie(LOGIN_COOKIE, "", 0),
      cookie(REMEMBER_COOKIE, remember, REMEMBER_SECONDS),
      cookie(SESSION_COOKIE, token, sessionLifetime(env)),
    ]);
  }
  if (request.method === "GET" && url.pathname === "/auth/renew") {
    if (!handle(readCookie(request, REMEMBER_COOKIE)))
      return redirect("/auth/sign-in");
    return privateResponse(
      shell(
        '<main class="preparation"><p class="eyebrow">Welcome back</p><h2>Authenticating your private edition.</h2><p>Securely re-authenticating with Tasky before your private information is shown.</p><form action="/auth/renew" method="post" data-auto-renew><button>Authenticate securely →</button></form><p><a href="/auth/login">Sign in with Tasky again</a></p></main>',
        { script: true },
      ),
    );
  }
  if (request.method === "POST" && url.pathname === "/auth/renew") {
    csrf(request, env);
    const remember = handle(readCookie(request, REMEMBER_COOKIE));
    if (!remember)
      return request.headers.get("accept") === "application/json"
        ? json({ error: "Sign in again" }, 401)
        : redirect("/auth/sign-in");
    try {
      const { token } = await objectCall<{ token: string }>(
        env.SESSIONS,
        await digest(remember),
        "/renew",
        {},
      );
      const cookies = [cookie(SESSION_COOKIE, token, sessionLifetime(env))];
      if (request.headers.get("accept") === "application/json")
        return json(
          {
            renewed: true,
            renewAt:
              Date.now() +
              (sessionLifetime(env) -
                Math.min(300, sessionLifetime(env) / 10)) *
                1000,
          },
          200,
          { "set-cookie": cookies[0] },
        );
      return redirect("/", cookies);
    } catch {
      const cookies = [
        cookie(SESSION_COOKIE, "", 0),
        cookie(REMEMBER_COOKIE, "", 0),
      ];
      if (request.headers.get("accept") === "application/json") {
        const response = json({ error: "Sign in again" }, 401);
        cookies.forEach((value) =>
          response.headers.append("set-cookie", value),
        );
        return response;
      }
      return redirect("/auth/sign-in", cookies);
    }
  }
  if (request.method === "POST" && url.pathname === "/auth/logout") {
    csrf(request, env);
    const remember = handle(readCookie(request, REMEMBER_COOKIE));
    const session = await verifySession(
      env,
      readCookie(request, SESSION_COOKIE),
    );
    const ids = new Set(
      [remember ? await digest(remember) : undefined, session?.sid].filter(
        (id): id is string => !!id,
      ),
    );
    for (const sid of ids) await objectCall(env.SESSIONS, sid, "/revoke", {});
    return redirect("/auth/sign-in", [
      cookie(SESSION_COOKIE, "", 0),
      cookie(REMEMBER_COOKIE, "", 0),
      cookie(LOGIN_COOKIE, "", 0),
    ]);
  }
  if (request.method === "POST" && url.pathname === "/api/sync-prices") {
    csrf(request, env);
    const session = await verifySession(
      env,
      readCookie(request, SESSION_COOKIE),
    );
    if (!session)
      return request.headers.get("accept") === "application/json"
        ? json({ error: "Sign in required" }, 401)
        : redirect("/auth/sign-in");
    const result = await taskyService<{ started: boolean }>(
      env,
      "/api/homepage/sync-prices",
      { userId: session.userId },
    );
    if (request.headers.get("accept") === "application/json")
      return json({ ok: true, started: result.started });
    return redirect("/");
  }
  if (request.method === "POST" && url.pathname === "/api/ask/status") {
    csrf(request, env);
    const session = await verifySession(
      env,
      readCookie(request, SESSION_COOKIE),
    );
    if (!session) return json({ error: "Sign in required" }, 401);
    const ids = (JSON.parse(await limitedBody(request, 1024)) as { ids?: unknown })
      ?.ids;
    const askIds = (Array.isArray(ids) ? ids : [])
      .filter(
        (id): id is string => typeof id === "string" && /^[a-z0-9]{8,64}$/.test(id),
      )
      .slice(0, 5);
    if (askIds.length === 0) return json({ asks: [] });
    // Convex returns only the asks this session's user owns.
    try {
      return json(
        await taskyService<{ asks: unknown[] }>(
          env,
          "/api/homepage/ask-status",
          { userId: session.userId, askIds },
        ),
      );
    } catch {
      return json({ asks: [] }, 502);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/ask") {
    csrf(request, env);
    const session = await verifySession(
      env,
      readCookie(request, SESSION_COOKIE),
    );
    if (!session) return json({ error: "Sign in required" }, 401);
    const input: unknown = JSON.parse(
      await limitedBody(request, ASK_LIMITS.body),
    );
    const field = (name: string, max: number) => {
      const value = (input as Record<string, unknown> | null)?.[name];
      return typeof value === "string" ? value.trim().slice(0, max) : "";
    };
    const question = field("question", ASK_LIMITS.question + 1);
    if (!question || question.length > ASK_LIMITS.question)
      return json({ error: "Invalid question" }, 400);
    const clientKey = field("clientKey", 65);
    // The user is always the session's; nothing in the body can name another
    // account or a routine.
    try {
      return json(
        await taskyService<{ status: string; sessionUrl?: string }>(
          env,
          "/api/homepage/ask",
          {
            userId: session.userId,
            question,
            contextLabel: field("contextLabel", ASK_LIMITS.contextLabel),
            contextText: field("contextText", ASK_LIMITS.contextText),
            clientKey: /^[\w-]{8,64}$/.test(clientKey) ? clientKey : undefined,
          },
        ),
      );
    } catch {
      return json({ status: "failed" }, 502);
    }
  }
  if (request.method !== "GET")
    return json({ error: "Method not allowed" }, 405);
  if (
    !["/", "/api/edition", "/api/status", "/api/setup"].includes(url.pathname)
  )
    return json({ error: "Not found" }, 404);
  const start = performance.now();
  const session = await verifySession(env, readCookie(request, SESSION_COOKIE));
  const authMs = performance.now() - start;
  if (!session) {
    if (url.pathname !== "/") return json({ error: "Sign in required" }, 401);
    return redirect(
      handle(readCookie(request, REMEMBER_COOKIE))
        ? "/auth/renew"
        : "/auth/sign-in",
    );
  }
  // Setup diagnostics are explicitly a slower path and never choose a URL userId.
  if (url.pathname === "/api/setup") {
    const publication = await objectCall<Record<string, unknown>>(
      env.PUBLISHERS,
      session.userId,
      "/status",
      {},
    );
    return json(publication);
  }
  const kvStart = performance.now();
  const raw = await env.EDITIONS.get(`edition:${session.userId}`, "json");
  const kvMs = performance.now() - kvStart;
  const headers = new Headers({
    "server-timing": `auth;dur=${authMs.toFixed(2)}, kv;dur=${kvMs.toFixed(2)}`,
  });
  if (!raw)
    return url.pathname === "/"
      ? privateResponse(preparing(), 202, "text/html; charset=utf-8", headers)
      : json({ status: "preparing", feed: null }, 202, headers);
  const parsed = editionSchema.safeParse(raw);
  if (!parsed.success || parsed.data.feed.userId !== session.userId)
    throw new HttpError(503, "Your edition is temporarily unavailable.");
  const edition: Edition = parsed.data;
  headers.set("x-edition-revision", String(edition.feed.revision));
  const source = edition.feed.modules.find((m) => m.id === "tasky");
  headers.set(
    "x-snapshot-age-ms",
    String(
      source?.sourceDataAt ? Math.max(0, Date.now() - source.sourceDataAt) : -1,
    ),
  );
  if (url.pathname === "/api/status")
    return json(
      {
        status: source?.payload ? "ready" : "preparing",
        revision: edition.feed.revision,
        publishedAt: edition.feed.publishedAt,
      },
      200,
      headers,
    );
  if (url.pathname === "/api/edition")
    return json(
      {
        feed: edition.feed,
        delivery: {
          checkedAt: Date.now(),
          modules: edition.feed.modules.map((m) => ({
            id: m.id,
            status: withFreshness(m, Date.now()).status,
          })),
        },
      },
      200,
      headers,
    );
  if (!source?.payload)
    return privateResponse(
      preparing(),
      202,
      "text/html; charset=utf-8",
      headers,
    );
  const banner = freshnessBanner(edition.feed, Date.now());
  const html = edition.html
    .replace("<!--FRESHNESS-->", banner)
    .replace(
      "<!--RENEW_AT-->",
      String(
        session.exp * 1000 - Math.min(300, sessionLifetime(env) / 10) * 1000,
      ),
    );
  return privateResponse(html, 200, "text/html; charset=utf-8", headers);
}

export default {
  async fetch(request: Request, env: Env) {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      const status =
        error instanceof HttpError
          ? error.status
          : error instanceof SyntaxError
            ? 400
            : 503;
      // Coarse operational codes only. OAuth URLs, tokens, and source content are private.
      console.warn(
        JSON.stringify({ event: "homepage_request_failed", status }),
      );
      if (new URL(request.url).pathname === "/auth/callback") {
        // Never leave an authorization code in the address bar after failure.
        return redirect("/auth/error", [cookie(LOGIN_COOKIE, "", 0)]);
      }
      const heading =
        status === 403
          ? "This request was not allowed. Reload the homepage and try again."
          : status === 401
            ? "Please sign in again."
            : "Your homepage is temporarily unavailable.";
      return privateResponse(
        shell(
          `<main class="preparation">
            <h2>${heading}</h2>
            <p><a href="/auth/sign-in">Sign in</a> · <a href="/">Try again</a></p>
          </main>`,
        ),
        status,
      );
    }
  },
} satisfies ExportedHandler<Env>;
