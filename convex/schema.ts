import { journalTables } from "./journalSchema";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// Task status and priority literals
export const taskStatusValues = [
  "not_started",
  "in_progress",
  "agent_running",
  "blocked",
  "closed",
] as const;
export const taskPriorityValues = [
  "triage",
  "low",
  "medium",
  "high",
  "urgent",
] as const;

// TypeScript types derived from the arrays
export type TaskStatus = (typeof taskStatusValues)[number];
export type TaskPriority = (typeof taskPriorityValues)[number];

export const taskStatus = v.union(
  v.literal("not_started"),
  v.literal("in_progress"),
  v.literal("agent_running"),
  v.literal("blocked"),
  v.literal("closed"),
);

export const taskPriority = v.union(
  v.literal("triage"),
  v.literal("low"),
  v.literal("medium"),
  v.literal("high"),
  v.literal("urgent"),
);

export const apiKeyTypeValues = [
  "github",
  "linear",
  "cursor_agent_sdk",
  "accuweather", // Legacy stored rows only; weather now uses widgetData.
  "portfolio_airtable_api_key",
  "portfolio_airtable_base_id",
  "portfolio_schwab_positions_view_id",
  "portfolio_schwab_brokerage_account_record_id",
  "portfolio_reset_date",
] as const;
export type ApiKeyType = (typeof apiKeyTypeValues)[number];

export const apiKeyType = v.union(
  v.literal("github"),
  v.literal("linear"),
  v.literal("cursor_agent_sdk"),
  v.literal("accuweather"), // Retained until existing encrypted rows are removed.
  v.literal("portfolio_airtable_api_key"),
  v.literal("portfolio_airtable_base_id"),
  v.literal("portfolio_schwab_positions_view_id"),
  v.literal("portfolio_schwab_brokerage_account_record_id"),
  v.literal("portfolio_reset_date"),
);

export const linearWorkflowStateTypeValues = [
  "triage",
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
] as const;
export type LinearWorkflowStateType =
  (typeof linearWorkflowStateTypeValues)[number];

export const linearWorkflowStateType = v.union(
  v.literal("triage"),
  v.literal("backlog"),
  v.literal("unstarted"),
  v.literal("started"),
  v.literal("completed"),
  v.literal("canceled"),
);

// Event action discriminated union -- keyed by `type`, entity type encoded in prefix
export const eventAction = v.union(
  // Capture actions
  v.object({ type: v.literal("capture.created") }),
  v.object({ type: v.literal("capture.completed") }),
  v.object({ type: v.literal("capture.uncompleted") }),
  v.object({ type: v.literal("capture.filed_as_task") }),
  v.object({ type: v.literal("capture.filed_as_note") }),
  v.object({ type: v.literal("capture.edited") }),
  v.object({ type: v.literal("capture.deleted") }),
  // Task actions
  v.object({ type: v.literal("task.created") }),
  v.object({
    type: v.literal("task.status_changed"),
    from: taskStatus,
    to: taskStatus,
  }),
  v.object({
    type: v.literal("task.priority_changed"),
    from: taskPriority,
    to: taskPriority,
  }),
  v.object({ type: v.literal("task.edited") }),
  v.object({ type: v.literal("task.deleted") }),
  // Note actions
  v.object({ type: v.literal("note.created") }),
  v.object({ type: v.literal("note.edited") }),
  v.object({ type: v.literal("note.deleted") }),
  // Agent actions
  v.object({ type: v.literal("agent.created") }),
  v.object({ type: v.literal("agent.deleted") }),
  // Pull request actions
  v.object({ type: v.literal("pull_request.created") }),
  v.object({ type: v.literal("pull_request.deleted") }),
  // Linear issue actions
  v.object({ type: v.literal("linear_issue.created") }),
  v.object({ type: v.literal("linear_issue.deleted") }),
  // API key actions
  v.object({ type: v.literal("api_key.created") }),
  v.object({ type: v.literal("api_key.deleted") }),
);

export type EventAction = typeof eventAction.type;
export const eventSource = v.union(v.literal("APP"), v.literal("MCP"));
export type EventSource = "APP" | "MCP";

