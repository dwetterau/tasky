import {
  compactMoney,
  createPositionDecoder,
  createPositionEncoder,
  type CompactPosition,
  type PositionEntry,
  type PositionTable,
} from "./compactPositions";

/** What the portfolio pages read from each day of snapshot history. */
export type HistoryPoint = {
  date: string;
  totalValue: number;
  totalCostBasis: number;
  holdings: CompactPosition[];
  untracked?: Array<{ ticker: string; quantity: number; value?: number }>;
};

type EncodedHistory = {
  t: PositionTable;
  d: Array<
    [
      date: string,
      totalValue: number,
      totalCostBasis: number,
      holdings: PositionEntry[],
      untracked?: Array<[ticker: string, quantity: number, value?: number]>,
    ]
  >;
};

export function encodeHistory(points: HistoryPoint[]): string {
  const encoder = createPositionEncoder();
  const days = points.map((point): EncodedHistory["d"][number] => {
    const { date, totalValue, totalCostBasis, holdings, untracked } = point;
    const total = compactMoney(totalValue);
    const cost = compactMoney(totalCostBasis);
    const entries = encoder.encode(holdings);
    return untracked
      ? [
          date,
          total,
          cost,
          entries,
          untracked.map(({ ticker, quantity, value }) =>
            value === undefined
              ? [ticker, quantity]
              : [ticker, quantity, compactMoney(value)],
          ),
        ]
      : [date, total, cost, entries];
  });
  return JSON.stringify({ t: encoder.table, d: days } satisfies EncodedHistory);
}

export function decodeHistory(data: string): HistoryPoint[] {
  const { t, d } = JSON.parse(data) as EncodedHistory;
  const decode = createPositionDecoder(t);
  return d.map(([date, totalValue, totalCostBasis, holdings, untracked]) => ({
    date,
    totalValue,
    totalCostBasis,
    holdings: decode(holdings),
    ...(untracked
      ? {
          untracked: untracked.map(([ticker, quantity, value]) => ({
            ticker,
            quantity,
            ...(value === undefined ? {} : { value }),
          })),
        }
      : {}),
  }));
}
