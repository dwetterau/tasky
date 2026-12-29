/**
 * Splits a holding's change in value into the part caused by its price moving
 * and the part caused by the number of shares changing.
 *
 * The split is accumulated snapshot by snapshot: between two consecutive
 * snapshots the shares held at the start earn the price move, and any shares
 * added or removed are valued at the later price. The two parts always sum to
 * the change in value exactly, apart from holdings whose account was only
 * first recorded part-way through: those were already owned, so their value on
 * that day is reported as `recordedValue` instead of as shares bought.
 */

export type AttributionHolding = {
  ticker: string;
  quantity: number;
  value: number;
};

export type AttributionPoint = {
  date: string;
  holdings: AttributionHolding[];
  /** Shares, or dollars of cash, in accounts not yet being recorded. */
  untracked?: Array<{ ticker: string; quantity: number }>;
};

export type HoldingAttribution = {
  /** Upper-cased ticker; the empty string is cash. */
  key: string;
  startValue: number;
  endValue: number;
  startQuantity: number;
  endQuantity: number;
  /** Value per share, or null when the holding has no meaningful price. */
  startPrice: number | null;
  endPrice: number | null;
  priceEffect: number;
  quantityEffect: number;
  /** Value first recorded during the period but owned since before it. */
  recordedValue: number;
  /**
   * How far the price itself moved, in percent, however many shares were
   * held. Measured from the first day a price is known, which is after the
   * start for a holding that only appears later; null without two prices.
   */
  priceReturnPercent: number | null;
  priceStartDate: string | null;
};

export type Attribution = {
  startDate: string | null;
  endDate: string | null;
  holdings: HoldingAttribution[];
  total: {
    startValue: number;
    endValue: number;
    priceEffect: number;
    quantityEffect: number;
    recordedValue: number;
    /**
     * Time-weighted return: each step's price gain relative to what was held
     * going into it, compounded. Buying, selling and holdings first recorded
     * part-way through do not count as gains. Null without anything held.
     */
    returnPercent: number | null;
  };
};

type Position = { quantity: number; value: number };

const NONE: Position = { quantity: 0, value: 0 };

/** A share count that jumps while the value stays put is a split, not a trade. */
const SPLIT_MIN_QUANTITY_CHANGE = 0.3;
const SPLIT_MAX_VALUE_CHANGE = 0.02;
/**
 * On the day of a split the price also moves, so a share count that changes by
 * a usual split ratio is given more room.
 */
const SPLIT_RATIOS = [1.5, 2, 3, 4, 5, 6, 8, 10, 15, 20, 25, 30, 50, 100];
const SPLIT_RATIO_TOLERANCE = 0.001;
const SPLIT_RATIO_MAX_VALUE_CHANGE = 0.2;

function isSplit(previous: Position, next: Position): boolean {
  const ratio = next.quantity / previous.quantity;
  const valueChange = Math.abs(next.value / previous.value - 1);
  if (Math.abs(ratio - 1) <= SPLIT_MIN_QUANTITY_CHANGE) return false;
  if (valueChange < SPLIT_MAX_VALUE_CHANGE) return true;
  const factor = Math.max(ratio, 1 / ratio);
  return (
    valueChange < SPLIT_RATIO_MAX_VALUE_CHANGE &&
    SPLIT_RATIOS.some(
      (known) => Math.abs(factor / known - 1) < SPLIT_RATIO_TOLERANCE,
    )
  );
}

export function holdingKey(ticker: string): string {
  return ticker.trim().toUpperCase();
}

/** Cash and positions without a share count have no per-share price. */
export function unitPrice(key: string, position: Position): number | null {
  return key !== "" && position.quantity > 0 && position.value > 0
    ? position.value / position.quantity
    : null;
}

export function positionsByKey(point: AttributionPoint): Map<string, Position> {
  const positions = new Map<string, Position>();
  for (const holding of point.holdings) {
    const key = holdingKey(holding.ticker);
    const existing = positions.get(key);
    if (existing) {
      existing.quantity += holding.quantity;
      existing.value += holding.value;
    } else {
      positions.set(key, { quantity: holding.quantity, value: holding.value });
    }
  }
  return positions;
}

export function attributeStep(
  key: string,
  previous: Position,
  next: Position,
): { priceEffect: number; quantityEffect: number } {
  const change = next.value - previous.value;
  const previousPrice = unitPrice(key, previous);
  const nextPrice = unitPrice(key, next);
  if (previousPrice === null || nextPrice === null) {
    // Opening, closing, or a cash balance: nothing was held at a price across
    // the step, so the whole change is money moving in or out.
    return { priceEffect: 0, quantityEffect: change };
  }
  if (isSplit(previous, next)) {
    return { priceEffect: change, quantityEffect: 0 };
  }
  const priceEffect = previous.quantity * (nextPrice - previousPrice);
  return { priceEffect, quantityEffect: change - priceEffect };
}

