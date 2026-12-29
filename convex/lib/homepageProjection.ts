import type { QueryCtx } from "../_generated/server";
import {
  calendar,
  LIMITS,
  localDateSchema,
  summary,
  taskyPayloadSchema,
  type TaskyPayload,
} from "../../packages/home-feed/src/index";
import { evaluateSignal } from "./signalStatus";
import { SIGNAL_SOON_WINDOW_MS } from "./signalConstants";
import {
  evaluateScorecard,
  withScorecardAttention,
  type ScorecardEvaluation,
} from "./scorecardStatus";
import { activityWindow, getActivityPeriodProgress } from "./recurrenceData";
import { calendarProgress, calendarWindow } from "./recurrence";
import type { ActivityPeriodProgress } from "./signalStatus";

const statuses = [
  "not_started",
  "in_progress",
  "agent_running",
  "blocked",
] as const;

export type HomepageSource = Awaited<ReturnType<typeof readHomepageSource>>;

/**
 * Everything the projection needs from the database: bounded indexed reads,
 * no public/user-provided auth context.
 *
 * `dayStart` is the start of the user's local day, not the current time. The
 * result then depends only on arguments that hold still all day, so Convex can
 * answer repeated exports from its query cache until a document changes.
 */
export async function readHomepageSource(
  ctx: Pick<QueryCtx, "db">,
  userId: string,
  timezone: string,
  dayStart: number,
) {
  const dates = calendar(dayStart, timezone);
  const yesterday = calendar(dates.day.startAt - 1, timezone);
  const [
    taskGroups,
    dueTaskGroups,
    captures,
    signals,
    scorecards,
    yesterdayEntries,
  ] =
    await Promise.all([
      Promise.all(
        statuses.map((status) =>
          ctx.db
            .query("tasks")
            .withIndex("by_user_status", (q) =>
              q.eq("userId", userId).eq("status", status),
            )
            .take(201),
        ),
      ),
      Promise.all(
        statuses.map((status) =>
          ctx.db
            .query("tasks")
            .withIndex("by_user_status_due_date", (q) =>
              q
                .eq("userId", userId)
                .eq("status", status)
                .eq("dueDate", dates.localDate),
            )
            .take(201),
        ),
      ),
      ctx.db
        .query("captures")
        .withIndex("by_user_completed", (q) =>
          q.eq("userId", userId).eq("completed", false),
        )
        .take(201),
      ctx.db
        .query("signals")
        .withIndex("by_user_archived", (q) =>
          q.eq("userId", userId).eq("archivedAt", undefined),
        )
        .take(61),
      ctx.db
        .query("scorecards")
        .withIndex("by_user_archived", (q) =>
          q.eq("userId", userId).eq("archivedAt", undefined),
        )
        .take(31),
      ctx.db
        .query("signalEntries")
        .withIndex("by_user_effective_at", (q) =>
          q
            .eq("userId", userId)
            .gte("effectiveAt", yesterday.day.startAt)
            .lt("effectiveAt", yesterday.day.endAt),
        )
        .take(201),
    ]);
  const truncated =
    taskGroups.some((group) => group.length > 200) ||
    dueTaskGroups.some((group) => group.length > 200) ||
    captures.length > 200 ||
    signals.length > 60 ||
    scorecards.length > 30 ||
    yesterdayEntries.length > 200;
  const activeTasks = taskGroups
    .flatMap((group) => group.slice(0, 200))
    .map((task) => ({
      ...task,
      dueDate: localDateSchema.safeParse(task.dueDate).data,
    }));
  const dueTasks = dueTaskGroups.flatMap((group) => group.slice(0, 200));
  const readSignals = await Promise.all(
    signals.slice(0, 60).map(async (signal) => {
      // Schedule windows are whole local days, so the window at the start of
      // the day is the window all day. Only its deadlines depend on the time.
      const progress = await getActivityPeriodProgress(
        ctx,
        signal,
        dayStart,
        timezone,
      );
      return {
        _id: signal._id,
        name: signal.name,
        tagIds: signal.tagIds.slice(0, 3),
        model: signal.model,
        progress,
      };
    }),
  );
  const tagIds = [...new Set(readSignals.flatMap((signal) => signal.tagIds))];
  const tags = await Promise.all(tagIds.map((id) => ctx.db.get(id)));
  return {
    truncated,
    dueTasks: dueTasks
      .sort(
        (a, b) =>
          ({ urgent: 0, high: 1, medium: 2, low: 3, triage: 4 })[a.priority] -
            ({ urgent: 0, high: 1, medium: 2, low: 3, triage: 4 })[b.priority] ||
          a.content.localeCompare(b.content),
      )
      .slice(0, LIMITS.tasks)
      .map((task) => ({
        id: task._id,
        title: summary(task.content),
        status: task.status,
        priority: task.priority,
        dueDate: dates.localDate,
        due: "today" as const,
        labels: [],
      })),
    counts: {
      active: activeTasks.length,
      overdue: activeTasks.filter(
        (task) => task.dueDate && task.dueDate < dates.localDate,
      ).length,
      dueToday: dueTasks.length,
      captures: Math.min(200, captures.length),
    },
    signals: readSignals,
    scorecards: scorecards.map((card) => ({
      _id: card._id,
      name: card.name,
      members: card.members,
      optionalQuota: card.optionalQuota,
      targetCount: card.targetCount,
      schedule: card.schedule,
    })),
    completedYesterdayIds: [
      ...new Set(
        yesterdayEntries
          .slice(0, 200)
          .filter((entry) => entry.operation.type === "activity.occurred")
          .map((entry) => String(entry.signalId)),
      ),
    ],
    tagNames: tags.flatMap((tag) =>
      tag?.userId === userId
        ? [{ id: tag._id, name: summary(tag.name, 60) }]
        : [],
    ),
  };
}

