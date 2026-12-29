/**
 * Two readings of the same history. A range on the portfolio page starts on
 * its real date, so accounts first recorded after it are taken to have held
 * the same shares before then, at that day's market price. The chart of
 * everything recorded shows only what was recorded.
 */

type UntrackedHolding = {
  ticker: string;
  quantity: number;
  /** What it was worth that day; absent when no market price is known. */
  value?: number;
};

type Point = {
  date: string;
  totalValue: number;
  holdings: Array<{
    ticker: string;
    name: string;
    quantity: number;
    value: number;
    costBasis: number;
  }>;
  untracked?: UntrackedHolding[];
};

/** Counts priced holdings that were owned but not yet recorded as held. */
export function withAssumedHoldings<P extends Point>(points: P[]): P[] {
  return points.map((point) => {
    const assumed = (point.untracked ?? []).filter(
      (holding) => holding.value !== undefined,
    );
    if (assumed.length === 0) return point;
    const { untracked, ...rest } = point;
    const holdings = point.holdings.map((holding) => ({ ...holding }));
    for (const { ticker, quantity, value } of assumed) {
      const existing = holdings.find((holding) => holding.ticker === ticker);
      // Cash has no share count: its quantity is its value.
      const shares = ticker ? quantity : 0;
      if (existing) {
        existing.quantity += shares;
        existing.value += value!;
      } else {
        holdings.push({
          ticker,
          name: ticker ? "" : "Cash",
          quantity: shares,
          value: value!,
          costBasis: 0,
        });
      }
    }
    const unpriced = untracked!.filter(
      (holding) => holding.value === undefined,
    );
    return {
      ...rest,
      holdings,
      totalValue:
        point.totalValue +
        assumed.reduce((sum, holding) => sum + holding.value!, 0),
      ...(unpriced.length > 0 ? { untracked: unpriced } : {}),
    } as unknown as P;
  });
}

/** Leaves out days on which no account was being recorded yet. */
export function recordedPoints<P extends Point>(
  points: P[],
  startDate: string | null,
): P[] {
  return points.filter(
    (point) =>
      (startDate === null || point.date >= startDate) &&
      (point.holdings.length > 0 || !point.untracked),
  );
}

/**
 * For each ticker (the empty string is cash) whose share count is assumed on
 * `baselineDate`, the day its account was first recorded.
 */
export function assumedUntil(
  points: Point[],
  baselineDate: string | null,
): Map<string, string> {
  const until = new Map<string, string>();
  if (baselineDate === null) return until;
  const inRange = points
    .filter((point) => point.date >= baselineDate)
    .sort((a, b) => a.date.localeCompare(b.date));
  inRange.forEach((point, index) => {
    const next = inRange[index + 1];
    if (!next) return;
    for (const { ticker, value } of point.untracked ?? []) {
      if (value !== undefined) until.set(ticker, next.date);
    }
  });
  return until;
}
