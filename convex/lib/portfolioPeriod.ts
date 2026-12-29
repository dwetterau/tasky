/**
 * What the portfolio pages show for a chosen range: each holding's return and
 * change in value, and the total's. The web page and the phone both use this,
 * so the same holding reads the same in every portfolio and on every device.
 */

import {
  attributeSinceBaseline,
  holdingKey,
  type Attribution,
  type AttributionPoint,
} from "./portfolioAttribution";

export type PeriodHorizon = "1w" | "1m" | "3m" | "ytd";
export type Horizon = "1d" | PeriodHorizon | "total";

export type PerformanceHolding = {
  ticker: string;
  shares: number;
  currentPrice: number | null;
  currentValue: number;
  costBasis: number;
  gainLoss: number;
  gainLossPercent: number;
  /** Part of the value, 0 to 1, whose cost is recorded; all when omitted. */
  costedFraction?: number;
  dayReturn?: number | null;
  dayReturnPercent?: number | null;
};

export type ChangeEffects = { priceEffect: number; quantityEffect: number };

export type HoldingPerformance<T> = {
  holding: T;
  returnPercent: number | null;
  /** First day of prices, when that is later than the range's own start. */
  returnSince: string | null;
  /** Change in the position's value, including shares bought or sold. */
  valueChange: number | null;
  /** What that change came from; null on horizons without a baseline. */
  effects: ChangeEffects | null;
  perShareChange: number | null;
  allocation: number | null;
  allocationChange: number | null;
};

export type Performance<T> = {
  holdings: Array<HoldingPerformance<T>>;
  total: {
    returnPercent: number | null;
    valueChange: number | null;
    effects: ChangeEffects | null;
    /** Value of accounts first recorded during the range; not a change. */
    recordedValue: number;
  };
};

export function isPeriod(horizon: Horizon): horizon is PeriodHorizon {
  return horizon !== "1d" && horizon !== "total";
}

/** The day a range starts, counting back from `date`. */
export function shiftDate(date: string, horizon: PeriodHorizon): string {
  if (horizon === "ytd") return `${date.slice(0, 4)}-01-01`;
  const shifted = new Date(`${date}T12:00:00.000Z`);
  if (horizon === "1w") {
    shifted.setUTCDate(shifted.getUTCDate() - 7);
  } else {
    const day = shifted.getUTCDate();
    shifted.setUTCMonth(shifted.getUTCMonth() - (horizon === "1m" ? 1 : 3));
    // Sep 31 would otherwise roll over into October.
    if (shifted.getUTCDate() !== day) shifted.setUTCDate(0);
  }
  return shifted.toISOString().slice(0, 10);
}

/**
 * The snapshot a range is measured from: the last one on or before its first
 * day or, when it starts before the first snapshot, that first one.
 */
export function findBaseline<T extends { date: string }>(
  points: T[],
  horizon: Horizon,
  latestDate: string | null,
  today: string,
): T | null {
  if (!isPeriod(horizon) || points.length === 0) return null;
  // The year to date belongs to today's year, even before its first snapshot.
  const end =
    horizon === "ytd" ? today : (latestDate ?? points.at(-1)!.date);
  const target = shiftDate(end, horizon);
  return points.filter((point) => point.date <= target).at(-1) ?? points[0]!;
}

/**
 * One day's gain from price alone. `previous` is what the last snapshot held
 * and what that was worth at the close before it, so shares bought or sold
 * since the snapshot are valued at both prices rather than counted as a gain.
 * Null when there is no earlier price; cash and unpriced assets are flat.
 */
export function dayGain(
  holding: { ticker: string; shares: number; currentValue: number },
  previous: { quantity: number; value: number } | undefined,
): { amount: number; percent: number } | null {
  if (!holding.ticker || holding.shares <= 0) return { amount: 0, percent: 0 };
  if (!previous || previous.quantity <= 0 || previous.value <= 0) return null;
  const previousPrice = previous.value / previous.quantity;
  const basis = previousPrice * holding.shares;
  const amount = holding.currentValue - basis;
  return { amount, percent: (amount / basis) * 100 };
}

function sum<T>(items: T[], value: (item: T) => number): number {
  return items.reduce((total, item) => total + value(item), 0);
}