/** Period progress as of `now`, from the completions already counted. */
function progressAt(
  signal: HomepageSource["signals"][number],
  now: number,
  timezone: string,
): ActivityPeriodProgress | undefined {
  const target =
    signal.model.kind === "activity" ? signal.model.target : undefined;
  if (
    !signal.progress ||
    (target?.type !== "period" && target?.type !== "schedule")
  )
    return undefined;
  return calendarProgress(
    activityWindow(target, now, timezone),
    signal.progress.completedCount,
    target.targetCount,
    now,
  );
}

/** Evaluates what was read against the current time. Reads nothing itself. */
export function projectHomepage(
  source: HomepageSource,
  timezone: string,
  now: number,
): TaskyPayload {
  const dates = calendar(now, timezone);
  const { signals, scorecards } = source;
  let truncated = source.truncated;
  const evaluated = signals.map((signal) => {
    const progress = progressAt(signal, now, timezone);
    const evaluation = evaluateSignal(
      signal.model,
      now,
      SIGNAL_SOON_WINDOW_MS,
      progress,
    );
    return {
      signal,
      evaluation,
      count: progress?.completedCount ?? (evaluation.isComplete ? 1 : 0),
    };
  });
  const signalMap = new Map(
    evaluated.map((item) => [String(item.signal._id), item]),
  );
  const cardMap = new Map(
    scorecards.slice(0, 30).map((card) => [String(card._id), card]),
  );
  const memo = new Map<string, ScorecardEvaluation>();
  function cardEvaluation(
    id: string,
    visiting = new Set<string>(),
  ): ScorecardEvaluation {
    const cached = memo.get(id);
    if (cached) return cached;
    const card = cardMap.get(id);
    if (!card || visiting.has(id) || visiting.size >= 10) {
      truncated = true;
      return { ratio: 0, isComplete: false, count: 0, optionalDoneCount: 0 };
    }
    const next = new Set([...visiting, id]);
    if (card.members.length > 60) truncated = true;
    const members = card.members.slice(0, 60).map((member) => {
      if (member.type === "scorecard") {
        const evaluatedCard = cardEvaluation(member.scorecardId, next);
        return {
          role: member.role,
          ratio: evaluatedCard.ratio,
          count: evaluatedCard.count,
          attention:
            evaluatedCard.attention ??
            (evaluatedCard.isComplete ? "ok" : "unknown"),
          actionAt: evaluatedCard.actionAt,
          isComplete: evaluatedCard.isComplete,
        };
      }
      const item = signalMap.get(member.signalId);
      if (!item) truncated = true;
      return {
        role: member.role,
        ratio: item?.evaluation.ratio ?? 0,
        count: item?.count ?? 0,
        attention: item?.evaluation.attention ?? "unknown",
        actionAt: item?.evaluation.actionAt,
        isComplete: item?.evaluation.isComplete ?? false,
      };
    });
    const baseResult = evaluateScorecard(
      members,
      card.optionalQuota,
      card.targetCount,
    );
    const requiredMembers = members.filter(
      (member) => member.role === "required",
    );
    const pacingTarget =
      card.targetCount ??
      Math.max(1, requiredMembers.length + card.optionalQuota);
    const pacingCompleted =
      card.targetCount !== undefined
        ? baseResult.count
        : requiredMembers.filter((member) => member.ratio >= 1).length +
          Math.min(card.optionalQuota, baseResult.optionalDoneCount);
    const progress =
      card.schedule === undefined
        ? undefined
        : calendarProgress(
            calendarWindow(card.schedule, pacingTarget, now, timezone),
            pacingCompleted,
            pacingTarget,
            now,
          );
    const result = withScorecardAttention(
      baseResult,
      now,
      SIGNAL_SOON_WINDOW_MS,
      progress,
      members,
    );
    memo.set(id, result);
    return result;
  }
  const nestedIds = new Set(
    scorecards.flatMap((card) =>
      card.members
        .filter((m) => m.type === "scorecard")
        .map((m) => m.scorecardId),
    ),
  );
  const cardItems = scorecards
    .slice(0, 30)
    .filter((card) => !nestedIds.has(card._id))
    .map((card) => ({
      id: card._id,
      name: summary(card.name),
      ...cardEvaluation(card._id),
      ...(card.targetCount ? { target: card.targetCount } : {}),
    }));
  const dueSignals = evaluated
    .filter(
      (item) =>
        item.evaluation.attention === "due" && item.signal.name !== "Weight",
    )
    .sort(
      (a, b) =>
        (a.evaluation.actionAt ?? Number.POSITIVE_INFINITY) -
          (b.evaluation.actionAt ?? Number.POSITIVE_INFINITY) ||
        a.signal.name.localeCompare(b.signal.name),
    )
    .slice(0, 3);
  const completedYesterdayIds = new Set(source.completedYesterdayIds);
  const doneYesterday = evaluated
    .filter(
      ({ signal }) =>
        signal.model.kind === "activity" &&
        completedYesterdayIds.has(String(signal._id)),
    )
    .sort((a, b) => a.signal.name.localeCompare(b.signal.name))
    .slice(0, LIMITS.signals);
  const tagNames = new Map(
    source.tagNames.map((tag) => [tag.id, tag.name] as const),
  );
  return taskyPayloadSchema.parse({
    localDate: dates.localDate,
    tasks: source.dueTasks,
    captures: [],
    signals: dueSignals.map(({ signal, evaluation }) => ({
      id: signal._id,
      name: summary(signal.name),
      kind: signal.model.kind,
      attention: evaluation.attention,
      reason: summary(evaluation.reason),
      ratio: evaluation.ratio,
      isComplete: evaluation.isComplete,
      labels: signal.tagIds.slice(0, 3).flatMap((id) => {
        const name = tagNames.get(id);
        return name ? [name] : [];
      }),
    })),
    doneYesterday: doneYesterday.map(({ signal }) => ({
      id: signal._id,
      name: summary(signal.name),
      labels: signal.tagIds.slice(0, 3).flatMap((id) => {
        const name = tagNames.get(id);
        return name ? [name] : [];
      }),
    })),
    scorecards: cardItems
      .sort(
        (a, b) =>
          Number(a.isComplete) - Number(b.isComplete) ||
          a.name.localeCompare(b.name),
      )
      .slice(0, LIMITS.scorecards)
      .map((card) => ({
        id: card.id,
        name: card.name,
        ratio: card.ratio,
        isComplete: card.isComplete,
        count: card.count,
        ...(card.target ? { target: card.target } : {}),
      })),
    counts: source.counts,
    truncated,
  });
}
