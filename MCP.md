# Tasky MCP Architecture

This document explains how Tasky's MCP server is wired today and why key design choices were made, so follow-up work (dynamic scopes, new MCP tools) can be done safely.

## Goals

- Expose Tasky data/actions to MCP clients through a single authenticated endpoint.
- Use OAuth 2.1 + OIDC metadata that standard MCP clients (including Cursor) can consume.
- Keep data access user-scoped and least-privilege by checking scopes before tool execution.
- Keep tool implementations inside Convex queries/mutations so business logic remains centralized.

## High-level Components

### 1) Auth + OAuth configuration (`convex/auth.ts`)

- Better Auth is the source of truth for OAuth/OIDC, sessions, and JWT token issuance.
- MCP support is enabled via Better Auth's `mcp` plugin.
- `oauthScopes` declares currently supported scopes:
  - identity/session scopes: `openid`, `profile`, `email`, `offline_access`
  - capability scopes: `tasks:read`, `tasks:write`, `signals:read`, `signals:write`, `widgets:read`, `widgets:write`, `portfolio:read`
- `defaultScope` is currently `openid offline_access tasks:read`.
- Dynamic client registration is enabled (`allowDynamicClientRegistration: true`).
- Registered clients that no consent or token refers to are deleted by a weekly
  cron (`mcpAuth.pruneClients`) once they are a day old. Such a client must
  register again before it can authorize.

Why this design:

- Better Auth handles standards compliance and token plumbing.
- Tasky keeps custom logic focused on resource authorization and tool behavior, not OAuth protocol details.

### 2) HTTP route wiring (`convex/http.ts`)

The Convex router exposes:

- MCP resource endpoint: `/api/mcp` (`GET`/`POST`/`DELETE`)
- Protected resource metadata:
  - `/.well-known/oauth-protected-resource`
  - `/api/auth/.well-known/oauth-protected-resource`
- Authorization server metadata:
  - `/.well-known/oauth-authorization-server`
  - `/api/auth/.well-known/oauth-authorization-server`
- OIDC compatibility endpoints:
  - `/api/auth/.well-known/openid-configuration`
  - `/api/auth/jwks`

Why this design:

- Keeps primary and compatibility metadata paths available for varied MCP/OAuth clients.
- Allows clients to discover auth and token requirements without Tasky-specific setup.

### 3) MCP JSON-RPC handler (`convex/mcp.ts`)

`mcpServerHandler` is the central server entrypoint.

- Wrapped in `withMcpAuth(...)`, which authenticates bearer tokens and yields `session`.
- Handles core JSON-RPC methods:
  - `initialize`
  - `notifications/initialized`
  - `tools/list`
  - `tools/call`
- Existing task/capture tools remain in `getToolsList()`; modular tool descriptors and handlers live under `convex/mcpTools/`.
- `tools/call` performs:
  1. Tool name check
  2. Scope check
  3. Argument parsing/normalization
  4. Convex query/mutation execution
  5. MCP-formatted response (`result.content` text payload)

Why this design:

- Declarative handler registration keeps tool behavior auditable without adding another whitelist/dispatch branch for every tool.
- JSON-RPC error codes are returned in one place, improving client interoperability.

### 4) Scope parsing helpers (`convex/mcpScopes.ts`)

Current scope model includes:

- Capability scopes (`tasks:read`, `tasks:write`, `signals:read`, `signals:write`, `widgets:read`, `widgets:write`, `portfolio:read`)
- Resource constraint scope prefix: `tag:root=<tagId>`

Current behavior:

- Scope string is split by whitespace.
- Authorization checks are exact-match (`hasRequiredScope`).
- One `tag:root=` scope is parsed (first matching value).

Why this design:

- Simple now, easy to evolve toward richer policy logic without touching every tool.

### 5) Tool data operations (`convex/tasks.ts`)

`listForMcp` is an internal query used by `readTasks`.

- Inputs: `userId`, optional `statuses`, optional `includeClosed`, optional `tagRootId`, optional `searchQuery`, optional `filterTag`, optional `excludeTags`.
- Default behavior returns only open statuses unless `includeClosed` or explicit statuses are supplied.
- Optional `searchQuery` uses Convex full-text search (`search_content`) on task content.
- Optional `tagRootId` constrains results to a tag subtree via `childrenRecursive`.
- Optional `filterTag` resolves the closest matching user tag (trimmed/lowercased matching) and constrains results to that tag subtree.
- Optional `excludeTags` removes tasks tagged with any of the named tags or their descendants, after all other filters.
- Results are sorted by the task `orderKey` fractional index. Legacy tasks without
  a key fall back to newest-first until the backfill migration runs.
