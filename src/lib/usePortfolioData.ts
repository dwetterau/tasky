"use client";

import { useAction } from "convex/react";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { useEffect, useState } from "react";
import { api } from "../../convex/_generated/api";
import { decodeHistory, type HistoryPoint } from "../../convex/lib/compactHistory";
import {
  createLoadCache,
  findCachedHistory,
  type CachedHistory,
} from "./portfolioLoadCache";

export type PortfolioSnapshot = FunctionReturnType<
  typeof api.portfolio.getSnapshot
>;
export type PortfolioHistory = {
  status: FunctionReturnType<typeof api.portfolio.getCompactHistory>["status"];
  message?: string;
  startDate: string | null;
  points: HistoryPoint[];
};
export type PortfolioScope = Pick<
  FunctionArgs<typeof api.portfolio.getSnapshot>,
  "portfolioId" | "portfolioIds" | "allPortfolios"
>;

// Positions only move when they are edited or synced; live prices are
// overlaid separately. A sync on this page clears both.
const SNAPSHOT_FRESH_MS = 5 * 60_000;
const HISTORY_FRESH_MS = 30 * 60_000;

// These outlive the page component, so leaving and coming back is instant.
const snapshots = createLoadCache<PortfolioSnapshot>(20);
const histories = createLoadCache<CachedHistory<PortfolioHistory>>(20);

export function clearPortfolioData() {
  snapshots.clear();
  histories.clear();
}

/** Counts how often the user has come back to this tab. */
function useReturnCount(): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden) setCount((current) => current + 1);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  return count;
}

/**
 * The selected portfolios' positions. Whatever was last known is shown at
 * once, from this page or else from the server's cache, and replaced when
 * something newer arrives. Coming back to the tab loads again if they are old.
 */
export function usePortfolioSnapshot(
  scope: PortfolioScope | null,
  /** Identifies the portfolios in `scope`, whichever way they were chosen. */
  scopeKey: string,
  refreshVersion: number,
) {
  const getSnapshot = useAction(api.portfolio.getSnapshot);
  const returnCount = useReturnCount();
  const [snapshot, setSnapshot] = useState<PortfolioSnapshot | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!scope) return;
    let cancelled = false;
    const known = snapshots.get(scopeKey);
    setError(null);
    setSnapshot(known ?? null);
    const isFresh = (value: PortfolioSnapshot) =>
      Date.now() - (value.positionsFetchedAt ?? 0) < SNAPSHOT_FRESH_MS;
    if (known && isFresh(known)) {
      setIsLoading(false);
      return;
    }
    setIsLoading(!known);

    const load = async () => {
      let shown = known !== undefined;
      const show = (next: PortfolioSnapshot) => {
        if (next.status === "ok") {
          if (!cancelled) snapshots.set(scopeKey, next);
        } else if (shown) {
          // Older positions are more use than an error page.
          return;
        }
        if (cancelled) return;
        shown = true;
        setSnapshot(next);
        setIsLoading(false);
        if (next.status !== "ok") {
          setError(next.message ?? "Portfolio data is unavailable.");
        }
      };
      const args = {
        ...scope,
        includePriceStatus: true,
        client: "web" as const,
      };
      try {
        if (!shown) {
          const stored = await getSnapshot({ ...args, allowStale: true });
          show(stored);
          if (cancelled || stored.status !== "ok" || isFresh(stored)) return;
        }
        show(await getSnapshot(args));
      } catch (loadError) {
        if (!cancelled && !shown) {
          setError(
            loadError instanceof Error
              ? loadError.message
              : "Failed to load portfolio data.",
          );
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [getSnapshot, refreshVersion, returnCount, scope, scopeKey]);

  return { snapshot, isLoading, error };
}

/**
 * Snapshot history reaching back to `startDate` ("" for all of it), or null
 * until it has loaded. Loads nothing while `enabled` is false. A shorter
 * history is not returned in the meantime, because a period measured from its
 * first day would look like a real result.
 */
export function usePortfolioHistory(
  scope: PortfolioScope | null,
  scopeKey: string,
  startDate: string,
  enabled: boolean,
  refreshVersion: number,
): PortfolioHistory | null {
  const getHistory = useAction(api.portfolio.getCompactHistory);
  const [result, setResult] = useState<{
    scopeKey: string;
    startDate: string;
    history: PortfolioHistory;
  } | null>(null);
  const returnCount = useReturnCount();

  useEffect(() => {
    if (!scope || !enabled) return;
    let cancelled = false;
    const cached = findCachedHistory(
      histories.get(scopeKey),
      startDate,
      Date.now() - HISTORY_FRESH_MS,
    );
    const load = async (): Promise<PortfolioHistory> => {
      if (cached) return cached;
      const { data, ...rest } = await getHistory({
        ...scope,
        ...(startDate ? { startDate } : {}),
        client: "web",
        assumeEarlier: true,
      });
      const history = { ...rest, points: decodeHistory(data) };
      if (!cancelled && history.status === "ok") {
        histories.set(scopeKey, { startDate, loadedAt: Date.now(), history });
      }
      return history;
    };
    const show = (history: PortfolioHistory) => {
      if (cancelled) return;
      setResult((shown) =>
        // An older history is more use than an error.
        history.status !== "ok" &&
        shown?.history.status === "ok" &&
        shown.scopeKey === scopeKey &&
        shown.startDate <= startDate
          ? shown
          : { scopeKey, startDate, history },
      );
    };
    void load()
      .then(show)
      .catch((loadError: unknown) =>
        show({
          status: "airtable_error",
          message:
            loadError instanceof Error
              ? loadError.message
              : "Snapshot history is unavailable.",
          startDate: null,
          points: [],
        }),
      );
    return () => {
      cancelled = true;
    };
  }, [
    enabled,
    getHistory,
    refreshVersion,
    returnCount,
    scope,
    scopeKey,
    startDate,
  ]);

  return result?.scopeKey === scopeKey && result.startDate <= startDate
    ? result.history
    : null;
}
