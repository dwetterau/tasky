"use client";

import { useAction } from "convex/react";
import { useEffect, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { PriceWindowInput } from "./portfolioLive";

// The bars are 15 or 30 minutes wide and the live price fills in between, so
// the full history only needs an occasional refresh.
const REFRESH_MS = 5 * 60_000;

export type PriceWindowState =
  | { status: "loading" }
  | { status: "unavailable" }
  | { status: "ok"; window: PriceWindowInput };

/**
 * Loads several days of price history while `enabled`, refreshing every few
 * minutes so newly finished bars appear. The live price in between comes from
 * useLivePortfolio.
 */
export function usePriceWindow(
  tickers: string[],
  startDate: string | null,
  enabled: boolean,
): PriceWindowState {
  const getWindow = useAction(api.portfolioLive.getWindow);
  const key = [...new Set(tickers)].sort().join(",");
  const requestKey = enabled && key && startDate ? `${startDate}|${key}` : null;
  const [result, setResult] = useState<{
    requestKey: string;
    state: PriceWindowState;
  } | null>(null);

  useEffect(() => {
    if (!requestKey || !startDate) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;

    const load = async () => {
      if (cancelled || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const response = await getWindow({
          tickers: key.split(","),
          startDate,
        });
        if (cancelled) return;
        setResult((current) =>
          response.window
            ? { requestKey, state: { status: "ok", window: response.window } }
            : // A failed refresh keeps the last good window on screen.
              current?.requestKey === requestKey &&
                current.state.status === "ok"
              ? current
              : { requestKey, state: { status: "unavailable" } },
        );
      } catch {
        if (!cancelled) {
          setResult((current) =>
            current?.requestKey === requestKey && current.state.status === "ok"
              ? current
              : { requestKey, state: { status: "unavailable" } },
          );
        }
      } finally {
        inFlight = false;
        if (!cancelled) timer = setTimeout(() => void load(), REFRESH_MS);
      }
    };
    const onVisibility = () => {
      if (document.hidden) return;
      clearTimeout(timer);
      void load();
    };

    void load();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [getWindow, key, requestKey, startDate]);

  return result && result.requestKey === requestKey
    ? result.state
    : { status: "loading" };
}