- Returns task fields plus attachment details:
  - `agents`: full agent docs (including `_id`, `externalId`, `link`, `title`, `status`, sync metadata)
  - `pullRequests`: full pull request docs plus `normalized` URL parse details when available

`updateFromMcp` is an internal mutation used by `updateTask`.

- Inputs:
  - required: `userId`, `id` (task id)
  - partial task fields: `content`, `status`, `priority`, `dueDate`
  - ordering: `beforeTaskId` or `afterTaskId` (mutually exclusive)
  - attachment operations:
    - `addAgent` (single string: `bc-...` or Cursor agent URL)
    - `removeAgentById` (agent doc id returned by `readTasks`)
    - `addPullRequestByUrl` (single GitHub PR URL string)
    - `removePullRequestByUrl` (single GitHub PR URL string)
- `dueDate` format:
  - `YYYY-MM-DD` to set
  - `null` to clear
- Patch behavior is additive/default-preserving:
  - omitted fields are not changed
  - add operations are additive
  - removals happen only when explicitly requested
  - ordering keys are generated by the server; MCP clients only identify a neighbor

Why this design:

- Keeps MCP transport concerns in `convex/mcp.ts` and data logic in task domain code.
- Ensures updates are explicit and non-destructive by default.

### 6) Frontend OAuth bridge pages

- Login bridge: `src/app/oauth/login/page.tsx`
- Consent UI: `src/app/oauth/consent/page.tsx`
- Continue endpoint: `src/app/api/oauth/mcp/continue/route.ts`

These pages/route exist to make the MCP OAuth flow work smoothly across frontend and Convex auth domains.

Why this design:

- Preserves normal app sign-in UX.
- Safely forwards the Better Auth cookie to continue authorization.
- Validates the target authorize URL before proxying to reduce abuse risk.

## End-to-end Request Flow

1. MCP client discovers metadata and authorization server details from Convex endpoints.
2. User signs in and grants scopes via Tasky login/consent pages.
3. Client receives token for `aud = /api/mcp` resource.
4. Client sends JSON-RPC request to `/api/mcp`.
5. `withMcpAuth` authenticates token and provides `session.scopes`.
6. Tool dispatch in `tools/call` checks scopes and runs internal Convex logic.
7. Response is returned as MCP JSON-RPC result content.

## Current Tool Contracts

### `readTasks` (`tasks:read`)

Input:

- `includeClosed?: boolean`
- `statuses?: Array<"not_started" | "in_progress" | "blocked" | "closed">`
- `searchQuery?: string`
- `filterTag?: string`
  - Matching behavior: both query and tag names are trimmed/lowercased; closest match is selected by priority (exact > prefix > contains variants), then tie-broken by name-length difference.
- `excludeTags?: string[]`
  - Leaves out tasks that have any of these tags or a tag nested under them. Untagged tasks are kept.
  - Names must match an existing tag exactly after trimming and lowercasing; an unknown name returns an error rather than being ignored.
  - Combines with `filterTag`, `searchQuery`, and `statuses`.

Output:

- Task list including core task fields, `tags` (tag names only), `agents`, and `pullRequests`.

### `createTask` (`tasks:write`)

Input:

- `content: string` (required)
- `tags?: string[]`
  - Assigns existing tags by name; matching trims whitespace and uses an exact, case-insensitive fallback only when unambiguous.
- Optional task fields:
  - `status?: "not_started" | "in_progress" | "agent_running" | "blocked" | "closed"`
  - `priority?: "triage" | "low" | "medium" | "high" | "urgent"`
  - `dueDate?: "YYYY-MM-DD" | null`
- Optional attachment operations:
  - `addAgent?: string`
  - `addPullRequestByUrl?: string`
  - `addLinearIssueByUrl?: string`

Notes:

- Tags must already exist for the authenticated user.
- A tag-scoped token assigns its root tag when `tags` is omitted. If `tags` is supplied, at least one selected tag must remain in that scope.

