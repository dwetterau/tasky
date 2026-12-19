import { httpRouter } from "convex/server";
import { authComponent, createAuth, siteUrl } from "./auth";
import { httpAction } from "./_generated/server";
import { service as homepageService } from "./homepage";
import {
  mcpDeleteHandler,
  mcpGetHandler,
  mcpPostHandler,
  oauthAuthServerMetadataCompatGetHandler,
  oauthAuthServerMetadataCompatOptionsHandler,
  oauthJwksCompatGetHandler,
  oauthJwksCompatOptionsHandler,
  oauthOpenIdConfigCompatGetHandler,
  oauthOpenIdConfigCompatOptionsHandler,
  oauthProtectedResourceMetadataGetHandler,
  oauthProtectedResourceMetadataOptionsHandler,
} from "./mcp";
import {
  INBOUND_PATH_PREFIX,
  STRAVA_OAUTH_CALLBACK_PATH,
  inboundHandler,
  stravaOauthCallbackHandler,
} from "./webhookForwards";

const http = httpRouter();

// Enable CORS since frontend (Next.js) is on a different domain
authComponent.registerRoutes(http, createAuth, { cors: true });
http.route({ path: "/api/homepage/enroll", method: "POST", handler: homepageService });
http.route({ path: "/api/homepage/sync-prices", method: "POST", handler: homepageService });
http.route({ path: "/api/homepage/ask", method: "POST", handler: homepageService });
http.route({ path: "/api/homepage/ask-status", method: "POST", handler: homepageService });
http.route({ pathPrefix: INBOUND_PATH_PREFIX, method: "GET", handler: inboundHandler });
http.route({ pathPrefix: INBOUND_PATH_PREFIX, method: "POST", handler: inboundHandler });
http.route({
  path: STRAVA_OAUTH_CALLBACK_PATH,
  method: "GET",
  handler: stravaOauthCallbackHandler,
});

http.route({
  path: "/",
  method: "GET",
  handler: httpAction(async (_ctx, req) => {
    const requestUrl = new URL(req.url);
    const redirectUrl = new URL(siteUrl);
    for (const [key, value] of requestUrl.searchParams.entries()) {
      redirectUrl.searchParams.set(key, value);
    }
    const authError = requestUrl.searchParams.get("error");
    const authErrorDescription = requestUrl.searchParams.get("error_description");
    const authFlow = requestUrl.searchParams.get("authFlow") ?? "unknown";
    if (authError && !redirectUrl.searchParams.has("authError")) {
      redirectUrl.searchParams.set("authError", authError);
    }
    if (authError) {
      console.error("[auth.redirect] OAuth flow returned an error", {
        flow: authFlow,
        error: authError,
        errorDescription: authErrorDescription,
      });
    }
    return Response.redirect(redirectUrl.toString(), 302);
  }),
});

http.route({
  path: "/api/mcp",
  method: "GET",
  handler: mcpGetHandler,
});
http.route({
  path: "/api/mcp",
  method: "POST",
  handler: mcpPostHandler,
});
http.route({
  path: "/api/mcp",
  method: "DELETE",
  handler: mcpDeleteHandler,
});

http.route({
  path: "/.well-known/oauth-protected-resource",
  method: "GET",
  handler: oauthProtectedResourceMetadataGetHandler,
});
http.route({
  path: "/.well-known/oauth-protected-resource",
  method: "OPTIONS",
  handler: oauthProtectedResourceMetadataOptionsHandler,
});
http.route({
  path: "/api/auth/.well-known/oauth-protected-resource",
  method: "GET",
  handler: oauthProtectedResourceMetadataGetHandler,
});
http.route({
  path: "/api/auth/.well-known/oauth-protected-resource",
  method: "OPTIONS",
  handler: oauthProtectedResourceMetadataOptionsHandler,
});
http.route({
  path: "/api/auth/.well-known/oauth-authorization-server",
  method: "GET",
  handler: oauthAuthServerMetadataCompatGetHandler,
});
http.route({
  path: "/api/auth/.well-known/oauth-authorization-server",
  method: "OPTIONS",
  handler: oauthAuthServerMetadataCompatOptionsHandler,
});
http.route({
  path: "/.well-known/oauth-authorization-server",
  method: "GET",
  handler: oauthAuthServerMetadataCompatGetHandler,
});
http.route({
  path: "/.well-known/oauth-authorization-server",
  method: "OPTIONS",
  handler: oauthAuthServerMetadataCompatOptionsHandler,
});
http.route({
  path: "/api/auth/.well-known/openid-configuration",
  method: "GET",
  handler: oauthOpenIdConfigCompatGetHandler,
});
http.route({
  path: "/api/auth/.well-known/openid-configuration",
  method: "OPTIONS",
  handler: oauthOpenIdConfigCompatOptionsHandler,
});
http.route({
  path: "/api/auth/jwks",
  method: "GET",
  handler: oauthJwksCompatGetHandler,
});
http.route({
  path: "/api/auth/jwks",
  method: "OPTIONS",
  handler: oauthJwksCompatOptionsHandler,
});

export default http;
