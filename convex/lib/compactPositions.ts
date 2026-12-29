/**
 * A compact text form for runs of daily positions.
 *
 * Share counts and cost basis rarely change from one day to the next, and
 * tickers and names almost never do. Naming each position once and writing its
 * share count and cost only on the days they change makes a month of
 * snapshots several times smaller than one object per position per day, which
 * matters because Convex bills every byte read and the browser waits for
 * every byte sent.
 */

export type CompactPosition = {
  ticker: string;
  name: string;
  quantity: number;
  value: number;
  costBasis: number;
};

/** [position, value], plus [quantity, cost] when either changed. */
export type PositionEntry =
  | [number, number]
  | [number, number, number, number];

export type PositionTable = Array<[ticker: string, name: string]>;

/** Money to a hundredth of a cent: floating-point noise is most of the text. */
export function compactMoney(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function createPositionEncoder() {
  const table: PositionTable = [];
  const indexes = new Map<string, number>();
  const last: Array<{ quantity: number; costBasis: number } | undefined> = [];
  return {
    table,
    encode(positions: CompactPosition[]): PositionEntry[] {
      // The same holding can appear twice in one account on one day; each
      // occurrence is its own row in the table.
      const seen = new Map<string, number>();
      return positions.map((position) => {
        const identity = JSON.stringify([position.ticker, position.name]);
        const occurrence = seen.get(identity) ?? 0;
        seen.set(identity, occurrence + 1);
        const key = `${occurrence}:${identity}`;
        let index = indexes.get(key);
        if (index === undefined) {
          index = table.length;
          indexes.set(key, index);
          table.push([position.ticker, position.name]);
        }
        const value = compactMoney(position.value);
        const costBasis = compactMoney(position.costBasis);
        const { quantity } = position;
        const previous = last[index];
        if (
          previous?.quantity === quantity &&
          previous.costBasis === costBasis
        ) {
          return [index, value];
        }
        last[index] = { quantity, costBasis };
        return [index, value, quantity, costBasis];
      });
    },
  };
}

export function createPositionDecoder(table: PositionTable) {
  const last: Array<{ quantity: number; costBasis: number } | undefined> = [];
  return (entries: PositionEntry[]): CompactPosition[] =>
    entries.map((entry) => {
      const [index, value] = entry;
      if (entry.length === 4) {
        last[index] = { quantity: entry[2], costBasis: entry[3] };
      }
      const [ticker, name] = table[index]!;
      return { ticker, name, value, ...last[index]! };
    });
}