### `updateTask` (`tasks:write`)

Input:

- `taskId: string` (required)
- Optional task patches:
  - `content?: string`
  - `tags?: string[]`
  - `status?: "not_started" | "in_progress" | "agent_running" | "blocked" | "closed"`
  - `priority?: "triage" | "low" | "medium" | "high" | "urgent"`
  - `dueDate?: "YYYY-MM-DD" | null`
  - `beforeTaskId?: string`
  - `afterTaskId?: string`
- Optional attachment operations:
  - `addAgent?: string`
  - `removeAgentById?: string`
  - `addPullRequestByUrl?: string`
  - `removePullRequestByUrl?: string`

Notes:

- At least one update field/operation is required.
- `beforeTaskId` and `afterTaskId` are mutually exclusive and move the task
  immediately beside the referenced task in the global manual order.
- `tags` replaces the complete tag set; pass `[]` to clear tags when the token is not tag-scoped.
- Tags must already exist for the authenticated user. A tag-scoped token must leave at least one selected tag in its allowed scope.
- `removeAgentById` should use agent ids from `readTasks`.
- Tool schema includes docs for due-date format and clear semantics.

### `readSignals` (`signals:read`)

Returns the authenticated user's active activity/inventory signals ordered by
attention. Optional `kind`, `tagId`, and `attention` filters are supported.
`tagId` includes signals assigned to descendant tags. The result contains
`signals` with hydrated tag names/colors and `availableTags`, which supplies the
IDs needed by filters and manage operations. `now` and `soonWindowMs` can be
supplied for deterministic evaluation. Activity signals can use a rolling
`recency` target or a daily/weekly completion-count `period` target. Activities
can also declare `measurementFields` chosen from `weight`, `reps`, `sets`,
`durationSeconds`, and `distance`.

### `readSignalHistory` (`signals:read`)

Returns a cursor-paginated signal history, newest first. Activity entries include
their note and structured measurements. Supply `signalId`; `numItems` defaults
to 50 and is capped at 100. Pass the returned `continueCursor` as `cursor` to
load the next page.

### `recordSignal` (`signals:write`)

Records `activity.occurred`, `inventory.adjusted`, or `inventory.set` for a
signal ID. `idempotencyKey` is required; replaying the same operation returns
the original entry without applying it again. An activity occurrence accepts
`measurements` with the fields configured on the signal. Weight is stored in
pounds, distance in miles, and duration in seconds.

### `manageSignalEntry` (`signals:write`)

Updates or deletes an activity occurrence. `activity.update` can replace its
effective time, note, and measurements; use `null` to clear optional note or
measurements. `activity.delete` removes the entry. Both operations recompute the
signal's cached latest occurrence, and tag-root restrictions are enforced.

### `manageSignal` (`signals:write`)

Creates activity/inventory signals, updates kind-specific configuration, and
archives or restores a signal. Creates require `tagIds` (an empty array is
allowed), while updates can replace tags by supplying `tagIds`. Inventory flows
are signed fixed-day projections rather than scheduled writes. Activity
`target` values are either `{ type: "recency", dueAfterMs }` or
`{ type: "period", period: "day" | "week" | "month", targetCount }`; `targetCount` 0
keeps the period window for completion without making the signal due. Omit
the target to retain history without a reset window. Activity create/update operations can
set `measurementFields`; selected fields are required on newly recorded
occurrences. Each returned signal includes `evaluation.ratio`,
`evaluation.isComplete`, and `scorecards` membership (`id`, `name`, `role`).

### `readScorecards` (`signals:read`)

Returns the authenticated user's active scorecards with member breakdowns and
rollup completion (`evaluation.ratio`, `evaluation.isComplete`,
`optionalDoneCount`, `count`). Without `targetCount`, `count` is
`floor(optionalDoneCount / optionalQuota)` when quota is greater than 0,
otherwise 1 if the card is complete, and the card is complete when every
required member is complete and at least `optionalQuota` optional members are
complete. With `targetCount`, each member contributes its period
`completedCount`, nested card `count`, or 1 if complete; the card is complete
when requireds are done and the sum reaches `targetCount`, and `count` is that
sum. Optional `scorecardId` reads one scorecard (including archived). Optional
`tagId` includes scorecards tagged with that tag or any descendant. `now` and
`soonWindowMs` can be supplied for deterministic evaluation. Members may be
signals or other scorecards.

