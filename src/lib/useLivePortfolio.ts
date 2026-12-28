"use client";

import { useAction } from "convex/react";
import { useEffect, useState } from "react";
import { api } from "../../convex/_generated/api";
import {
  isSessionLive,
  mergeIntradayTip,
  type LiveSession,
} from "./portfolioLive";

const LIVE_POLL_MS = 5_000;
const IDLE_POLL_MS = 120_000;
// Today's path is made of 5-minute bars, and sending all of them every 5
// seconds was most of this page's traffic. Polls in between carry only the
// latest prices.
const PATH_REFRESH_MS = 5 * 60_000;

/**
 * Polls live prices while `enabled`: quickly during the session, slowly when
 * the market is closed, and not at all while the tab is in the background.
 */
export function useLivePortfolio(
  tickers: string[],
  enabled: boolean,
  /** Fetch only the latest prices, without today's price path. */
  pricesOnly = false,
) {
  const getIntraday = useAction(api.portfolioLive.getIntraday);
  const [result, setResult] = useState<{
    pricesOnly: boolean;
    session: LiveSession;
  } | null>(null);
  const key = [...new Set(tickers)].sort().join(",");

  useEffect(() => {
    if (!enabled || !key) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let path: LiveSession | null = null;
    let pathLoadedAt = 0;

    const poll = async () => {
      if (cancelled || inFlight || document.hidden) return;
      inFlight = true;
      let delay = IDLE_POLL_MS;
      try {
        const latestOnly =
          pricesOnly ||
          (path !== null && Date.now() - pathLoadedAt < PATH_REFRESH_MS);
        const result = await getIntraday({
          tickers: key.split(","),
          ...(latestOnly ? { pricesOnly: true } : {}),
        });
        if (cancelled) return;
        // A failed poll keeps the last good prices on screen.
        if (result.session) {
          if (isSessionLive(result.session)) delay = LIVE_POLL_MS;
          if (pricesOnly) {
            setResult({ pricesOnly, session: result.session });
          } else if (!latestOnly) {
            path = result.session;
            pathLoadedAt = Date.now();
            setResult({ pricesOnly, session: path });
          } else {
            const session = mergeIntradayTip(path!, result.session);
            if (session) {
              setResult({ pricesOnly, session });
            } else {
              // A new trading day has begun.
              path = null;
              delay = 0;
            }
          }
        }
      } catch {
        // Retried on the next tick.
      } finally {
        inFlight = false;
        if (!cancelled) timer = setTimeout(() => void poll(), delay);
      }
    };
    const onVisibility = () => {
      if (document.hidden) return;
      clearTimeout(timer);
      void poll();
    };

    void poll();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, getIntraday, key, pricesOnly]);

  // A result fetched in the other mode has the wrong shape for this one.
  return enabled && key && result?.pricesOnly === pricesOnly
    ? result.session
    : null;
}