/** Largest holding first; holdings worth nothing now are left out. */
export function measurePerformance<T extends PerformanceHolding>(input: {
  holdings: T[];
  horizon: Horizon;
  points: AttributionPoint[];
  baselineDate: string | null;
}): Performance<T> {
  const { horizon, baselineDate } = input;
  const holdings = input.holdings
    .filter((holding) => holding.currentValue > 0)
    .sort(
      (a, b) =>
        b.currentValue - a.currentValue || a.ticker.localeCompare(b.ticker),
    );
  const totalValue = sum(input.holdings, (holding) => holding.currentValue);
  const attribution: Attribution | null =
    isPeriod(horizon) && baselineDate !== null
      ? attributeSinceBaseline(
          input.points,
          baselineDate,
          input.holdings.map((holding) => ({
            ticker: holding.ticker,
            quantity: holding.shares,
            value: holding.currentValue,
          })),
        )
      : null;
  const byKey = new Map(
    attribution?.holdings.map((entry) => [entry.key, entry]) ?? [],
  );

  const measured = holdings.map((holding) => {
    if (horizon === "1d") {
      const known =
        holding.dayReturn != null && holding.dayReturnPercent != null;
      return {
        holding,
        returnPercent: known ? holding.dayReturnPercent! : null,
        returnSince: null,
        valueChange: known ? holding.dayReturn! : null,
        effects: null,
        perShareChange:
          known && holding.ticker && holding.shares > 0
            ? holding.dayReturn! / holding.shares
            : null,
      };
    }
    if (horizon === "total") {
      const costedFraction = holding.costedFraction ?? 1;
      const costed = costedFraction > 0;
      return {
        holding,
        returnPercent: costed ? holding.gainLossPercent : null,
        returnSince: null,
        valueChange: costed ? holding.gainLoss : null,
        effects: null,
        perShareChange:
          costed && holding.ticker && holding.shares > 0
            ? holding.gainLoss / (holding.shares * costedFraction)
            : null,
      };
    }
    const key = holdingKey(holding.ticker);
    const change = byKey.get(key);
    // Cash has no price to move.
    const returnPercent = !change
      ? null
      : key === ""
        ? 0
        : change.priceReturnPercent;
    return {
      holding,
      returnPercent,
      returnSince:
        returnPercent !== null &&
        change?.priceStartDate &&
        change.priceStartDate > attribution!.startDate!
          ? change.priceStartDate
          : null,
      valueChange: change ? change.priceEffect + change.quantityEffect : null,
      effects: change ?? null,
      perShareChange:
        change && change.endPrice !== null && change.priceReturnPercent !== null
          ? change.endPrice - change.endPrice / (1 + change.priceReturnPercent / 100)
          : null,
    };
  });

  const total = ((): Performance<T>["total"] => {
    if (attribution) {
      const { priceEffect, quantityEffect, recordedValue, returnPercent } =
        attribution.total;
      return {
        returnPercent,
        valueChange: priceEffect + quantityEffect,
        effects: { priceEffect, quantityEffect },
        recordedValue,
      };
    }
    const known = measured.filter((entry) => entry.valueChange !== null);
    const amount = sum(known, (entry) => entry.valueChange!);
    const basis =
      horizon === "total"
        ? sum(known, (entry) => entry.holding.costBasis)
        : sum(known, (entry) => entry.holding.currentValue) - amount;
    const available = known.length > 0 && basis > 0;
    return {
      returnPercent: available ? (amount / basis) * 100 : null,
      valueChange: available ? amount : null,
      effects: null,
      recordedValue: 0,
    };
  })();

  // Accounts first recorded during the range count as if held from its start,
  // so allocation moves only with prices, purchases and sales.
  const startTotal = totalValue - (total.valueChange ?? 0);
  return {
    holdings: measured.map((entry) => {
      const allocation =
        totalValue > 0
          ? (entry.holding.currentValue / totalValue) * 100
          : null;
      return {
        ...entry,
        allocation,
        allocationChange:
          allocation !== null && entry.valueChange !== null && startTotal > 0
            ? allocation -
              ((entry.holding.currentValue - entry.valueChange) / startTotal) *
                100
            : null,
      };
    }),
    total,
  };
}