### `manageScorecard` (`signals:write`)

Creates, updates, archives, or restores a scorecard. Creates require `name`,
`tagIds`, `members`, and `optionalQuota`. Optional `targetCount` is a session
goal (positive integer). Members are an ordered list of
`{ type?: "signal", signalId, role }` or
`{ type: "scorecard", scorecardId, role }`. Nested scorecards cannot form a
cycle. Updates may replace name, tags, members, quota, or `targetCount`
(`null` clears it). `optionalQuota` cannot exceed the number of optional
members. Tag-root tokens constrain list/create to that subtree and prevent
updates from leaving it.

### `readWidgetData` (`widgets:read`)

Returns the authenticated user's newest row for a registered widget kind, or
`null` when none exists. The result contains the server-generated row ID,
creation time, kind/version, and parsed data.

### `readPortfolioSnapshots` (`portfolio:read`)

Returns the daily account snapshots described in
[docs/portfolio-snapshots.md](docs/portfolio-snapshots.md), combined across
accounts. The tool is only listed for sessions that were granted
`portfolio:read`, so existing connections must re-authorize to see it.

Arguments are all optional: `startDate` and `endDate` (`YYYY-MM-DD`, defaulting
to the 30 days ending today), `portfolio` (a portfolio name; omitted means every
configured portfolio), `tickers` (restricts holdings and changes; `""` is cash),
and `detail`:

- `changes` (default): daily totals, plus one row per holding for the window.
- `totals`: daily totals only.
- `holdings`: also lists every holding on every day. This is large.

Each `changes` row splits the holding's change in value into `priceEffect` (the
price moved) and `quantityEffect` (shares were bought, sold, or otherwise
changed). The two always sum to `endValue - startValue`. Cash and positions
without a share count have no price, so their whole change is a
`quantityEffect`. Only days where every account in scope has a snapshot are
returned.

### `readPortfolioLoads` (`tasks:read`)

Lists recent portfolio page loads for diagnosing slowness and usage, newest
first, with a summary per client and kind. Takes an optional `hours` (default
24, at most 720). Sizes are approximate. It never returns holdings or amounts,
and names portfolios only when the session also has `portfolio:read`.

### `publishWidgetData` (`widgets:write`)

Publishes an immutable data row for a registered widget kind. The server
generates the row ID, and homepage/mobile clients select the newest row by
authenticated user and kind. Registered contracts:

- `briefing@2`: `{ data: { date, markdown } }`
- `weather@1`: `{ data: { location, units, current, forecast, forecastObservedAt, forecastFetchedAt?, hourly?, hourlyFetchedAt?, attributionUrl } }`
- `on-this-day@1`: `{ data: { date, markdown } }`
- `strava@1`: `{ data: { latestRun, latestRide } }`
- `releases@1`: `{ data: { asOf, releases } }`
- `recurring-expenses@1`: `{ data: { asOf, currency, upcomingExpenses, monthlyTotals } }`

The briefing payload is:

```json
{
  "kind": "briefing",
  "schemaVersion": 2,
  "data": {
    "date": "2026-10-08",
    "markdown": "## Calendar\n\n- 11:00–12:00 Haircut\n\n## Tasks\n\n- Review the launch plan"
  },
  "idempotencyKey": "briefing:2026-10-08:morning"
}
```

`date` is the local calendar date the report is for. Keep the report title and
date out of `markdown`; homepage and mobile clients render the structured date.
Stored `briefing@1` rows remain readable, but new publications must use version
2.

The weather payload supports a different location on each forecast day:

```json
{
  "kind": "weather",
  "schemaVersion": 1,
  "data": {
    "location": "New York, NY",
    "units": "F",
    "current": {
      "temperature": 68,
      "description": "Partly sunny",
      "observedAt": 1791993600000,
      "isDay": true
    },
    "forecast": [
      {
        "date": "2026-10-15T07:00:00-04:00",
        "location": "Boston, MA",
        "high": 64,
        "low": 49,
        "description": "Cloudy",
        "rainProbability": 25
      }
    ],
    "forecastObservedAt": 1791993600000,
    "forecastFetchedAt": 1791993600000,
    "attributionUrl": "https://www.accuweather.com/"
  },
  "idempotencyKey": "weather:2026-10-14T16:00Z"
}
```

