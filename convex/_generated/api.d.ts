/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as agents from "../agents.js";
import type * as apiKeys from "../apiKeys.js";
import type * as askClaude from "../askClaude.js";
import type * as auth from "../auth.js";
import type * as captures from "../captures.js";
import type * as crons from "../crons.js";
import type * as cursorAgentUrl from "../cursorAgentUrl.js";
import type * as dailyCloses from "../dailyCloses.js";
import type * as events from "../events.js";
import type * as githubRepos from "../githubRepos.js";
import type * as homepage from "../homepage.js";
import type * as http from "../http.js";
import type * as journal from "../journal.js";
import type * as journalEmbeddings from "../journalEmbeddings.js";
import type * as journalImport from "../journalImport.js";
import type * as journalSchema from "../journalSchema.js";
import type * as journalSearch from "../journalSearch.js";
import type * as journalSync from "../journalSync.js";
import type * as lib_accountSnapshots from "../lib/accountSnapshots.js";
import type * as lib_assumedHoldings from "../lib/assumedHoldings.js";
import type * as lib_authAllowlist from "../lib/authAllowlist.js";
import type * as lib_cashEquivalents from "../lib/cashEquivalents.js";
import type * as lib_compactHistory from "../lib/compactHistory.js";
import type * as lib_compactPositions from "../lib/compactPositions.js";
import type * as lib_dailyCloses from "../lib/dailyCloses.js";
import type * as lib_homepageOidc from "../lib/homepageOidc.js";
import type * as lib_homepagePortfolio from "../lib/homepagePortfolio.js";
import type * as lib_homepageProjection from "../lib/homepageProjection.js";
import type * as lib_homepageTransport from "../lib/homepageTransport.js";
import type * as lib_journal from "../lib/journal.js";
import type * as lib_mcp from "../lib/mcp.js";
import type * as lib_oauthCallbackDiagnostics from "../lib/oauthCallbackDiagnostics.js";
import type * as lib_portfolioAttribution from "../lib/portfolioAttribution.js";
import type * as lib_recurrence from "../lib/recurrence.js";
import type * as lib_recurrenceData from "../lib/recurrenceData.js";
import type * as lib_scorecardMembers from "../lib/scorecardMembers.js";
import type * as lib_scorecardStatus from "../lib/scorecardStatus.js";
import type * as lib_signalConstants from "../lib/signalConstants.js";
import type * as lib_signalStatus from "../lib/signalStatus.js";
import type * as lib_snapshotBackfill from "../lib/snapshotBackfill.js";
import type * as lib_snapshotCache from "../lib/snapshotCache.js";
import type * as linearIssues from "../linearIssues.js";
import type * as mcp from "../mcp.js";
import type * as mcpAuth from "../mcpAuth.js";
import type * as mcpScopes from "../mcpScopes.js";
import type * as mcpTools_common from "../mcpTools/common.js";
import type * as mcpTools_journal from "../mcpTools/journal.js";
import type * as mcpTools_portfolio from "../mcpTools/portfolio.js";
import type * as mcpTools_scorecards from "../mcpTools/scorecards.js";
import type * as mcpTools_signals from "../mcpTools/signals.js";
import type * as mcpTools_widgets from "../mcpTools/widgets.js";
import type * as migrations from "../migrations.js";
import type * as notes from "../notes.js";
import type * as onboarding from "../onboarding.js";
import type * as portfolio from "../portfolio.js";
import type * as portfolioLive from "../portfolioLive.js";
import type * as portfolioPositionCache from "../portfolioPositionCache.js";
import type * as portfolioSnapshotCache from "../portfolioSnapshotCache.js";
import type * as portfolioSync from "../portfolioSync.js";
import type * as portfolios from "../portfolios.js";
import type * as pullRequests from "../pullRequests.js";
import type * as scorecards from "../scorecards.js";
import type * as signals from "../signals.js";
import type * as tags from "../tags.js";
import type * as tasks from "../tasks.js";
import type * as users from "../users.js";
import type * as webhookForwards from "../webhookForwards.js";
import type * as widgetData from "../widgetData.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  agents: typeof agents;
  apiKeys: typeof apiKeys;
  askClaude: typeof askClaude;
  auth: typeof auth;
  captures: typeof captures;
  crons: typeof crons;
  cursorAgentUrl: typeof cursorAgentUrl;
  dailyCloses: typeof dailyCloses;
  events: typeof events;
  githubRepos: typeof githubRepos;
  homepage: typeof homepage;
  http: typeof http;
  journal: typeof journal;
  journalEmbeddings: typeof journalEmbeddings;
  journalImport: typeof journalImport;
  journalSchema: typeof journalSchema;
  journalSearch: typeof journalSearch;
  journalSync: typeof journalSync;
  "lib/accountSnapshots": typeof lib_accountSnapshots;
  "lib/assumedHoldings": typeof lib_assumedHoldings;
  "lib/authAllowlist": typeof lib_authAllowlist;
  "lib/cashEquivalents": typeof lib_cashEquivalents;
  "lib/compactHistory": typeof lib_compactHistory;
  "lib/compactPositions": typeof lib_compactPositions;
  "lib/dailyCloses": typeof lib_dailyCloses;
  "lib/homepageOidc": typeof lib_homepageOidc;
  "lib/homepagePortfolio": typeof lib_homepagePortfolio;
  "lib/homepageProjection": typeof lib_homepageProjection;
  "lib/homepageTransport": typeof lib_homepageTransport;
  "lib/journal": typeof lib_journal;
  "lib/mcp": typeof lib_mcp;
  "lib/oauthCallbackDiagnostics": typeof lib_oauthCallbackDiagnostics;
  "lib/portfolioAttribution": typeof lib_portfolioAttribution;
  "lib/recurrence": typeof lib_recurrence;
  "lib/recurrenceData": typeof lib_recurrenceData;
  "lib/scorecardMembers": typeof lib_scorecardMembers;
  "lib/scorecardStatus": typeof lib_scorecardStatus;
  "lib/signalConstants": typeof lib_signalConstants;
  "lib/signalStatus": typeof lib_signalStatus;
  "lib/snapshotBackfill": typeof lib_snapshotBackfill;
  "lib/snapshotCache": typeof lib_snapshotCache;
  linearIssues: typeof linearIssues;
  mcp: typeof mcp;
  mcpAuth: typeof mcpAuth;
  mcpScopes: typeof mcpScopes;
  "mcpTools/common": typeof mcpTools_common;
  "mcpTools/journal": typeof mcpTools_journal;
  "mcpTools/portfolio": typeof mcpTools_portfolio;
  "mcpTools/scorecards": typeof mcpTools_scorecards;
  "mcpTools/signals": typeof mcpTools_signals;
  "mcpTools/widgets": typeof mcpTools_widgets;
  migrations: typeof migrations;
  notes: typeof notes;
  onboarding: typeof onboarding;
  portfolio: typeof portfolio;
  portfolioLive: typeof portfolioLive;
  portfolioPositionCache: typeof portfolioPositionCache;
  portfolioSnapshotCache: typeof portfolioSnapshotCache;
  portfolioSync: typeof portfolioSync;
  portfolios: typeof portfolios;
  pullRequests: typeof pullRequests;
  scorecards: typeof scorecards;
  signals: typeof signals;
  tags: typeof tags;
  tasks: typeof tasks;
  users: typeof users;
  webhookForwards: typeof webhookForwards;
  widgetData: typeof widgetData;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  betterAuth: import("@convex-dev/better-auth/_generated/component.js").ComponentApi<"betterAuth">;
  migrations: import("@convex-dev/migrations/_generated/component.js").ComponentApi<"migrations">;
};