export const widgetKind = v.union(
  v.literal("briefing"),
  v.literal("weather"),
  v.literal("on-this-day"),
  v.literal("strava"),
  v.literal("releases"),
  v.literal("recurring-expenses"),
);

export const signalAttention = v.union(
  v.literal("ok"),
  v.literal("soon"),
  v.literal("due"),
  v.literal("unknown"),
);

export const signalSource = v.union(
  v.literal("mobile"),
  v.literal("mcp"),
  v.literal("import"),
);

export const signalProvenance = v.object({
  system: v.literal("dailies"),
  entityId: v.string(),
  eventId: v.string(),
});

export const inventoryThreshold = v.object({
  value: v.number(),
  comparison: v.union(v.literal("atOrBelow"), v.literal("atOrAbove")),
});

export const inventoryFlow = v.object({
  amount: v.number(),
  everyDays: v.number(),
});

export const activityPeriod = v.union(
  v.literal("day"),
  v.literal("week"),
  v.literal("month"),
);

export const calendarSchedule = v.object({
  rrule: v.string(),
  startDate: v.string(),
  due: v.union(
    v.object({
      type: v.literal("evenly_spaced"),
    }),
    v.object({
      type: v.literal("weekdays"),
      weekdays: v.array(v.number()),
    }),
  ),
});

export const activityTarget = v.union(
  v.object({
    type: v.literal("recency"),
    dueAfterMs: v.number(),
  }),
  v.object({
    type: v.literal("period"),
    period: activityPeriod,
    targetCount: v.number(),
  }),
  v.object({
    type: v.literal("schedule"),
    schedule: calendarSchedule,
    targetCount: v.number(),
  }),
);

export const activityMeasurementField = v.union(
  v.literal("weight"),
  v.literal("reps"),
  v.literal("sets"),
  v.literal("durationSeconds"),
  v.literal("distance"),
);

export const activityMeasurements = v.object({
  weight: v.optional(v.number()),
  reps: v.optional(v.number()),
  sets: v.optional(v.number()),
  durationSeconds: v.optional(v.number()),
  distance: v.optional(v.number()),
});

export const signalModel = v.union(
  v.object({
    kind: v.literal("activity"),
    target: v.optional(activityTarget),
    measurementFields: v.optional(v.array(activityMeasurementField)),
    lastOccurredAt: v.optional(v.number()),
  }),
  v.object({
    kind: v.literal("inventory"),
    unit: v.string(),
    threshold: inventoryThreshold,
    flow: v.optional(inventoryFlow),
    confirmedQuantity: v.number(),
    confirmedAt: v.number(),
    nextFlowAt: v.optional(v.number()),
  }),
);

export const scorecardMemberRole = v.union(
  v.literal("required"),
  v.literal("optional"),
);

export const scorecardMemberInput = v.union(
  v.object({
    type: v.optional(v.literal("signal")),
    signalId: v.id("signals"),
    role: scorecardMemberRole,
  }),
  v.object({
    type: v.literal("scorecard"),
    scorecardId: v.id("scorecards"),
    role: scorecardMemberRole,
  }),
);

export const scorecardMember = v.union(
  v.object({
    type: v.literal("signal"),
    signalId: v.id("signals"),
    role: scorecardMemberRole,
  }),
  v.object({
    type: v.literal("scorecard"),
    scorecardId: v.id("scorecards"),
    role: scorecardMemberRole,
  }),
);

export const signalEntryOperation = v.union(
  v.object({
    type: v.literal("activity.occurred"),
    note: v.optional(v.string()),
    measurements: v.optional(activityMeasurements),
  }),
  v.object({
    type: v.literal("inventory.adjusted"),
    amount: v.number(),
    resultingQuantity: v.number(),
  }),
  v.object({
    type: v.literal("inventory.set"),
    quantity: v.number(),
    previousQuantity: v.number(),
  }),
);

export const webhookForwardSource = v.union(
  v.literal("generic"),
  v.literal("strava"),
);
export const stravaAspectType = v.union(
  v.literal("create"),
  v.literal("update"),
  v.literal("delete"),
);
export const webhookDeliveryStatus = v.union(
  v.literal("pending"),
  v.literal("delivered"),
  v.literal("failed"),
);