Each forecast day's `location` is optional. Web and mobile display it when
present and otherwise fall back to the top-level `location`.

The on-this-day payload is:

```json
{
  "kind": "on-this-day",
  "schemaVersion": 1,
  "data": {
    "date": "2026-10-08",
    "markdown": "- **2021:** Moved into a new apartment.\n- **2024:** Ran along the river."
  },
  "idempotencyKey": "on-this-day:2026-10-08"
}
```

`date` is the local calendar date the retrospective is for. `markdown` should
be a concise bullet list of facts sourced from journal entries on that month
and day in prior years. Include the source year in each bullet. Raw HTML is not
supported.

Each Strava activity requires:

- `sport`: `"run"` or `"ride"` as appropriate
- `activityUrl`: canonical `https://www.strava.com/activities/{id}` link
- `startedAt`: Strava `start_date`
- `distanceMeters`: Strava `distance`
- `movingTimeSeconds`: Strava `moving_time`
- `averageSpeedMetersPerSecond`: Strava `average_speed`

It can also include `elapsedTimeSeconds` from `elapsed_time`,
`totalElevationGainMeters` from `total_elevation_gain`,
`averagePowerWatts` from `average_watts`, and `averageHeartRateBpm` from
`average_heartrate`. Keep source values in meters, seconds, meters per second,
watts, and BPM; clients format miles, elevation in feet, run pace, and ride
speed. Power is displayed only for rides, and optional stats are hidden when
absent. Activity titles and raw Strava responses are not part of the contract.

The upcoming-releases payload is:

```json
{
  "kind": "releases",
  "schemaVersion": 1,
  "data": {
    "asOf": "2026-10-04",
    "releases": [
      {
        "kind": "tv",
        "title": "Blue Eye Samurai",
        "detail": "Season 2",
        "releaseDate": "2027-01"
      },
      {
        "kind": "movie",
        "title": "The Deceased Empress' Treasure",
        "releaseDate": "2026-12-11"
      }
    ]
  },
  "idempotencyKey": "releases:2026-10-04"
}
```

`asOf` is the agent's collection date. Include at most 24 upcoming, dated
entries. `kind` is `"tv"` or `"movie"`; `detail` is an optional season or
installment label. `releaseDate` accepts an exact `YYYY-MM-DD` date or `YYYY-MM`
when only the month is known. Exclude undated and catch-up entries. Clients
filter expired entries against the viewer's local date, sort them soonest
first, and render up to eight, so a weekly publication remains correct each
day.

The recurring-expenses payload is:

```json
{
  "kind": "recurring-expenses",
  "schemaVersion": 1,
  "data": {
    "asOf": "2026-10-04",
    "currency": "USD",
    "upcomingExpenses": [
      {
        "name": "Cloud storage",
        "monthlyAmount": 2.99,
        "category": "Software",
        "nextPaymentDate": "2026-10-05"
      }
    ],
    "monthlyTotals": {
      "month": "2026-10",
      "byCategory": [
        { "category": "Housing", "totalMonthlyAmount": 3200 },
        { "category": "Software", "totalMonthlyAmount": 42.98 }
      ]
    }
  },
  "idempotencyKey": "recurring-expenses:2026-10-04"
}
```

Include at most 40 upcoming expenses and 24 unique category totals. Amounts are
normalized monthly USD amounts, including expenses that bill on a different
cadence. Clients keep payments dated from the viewer's current local day through
seven days ahead, sorted by payment date. The `Housing` category total is
accepted and retained but currently hidden from both rendered clients; a housing
expense due soon still appears in the upcoming-payment list.

An optional `idempotencyKey` deduplicates retries (for example,
`briefing:2026-10-08:morning`, `on-this-day:2026-10-08`, `strava:2026-10-04`, or
`releases:2026-10-04`, or `recurring-expenses:2026-10-04`) and cannot be reused with different data. The MCP input
JSON Schema is generated from the same strict Zod schema used at write time,
and validation errors include every failing field path.

## Architectural Decisions and Trade-offs

### Better Auth plugin-first strategy

Decision:

- Use Better Auth's `mcp`, `jwt`, and Convex adapters rather than implementing OAuth/OIDC manually.

Trade-off:

- Faster implementation and standards correctness, but constrained by plugin behavior and extension points.

