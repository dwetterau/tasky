/**
 * Reconstructs account snapshots for days the daily sync did not capture.
 *
 * Two sources, both planned here as pure functions so the action that reads
 * and writes Airtable stays thin:
 *
 * - Price history rows (a close price and a share count per position per day)
 *   become snapshots for days before an account's first captured snapshot.
 * - A short hole between two captured snapshots is filled by carrying the
 *   earlier day's share counts forward and repricing them.
 *
 * Neither ever replaces a snapshot that already exists.
 */

import {
  createAccountSnapshotPayload,
  type AccountSnapshotPayload,
  type AccountSnapshotPosition,
} from "./accountSnapshots";

const DAY_MS = 86_400_000;

export type PriceHistoryRow = {
  positionRecordId: string;
  date: string;
  closePrice: number;
  quantity: number;
};

export type BackfillPosition = {
  positionRecordId: string;
  accountRecordId: string;
  ticker: string;
  name: string;
  /**
   * A known share count and its cost basis, used to estimate a past cost
   * basis: the first captured snapshot's where there is one, else today's.
   */
  quantity: number;
  costBasis: number;
};

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/**
 * Cost basis is not recorded historically. Scale the known one by the share
 * count, which is exact when nothing was traded and a fair estimate otherwise;
 * a position with no known shares has no basis to scale.
 */
function estimateCostBasis(position: BackfillPosition, quantity: number) {
  return position.quantity > 0
    ? position.costBasis * (quantity / position.quantity)
    : 0;
}

export function planPriceHistoryBackfill(args: {
  rows: PriceHistoryRow[];
  positions: BackfillPosition[];
  accountNames: ReadonlyMap<string, string>;
  /** Accounts with captured snapshots, and the date of the first one. */
  firstSnapshotDateByAccount: ReadonlyMap<string, string>;
  capturedAt: number;
  startDate?: string;
  endDate?: string;
}): AccountSnapshotPayload[] {
  const positionsById = new Map(
    args.positions.map((position) => [position.positionRecordId, position]),
  );
  const byAccountDate = new Map<string, Map<string, AccountSnapshotPosition>>();
  for (const row of args.rows) {
    const position = positionsById.get(row.positionRecordId);
    if (!position) continue;
    if (!(row.closePrice > 0) || !(row.quantity > 0)) continue;
    if (args.startDate && row.date < args.startDate) continue;
    if (args.endDate && row.date > args.endDate) continue;
    const firstSnapshotDate = args.firstSnapshotDateByAccount.get(
      position.accountRecordId,
    );
    if (firstSnapshotDate !== undefined && row.date >= firstSnapshotDate) {
      continue;
    }
    const key = `${position.accountRecordId}\n${row.date}`;
    const positions = byAccountDate.get(key) ?? new Map();
    // A position listed twice on one day keeps the last row read.
    positions.set(position.positionRecordId, {
      positionRecordId: position.positionRecordId,
      ticker: position.ticker,
      name: position.name,
      quantity: row.quantity,
      costBasis: estimateCostBasis(position, row.quantity),
      value: row.closePrice * row.quantity,
      marketDate: row.date,
    });
    byAccountDate.set(key, positions);
  }
  return [...byAccountDate]
    .map(([key, positions]) => {
      const [accountRecordId, date] = key.split("\n") as [string, string];
      return createAccountSnapshotPayload({
        accountRecordId,
        accountName: args.accountNames.get(accountRecordId) ?? accountRecordId,
        date,
        capturedAt: args.capturedAt,
        positions: [...positions.values()],
        source: "price_history",
      });
    })
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.accountRecordId.localeCompare(b.accountRecordId),
    );
}

export type SnapshotGap = {
  accountRecordId: string;
  date: string;
  /** The latest snapshot before the missing day. */
  previous: AccountSnapshotPayload;
};

/**
 * Missing days that sit between two snapshots of the same account no more
 * than `maxGapDays` apart. An account whose snapshots simply stop is not a
 * gap: nothing says it was still held.
 */
export function findSnapshotGaps(
  snapshots: AccountSnapshotPayload[],
  maxGapDays = 5,
): SnapshotGap[] {
  const byAccount = new Map<string, Map<string, AccountSnapshotPayload>>();
  for (const snapshot of snapshots) {
    const dates = byAccount.get(snapshot.accountRecordId) ?? new Map();
    const existing = dates.get(snapshot.date);
    if (!existing || snapshot.capturedAt >= existing.capturedAt) {
      dates.set(snapshot.date, snapshot);
    }
    byAccount.set(snapshot.accountRecordId, dates);
  }
  const gaps: SnapshotGap[] = [];
  for (const [accountRecordId, dates] of byAccount) {
    const sorted = [...dates.keys()].sort();
    for (let index = 1; index < sorted.length; index += 1) {
      const previousDate = sorted[index - 1]!;
      const missing: string[] = [];
      for (
        let date = addDays(previousDate, 1);
        date < sorted[index]!;
        date = addDays(date, 1)
      ) {
        missing.push(date);
      }
      if (missing.length === 0 || missing.length > maxGapDays) continue;
      for (const date of missing) {
        gaps.push({ accountRecordId, date, previous: dates.get(previousDate)! });
      }
    }
  }
  return gaps.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      a.accountRecordId.localeCompare(b.accountRecordId),
  );
}

/**
 * The snapshot for a missing day: the previous day's positions, repriced where
 * a close for the day is known and left at their previous value where not.
 */
export function fillSnapshotGap(
  gap: SnapshotGap,
  closes: ReadonlyMap<string, { date: string; close: number }>,
  capturedAt: number,
): AccountSnapshotPayload {
  return createAccountSnapshotPayload({
    accountRecordId: gap.accountRecordId,
    accountName: gap.previous.accountName,
    date: gap.date,
    capturedAt,
    source: "carried_forward",
    positions: gap.previous.positions.map((position) => {
      const close = closes.get(position.ticker.trim().toUpperCase());
      const repriced = close !== undefined && position.quantity > 0;
      return {
        positionRecordId: position.positionRecordId,
        ticker: position.ticker,
        name: position.name,
        quantity: position.quantity,
        costBasis: position.costBasis,
        value: repriced ? close.close * position.quantity : position.value,
        previousValue: position.value,
        ...(repriced ? { marketDate: close.date } : {}),
      };
    }),
  });
}