/** Attributes each holding's change between the first and last point given. */
export function attributeChanges(points: AttributionPoint[]): Attribution {
  const sorted = [...points].sort((a, b) => a.date.localeCompare(b.date));
  const snapshots = sorted.map(positionsByKey);
  const first = snapshots[0];
  const last = snapshots.at(-1);
  if (!first || !last) {
    return {
      startDate: null,
      endDate: null,
      holdings: [],
      total: {
        startValue: 0,
        endValue: 0,
        priceEffect: 0,
        quantityEffect: 0,
        recordedValue: 0,
        returnPercent: null,
      },
    };
  }

  const keys = new Set<string>();
  for (const snapshot of snapshots) {
    for (const key of snapshot.keys()) keys.add(key);
  }

  const untracked = sorted.map((point) => {
    const quantities = new Map<string, number>();
    for (const { ticker, quantity } of point.untracked ?? []) {
      const key = holdingKey(ticker);
      quantities.set(key, (quantities.get(key) ?? 0) + quantity);
    }
    return quantities;
  });
  const stepGains = snapshots.map(() => 0);

  const holdings: HoldingAttribution[] = [...keys].map((key) => {
    let priceEffect = 0;
    let quantityEffect = 0;
    let recordedValue = 0;
    let growth = 1;
    let knownPrice = unitPrice(key, first.get(key) ?? NONE);
    let priceStartDate = knownPrice === null ? null : sorted[0]!.date;
    let pricesSeen = knownPrice === null ? 0 : 1;
    for (let index = 1; index < snapshots.length; index += 1) {
      const previous = snapshots[index - 1]!.get(key) ?? NONE;
      const next = snapshots[index]!.get(key) ?? NONE;
      const step = attributeStep(key, previous, next);
      priceEffect += step.priceEffect;
      quantityEffect += step.quantityEffect;
      stepGains[index]! += step.priceEffect;

      // Whatever stops being untracked here just started being recorded.
      const startedRecording = Math.max(
        0,
        (untracked[index - 1]!.get(key) ?? 0) -
          (untracked[index]!.get(key) ?? 0),
      );
      const nextPrice = unitPrice(key, next);
      const recorded =
        key === ""
          ? Math.min(Math.max(0, next.value), startedRecording)
          : Math.min(next.quantity, startedRecording) * (nextPrice ?? 0);
      recordedValue += recorded;
      quantityEffect -= recorded;

      if (nextPrice === null) continue;
      if (knownPrice === null) {
        priceStartDate = sorted[index]!.date;
      } else {
        growth *=
          unitPrice(key, previous) !== null && isSplit(previous, next)
            ? next.value / previous.value
            : nextPrice / knownPrice;
      }
      knownPrice = nextPrice;
      pricesSeen += 1;
    }
    const start = first.get(key) ?? NONE;
    const end = last.get(key) ?? NONE;
    return {
      key,
      startValue: start.value,
      endValue: end.value,
      startQuantity: start.quantity,
      endQuantity: end.quantity,
      startPrice: unitPrice(key, start),
      endPrice: unitPrice(key, end),
      priceEffect,
      quantityEffect,
      recordedValue,
      priceReturnPercent: pricesSeen > 1 ? (growth - 1) * 100 : null,
      priceStartDate,
    };
  });
  holdings.sort(
    (a, b) =>
      Math.abs(b.endValue - b.startValue) -
        Math.abs(a.endValue - a.startValue) || a.key.localeCompare(b.key),
  );

  let totalGrowth: number | null = null;
  for (let index = 1; index < snapshots.length; index += 1) {
    const held = [...snapshots[index - 1]!.values()].reduce(
      (sum, position) => sum + position.value,
      0,
    );
    if (held <= 0) continue;
    totalGrowth = (totalGrowth ?? 1) * (1 + stepGains[index]! / held);
  }

  return {
    startDate: sorted[0]!.date,
    endDate: sorted.at(-1)!.date,
    holdings,
    total: holdings.reduce(
      (total, holding) => ({
        startValue: total.startValue + holding.startValue,
        endValue: total.endValue + holding.endValue,
        priceEffect: total.priceEffect + holding.priceEffect,
        quantityEffect: total.quantityEffect + holding.quantityEffect,
        recordedValue: total.recordedValue + holding.recordedValue,
        returnPercent: total.returnPercent,
      }),
      {
        startValue: 0,
        endValue: 0,
        priceEffect: 0,
        quantityEffect: 0,
        recordedValue: 0,
        returnPercent: totalGrowth === null ? null : (totalGrowth - 1) * 100,
      },
    ),
  };
}

/**
 * Attributes each holding's change from a baseline snapshot to what is held
 * now. The snapshots in between decide how much of a sale's effect is price
 * and how much is shares; the current holdings close the last step, so the
 * result always ends at the value being shown even if it is newer than the
 * latest snapshot. Holdings sold entirely since the baseline are included.
 */
export function attributeSinceBaseline(
  points: AttributionPoint[],
  baselineDate: string,
  current: AttributionHolding[],
): Attribution {
  const inPeriod = points.filter((point) => point.date >= baselineDate);
  const latestDate = inPeriod.reduce(
    (latest, point) => (point.date > latest ? point.date : latest),
    baselineDate,
  );
  // Sorting is stable, so sharing the last snapshot's date keeps this last.
  return attributeChanges([
    ...inPeriod,
    { date: latestDate, holdings: current },
  ]);
}