// Note: better-auth manages its own tables (users, sessions, accounts, verifications)
// through the component. Our app tables use string userId to reference better-auth users.
export default defineSchema({
  ...journalTables,
  mcpRefreshClaims: defineTable({ tokenHash: v.string(), expiresAt: v.number() }).index("by_hash", ["tokenHash"]).index("by_expiry", ["expiresAt"]),
  userSettings: defineTable({
    userId: v.string(),
    timezone: v.string(),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  homepageEnrollments: defineTable({
    userId: v.string(), timezone: v.string(), enabled: v.boolean(),
    revision: v.number(), nextRunAt: v.number(), attempt: v.number(),
    pendingBody: v.optional(v.string()), pendingExportId: v.optional(v.string()),
    // Content hashes ignore per-run timestamps, so an unchanged export can be
    // confirmed instead of re-sent.
    pendingHash: v.optional(v.string()), deliveredHash: v.optional(v.string()),
    lastSuccessAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
    // Moved to homepagePortfolioSnapshots; read only until the next change.
    portfolioSnapshot: v.optional(v.string()),
    exportRequested: v.optional(v.boolean()),
    priceSyncStartedAt: v.optional(v.number()),
  }).index("by_user", ["userId"]).index("by_enabled_next_run", ["enabled", "nextRunAt"]),
  // Kept out of the enrollment, which is read and rewritten on every run.
  homepagePortfolioSnapshots: defineTable({
    enrollmentId: v.id("homepageEnrollments"),
    snapshot: v.string(),
  }).index("by_enrollment", ["enrollmentId"]),
  widgetData: defineTable({
    userId: v.string(),
    kind: widgetKind,
    schemaVersion: v.number(),
    dataJson: v.string(),
    idempotencyKey: v.optional(v.string()),
  })
    // Convex indexes implicitly end in _creationTime, so descending order on
    // this index returns the newest row for a user's widget kind.
    .index("by_user_kind", ["userId", "kind"])
    .index("by_user_kind_idempotency", [
      "userId",
      "kind",
      "idempotencyKey",
    ]),
  portfolios: defineTable({
    userId: v.string(),
    name: v.string(),
    airtableViewId: v.string(),
    startDate: v.string(),
    isDefault: v.boolean(),
    displayOrder: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_view", ["userId", "airtableViewId"]),
  // A cache of Airtable account snapshots: one document per account and
  // month, so years of daily history can be read without paging Airtable.
  // `data` is compact text written by convex/lib/snapshotCache.ts.
  portfolioSnapshotArchive: defineTable({
    userId: v.string(),
    accountRecordId: v.string(),
    month: v.string(), // YYYY-MM
    data: v.string(),
  }).index("by_user_account_month", ["userId", "accountRecordId", "month"]),
  // Positions as last read from Airtable, one row per portfolio view. The
  // records themselves are kept apart so that reading only a view's accounts
  // or freshness stays small.
  portfolioPositionViews: defineTable({
    userId: v.string(),
    baseId: v.string(),
    viewId: v.string(),
    fetchedAt: v.number(),
    contentHash: v.string(),
    accountRecordIds: v.array(v.string()),
    recordsId: v.id("portfolioPositionRecords"),
  }).index("by_user_view", ["userId", "viewId"]),
  portfolioPositionRecords: defineTable({
    userId: v.string(),
    data: v.string(),
  }),
  // Market closes from before some account's first snapshot, one row per
  // ticker, with a close per weekday. Holds no amounts and no owner.
  portfolioDailyCloses: defineTable({
    ticker: v.string(),
    from: v.string(),
    through: v.string(),
    closes: v.array(v.number()),
    fetchedAt: v.number(),
  }).index("by_ticker", ["ticker"]),
  // One row per portfolio load, kept for a month, to see what was asked for
  // and what it cost. Never holds amounts or tickers.
  portfolioLoads: defineTable({
    userId: v.string(),
    at: v.number(),
    kind: v.union(v.literal("snapshot"), v.literal("history")),
    client: v.union(v.literal("web"), v.literal("ios"), v.literal("unknown")),
    portfolioIds: v.array(v.string()),
    allPortfolios: v.boolean(),
    startDate: v.optional(v.string()),
    status: v.string(),
    durationMs: v.number(),
    airtableRequests: v.number(),
    /** Approximate cached bytes read from Convex to answer it. */
    convexBytes: v.number(),
    responseBytes: v.number(),
  })
    .index("by_user_at", ["userId", "at"])
    .index("by_at", ["at"]),
  // Superseded by portfolioSnapshotArchive. Emptied when a user's cache is
  // next built; the table can be dropped once it has no rows.
  portfolioSnapshotMonths: defineTable({
    userId: v.string(),
    accountRecordId: v.string(),
    month: v.string(), // YYYY-MM
    days: v.array(
      v.object({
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
          }),
        ),
      }),
    ),
  }).index("by_user_account_month", ["userId", "accountRecordId", "month"]),
  portfolioSnapshotCacheStates: defineTable({
    userId: v.string(),
    // The Airtable base the cache was built from; another base starts over.
    baseId: v.string(),
    // Latest snapshot date cached so far.
    cachedThrough: v.string(),
    // When Airtable was last asked for newer days (ms).
    checkedAt: v.number(),
    // Which storage format the cache was built in; an older one starts over.
    format: v.optional(v.number()),
    // Set while the cache is being built and cannot be read yet (ms).
    buildStartedAt: v.optional(v.number()),
  }).index("by_user", ["userId"]),
  portfolioSyncStates: defineTable({
    userId: v.string(),
    lastSyncedAt: v.number(),
    syncLeaseId: v.optional(v.string()),
    syncStartedAt: v.optional(v.number()),
  }).index("by_user", ["userId"]),
  captures: defineTable({
    userId: v.string(),
    text: v.string(),
    completed: v.boolean(),
    statusUpdatedAt: v.optional(v.number()), // Unix timestamp (ms) of last status change, for analytics
  })
    .index("by_user", ["userId"])
    .index("by_user_completed", ["userId", "completed"]),

  notes: defineTable({
    userId: v.string(),
    content: v.string(), // Markdown content
    tagIds: v.array(v.id("tags")),
    createdFromCaptureId: v.optional(v.id("captures")), // Track source capture
    updatedAt: v.optional(v.number()), // Unix timestamp (ms) of last edit
  })
    .index("by_user", ["userId"])
    .searchIndex("search_content", {
      searchField: "content",
      filterFields: ["userId"],
    }),

  tasks: defineTable({
    userId: v.string(),
    content: v.string(), // Task description (Markdown)
    tagIds: v.array(v.id("tags")),
    hasTags: v.optional(v.boolean()),
    orderKey: v.optional(v.string()), // Fractional index for user-defined ordering
    status: taskStatus,
    priority: taskPriority,
    dueDate: v.optional(v.string()), // ISO date string (YYYY-MM-DD)
    createdFromCaptureId: v.optional(v.id("captures")), // Track source capture
    completedAt: v.optional(v.number()), // Unix timestamp (ms) when task was completed
    statusUpdatedAt: v.optional(v.number()), // Unix timestamp (ms) of last status change
  })
    .index("by_user", ["userId"])
    .index("by_user_order", ["userId", "orderKey"])
    .index("by_user_has_tags", ["userId", "hasTags"])
    .index("by_user_status", ["userId", "status"])
    .index("by_user_status_priority", ["userId", "status", "priority"])
    .index("by_user_status_due_date", ["userId", "status", "dueDate"])
    .index("by_user_status_status_updated_at", [
      "userId",
      "status",
      "statusUpdatedAt",
    ])
    .searchIndex("search_content", {
      searchField: "content",
      filterFields: ["userId"],
    }),

  taskTags: defineTable({
    userId: v.string(),
    taskId: v.id("tasks"),
    tagId: v.id("tags"),
  })
    .index("by_user_task", ["userId", "taskId"])
    .index("by_user_tag", ["userId", "tagId"]),

  agents: defineTable({
    userId: v.string(),
    taskId: v.id("tasks"),
    externalId: v.string(), // External system identifier; must be unique per user across all tasks
    link: v.string(),
    title: v.string(),
    status: v.string(),
    lastSyncedAt: v.optional(v.number()),
    updatedAt: v.number(), // Unix timestamp (ms)
  })
    .index("by_user", ["userId"])
    .index("by_user_task", ["userId", "taskId"])
    .index("by_user_external_id", ["userId", "externalId"])
    .index("by_user_task_external_id", ["userId", "taskId", "externalId"]),

  pullRequests: defineTable({
    userId: v.string(),
    taskId: v.id("tasks"),
    url: v.string(), // Canonical GitHub PR URL; must be unique per user across all tasks
    githubState: v.optional(
      v.union(v.literal("OPEN"), v.literal("CLOSED"), v.literal("MERGED")),
    ),
    isDraft: v.optional(v.boolean()),
    isMerged: v.optional(v.boolean()),
    lastSyncedAt: v.optional(v.number()),
    updatedAt: v.number(), // Unix timestamp (ms)
  })
    .index("by_user", ["userId"])
    .index("by_user_task", ["userId", "taskId"])
    .index("by_user_url", ["userId", "url"])
    .index("by_user_task_url", ["userId", "taskId", "url"]),

  linearIssues: defineTable({
    userId: v.string(),
    taskId: v.id("tasks"),
    url: v.string(), // Canonical Linear issue URL; unique per user across all tasks
    identifier: v.string(), // Team key + issue number, e.g. DWE-1
    title: v.optional(v.string()),
    linearStatus: v.optional(v.string()),
    linearStateType: v.optional(linearWorkflowStateType),
    lastSyncedAt: v.optional(v.number()),
    updatedAt: v.number(), // Unix timestamp (ms)
  })
    .index("by_user", ["userId"])
    .index("by_user_task", ["userId", "taskId"])
    .index("by_user_url", ["userId", "url"])
    .index("by_user_task_url", ["userId", "taskId", "url"]),

  // Per-user inbound webhook endpoints that forward to a destination (see
  // convex/webhookForwards.ts). Secrets are encrypted with the apiKeys cipher.
  webhookForwards: defineTable({
    userId: v.string(),
    name: v.string(),
    source: webhookForwardSource,
    enabled: v.boolean(),
    // The inbound URL token: hash for lookup, ciphertext so the URL can be shown again.
    tokenHash: v.string(),
    encryptedToken: v.string(),
    tokenIv: v.string(),
    destination: v.object({
      kind: v.literal("claude_routine"),
      routineId: v.string(), // trig_...
      encryptedToken: v.string(),
      iv: v.string(),
    }),
    strava: v.optional(
      v.object({
        clientId: v.string(),
        encryptedClientSecret: v.string(),
        iv: v.string(),
        aspectTypes: v.array(stravaAspectType), // activity events to forward
        subscriptionId: v.optional(v.number()),
        athleteId: v.optional(v.number()), // set once the athlete authorizes the app
        oauthStateHash: v.optional(v.string()),
      }),
    ),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_token_hash", ["tokenHash"])
    .index("by_strava_oauth_state", ["strava.oauthStateHash"]),

  webhookDeliveries: defineTable({
    userId: v.string(),
    forwardId: v.id("webhookForwards"),
    receivedAt: v.number(),
    status: webhookDeliveryStatus,
    summary: v.string(), // short non-secret description of the event
    dedupeKey: v.optional(v.string()),
    text: v.optional(v.string()), // payload to send; cleared once delivery settles
    attempts: v.number(),
    responseStatus: v.optional(v.number()),
    sessionUrl: v.optional(v.string()),
    error: v.optional(v.string()),
  })
    .index("by_forward_received", ["forwardId", "receivedAt"])
    .index("by_forward_dedupe", ["forwardId", "dedupeKey"])
    .index("by_received", ["receivedAt"]),

  // One "Ask Claude" routine per user (see convex/askClaude.ts). The routine
  // token is encrypted with the apiKeys cipher and never leaves the backend.
  askClaudeConfigs: defineTable({
    userId: v.string(),
    routineId: v.string(), // trig_...
    encryptedToken: v.string(),
    iv: v.string(),
    updatedAt: v.number(),
    // Connector check: the routine must call the MCP confirm tool with a
    // one-time code, proving its session has this user's Tasky connector.
    verifyCodeHash: v.optional(v.string()),
    verifyRequestedAt: v.optional(v.number()),
    verifyError: v.optional(v.string()),
    verifiedAt: v.optional(v.number()),
  }).index("by_user", ["userId"]),

  // Questions sent to the user's routine. Each row is one Claude session.
  claudeAsks: defineTable({
    userId: v.string(),
    source: v.union(v.literal("homepage"), v.literal("tasky")),
    question: v.string(),
    contextLabel: v.optional(v.string()), // e.g. the homepage widget title
    contextText: v.optional(v.string()), // what the user had selected
    clientKey: v.optional(v.string()), // caller-supplied retry key
    status: v.union(
      v.literal("pending"),
      v.literal("started"),
      v.literal("failed"),
    ),
    sessionUrl: v.optional(v.string()),
    error: v.optional(v.string()),
    // Sent back by the routine through the MCP answer tool.
    answer: v.optional(v.string()),
    answeredAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_user_created", ["userId", "createdAt"])
    .index("by_user_key", ["userId", "clientKey"])
    .index("by_created", ["createdAt"]),

  apiKeys: defineTable({
    userId: v.string(),
    name: v.string(),
    type: apiKeyType,
    encryptedValue: v.string(),
    iv: v.string(), // Base64 IV used by AES-256-GCM
    keyVersion: v.number(),
    updatedAt: v.number(), // Unix timestamp (ms)
  })
    .index("by_user", ["userId"])
    .index("by_user_type", ["userId", "type"]),

  events: defineTable({
    userId: v.string(),
    timestamp: v.number(), // Unix ms
    entityId: v.string(), // Doc ID as string (entity may be deleted later)
    action: eventAction,
    source: v.optional(eventSource),
    tagIds: v.optional(v.array(v.id("tags"))), // snapshot of entity tags at event time
  }).index("by_user_timestamp", ["userId", "timestamp"]),

  tags: defineTable({
    userId: v.string(),
    name: v.string(),
    parentId: v.union(v.id("tags"), v.null()),
    color: v.optional(v.string()),
    // All descendant tag IDs (recursive children)
    childrenRecursive: v.optional(v.array(v.id("tags"))),
  })
    .index("by_user", ["userId"])
    .index("by_parent", ["userId", "parentId"])
    .index("by_user_name", ["userId", "name"]),

  onboardingStates: defineTable({
    userId: v.string(),
    completedAt: v.number(), // Unix timestamp (ms) when onboarding was completed
    lastViewedAt: v.optional(v.number()), // Unix timestamp (ms) for analytics/debugging
  }).index("by_user", ["userId"]),

  signals: defineTable({
    userId: v.string(),
    name: v.string(),
    tagIds: v.array(v.id("tags")),
    model: signalModel,
    createdAt: v.number(),
    updatedAt: v.number(),
    archivedAt: v.optional(v.number()),
  })
    .index("by_user", ["userId"])
    .index("by_user_archived", ["userId", "archivedAt"]),

  signalEntries: defineTable({
    userId: v.string(),
    signalId: v.id("signals"),
    effectiveAt: v.number(),
    recordedAt: v.number(),
    timezone: v.optional(v.string()),
    updatedAt: v.optional(v.number()),
    source: signalSource,
    provenance: v.optional(signalProvenance),
    idempotencyKey: v.string(),
    operation: signalEntryOperation,
  })
    .index("by_signal_effective_at", ["signalId", "effectiveAt"])
    .index("by_user_effective_at", ["userId", "effectiveAt"])
    .index("by_user_idempotency_key", ["userId", "idempotencyKey"]),

  scorecards: defineTable({
    userId: v.string(),
    name: v.string(),
    tagIds: v.array(v.id("tags")),
    members: v.array(scorecardMember),
    optionalQuota: v.number(),
    targetCount: v.optional(v.number()),
    schedule: v.optional(calendarSchedule),
    createdAt: v.number(),
    updatedAt: v.number(),
    archivedAt: v.optional(v.number()),
  })
    .index("by_user", ["userId"])
    .index("by_user_archived", ["userId", "archivedAt"]),
});