### Single MCP endpoint with internal tool router

Decision:

- Route all tool calls through `/api/mcp` and dispatch by tool name in app code.

Trade-off:

- Centralized validation and observability, but requires keeping tool schemas + dispatch logic synchronized.

### Scope checks in server entrypoint

Decision:

- Perform scope authorization before running domain queries/mutations.

Trade-off:

- Prevents accidental privilege escalation; however, more advanced policies (field-level/resource-level) need additional infrastructure.

### Tag-root scoping encoded as scope string

Decision:

- Model resource scoping as `tag:root=<tagId>`.

Trade-off:

- Lightweight and easy to issue; currently only one root is honored and parser is intentionally minimal.

## Follow-up Work: Dynamic Scopes

The repo currently has foundational pieces for dynamic/resource scopes, but enforcement remains intentionally simple.

Recommended next steps:

1. Define dynamic scope contract

- Decide canonical grammar for resource scopes beyond `tag:root=...` (single vs multiple roots, future resources).
- Decide conflict behavior (intersection vs union) when multiple resource scopes are present.

2. Expand parser and validation in `mcpScopes`

- Parse all supported dynamic scopes into typed structures (not just a single optional value).
- Reject malformed dynamic scopes explicitly (and surface clear errors).

3. Centralize policy checks

- Evolve `hasRequiredScope` into capability + resource evaluation helpers.
- Keep tool handlers declarative, for example: "requires capability X and resource predicate Y".

4. Ensure token issuance matches requested scopes

- Verify consent + grant logic honors and persists dynamic scopes as requested.
- Add tests for round-tripping dynamic scopes from request -> token -> runtime session.

5. Add focused test coverage

- Unit tests for parser/policy.
- Integration tests for token scopes gating `tools/call`.
- Regression tests for invalid/forged scope strings.

Design note:

- Prefer "default deny" when dynamic scopes are present but unparsable.

## Follow-up Work: Adding New MCP Tools/Endpoints

When adding a new MCP tool (for example `createTask`):

1. Add scope and policy

- Add/confirm capability scope in `oauthScopes` and `mcpScopes`.
- Decide whether resource scopes (tag constraints, etc.) should apply.

2. Add a tool descriptor under `convex/mcpTools/`

- Keep input schema strict (`additionalProperties: false`).
- Ensure argument names/types mirror the eventual Convex call.

3. Register the tool handler

- Validate tool name, required scope(s), and arguments.
- Return JSON-RPC error codes for not found, unauthorized, or invalid input.

4. Implement domain operation

- Prefer a dedicated internal query/mutation for MCP usage if output/input differs from app UI behavior.
- Keep returned payload minimal and stable.

5. Update docs and verification

- Update `README.md` scopes/tools section.
- Validate flow from auth -> consent -> `tools/list` -> `tools/call`.

If adding a non-tool endpoint:

- Register route in `convex/http.ts`.
- Add CORS behavior intentionally (metadata endpoints are broadly consumable; mutation endpoints may need stricter handling).
- Keep endpoint purpose distinct from JSON-RPC tool operations.

## Testing and Verification Checklist

- Metadata discovery endpoints respond with expected JSON and CORS headers.
- OAuth login + consent flow completes from MCP client.
- Access token contains expected scopes.
- `tools/list` shows expected tools and schemas.
- `tools/call`:
  - succeeds with valid scope + args
  - fails with clear error on missing scope
  - fails safely on malformed args
- Resource scope constraints (for example `tag:root`) are enforced.

## Current Known Gaps / Intentional Limits

- Dynamic/resource scope handling is intentionally basic.
- `readTasks` returns JSON as text content; richer typed MCP content can be added later if needed.

## Practical Extension Guidelines

- Keep auth/protocol concerns in `auth.ts` + `mcp.ts`; keep data logic in domain modules.
- Add explicit scope checks for every new tool, even if "obvious".
- Favor backward-compatible schema evolution (new optional args over breaking changes).
- Add tests before broadening scope semantics.

## Ask Claude

`confirmAskClaude({ code })` confirms a connector check started from Settings →
Ask Claude. `answerAskClaude({ askId, answer })` sends the plain-text answer
(at most 8,000 characters) to an Ask Claude request back to the user. Neither
needs a scope: each acts only on the calling session's own user. See
`docs/ask-claude.md`.
