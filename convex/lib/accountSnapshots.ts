import { isCashEquivalentTicker } from "./cashEquivalents";

export const ACCOUNT_SNAPSHOT_SCHEMA_VERSION = 1 as const;

export type AccountSnapshotPosition = {
  positionRecordId: string;
  ticker: string;
  name: string;
  quantity: number;
  costBasis: number;
  value: number;
  marketDate?: string;
  previousMarketDate?: string;
  previousValue?: number;
};

/**
 * How a snapshot that was not captured on its own day was reconstructed.
 * Absent on snapshots written by the daily sync.
 */
export type AccountSnapshotSource =
  | "price_history"
  | "carried_forward"
  | "statement";

const SNAPSHOT_SOURCES: readonly string[] = [
  "price_history",
  "carried_forward",
  "statement",
];

export type AccountSnapshotPayload = {
  schemaVersion: typeof ACCOUNT_SNAPSHOT_SCHEMA_VERSION;
  accountRecordId: string;
  accountName: string;
  date: string;
  capturedAt: number;
  positions: AccountSnapshotPosition[];
  totalValue: number;
  totalCostBasis: number;
  source?: AccountSnapshotSource;
};

export type PortfolioSnapshotHistoryPoint = {
  date: string;
  totalValue: number;
  totalCostBasis: number;
  accounts: Array<{
    accountRecordId: string;
    accountName: string;
    value: number;
    costBasis: number;
  }>;
  holdings: Array<{
    ticker: string;
    name: string;
    quantity: number;
    value: number;
    costBasis: number;
  }>;
  /**
   * Shares in accounts whose snapshots only begin after this date but which
   * were evidently already owned: their cost basis is not that first day's
   * price, so they were not bought then. They are left out of `holdings` and
   * the totals because there is no record of their value on this date.
   */
  untracked?: Array<{ ticker: string; quantity: number }>;
};

// A position bought on its account's first snapshot day costs what it is
// worth that day; anything further from the day's price was owned earlier.
const NEW_PURCHASE_TOLERANCE = 0.02;

function ownedBeforeTracking(position: AccountSnapshotPosition): boolean {
  if (!position.ticker.trim() || position.quantity <= 0) return false;
  if (position.value <= 0 || position.costBasis <= 0) return true;
  return (
    Math.abs(position.costBasis - position.value) / position.value >
    NEW_PURCHASE_TOLERANCE
  );
}

export type CompleteAccountSnapshotDay = {
  date: string;
  snapshots: AccountSnapshotPayload[];
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parsePosition(value: unknown): AccountSnapshotPosition | null {
  if (!isObject(value)) return null;
  if (
    typeof value.positionRecordId !== "string" ||
    typeof value.ticker !== "string" ||
    typeof value.name !== "string" ||
    !isFiniteNumber(value.quantity) ||
    !isFiniteNumber(value.costBasis) ||
    !isFiniteNumber(value.value) ||
    (value.marketDate !== undefined && typeof value.marketDate !== "string") ||
    (value.previousMarketDate !== undefined &&
      typeof value.previousMarketDate !== "string") ||
    (value.previousValue !== undefined && !isFiniteNumber(value.previousValue))
  ) {
    return null;
  }
  // Stored snapshots keep the money market ticker; readers see it as cash,
  // which has no share count.
  const cashEquivalent = isCashEquivalentTicker(value.ticker);
  return {
    positionRecordId: value.positionRecordId,
    ticker: cashEquivalent ? "" : value.ticker,
    name: cashEquivalent ? "Cash" : value.name,
    quantity: cashEquivalent ? 0 : value.quantity,
    costBasis: value.costBasis,
    value: value.value,
    ...(value.marketDate === undefined ? {} : { marketDate: value.marketDate }),
    ...(value.previousMarketDate === undefined
      ? {}
      : { previousMarketDate: value.previousMarketDate }),
    ...(value.previousValue === undefined
      ? {}
      : { previousValue: value.previousValue }),
  };
}

export function createAccountSnapshotPayload(args: {
  accountRecordId: string;
  accountName: string;
  date: string;
  capturedAt: number;
  positions: AccountSnapshotPosition[];
  source?: AccountSnapshotSource;
}): AccountSnapshotPayload {
  const positions = [...args.positions].sort(
    (a, b) =>
      a.ticker.localeCompare(b.ticker) ||
      a.positionRecordId.localeCompare(b.positionRecordId),
  );
  return {
    schemaVersion: ACCOUNT_SNAPSHOT_SCHEMA_VERSION,
    accountRecordId: args.accountRecordId,
    accountName: args.accountName,
    date: args.date,
    capturedAt: args.capturedAt,
    positions,
    totalValue: positions.reduce((sum, position) => sum + position.value, 0),
    totalCostBasis: positions.reduce(
      (sum, position) => sum + position.costBasis,
      0,
    ),
    ...(args.source === undefined ? {} : { source: args.source }),
  };
}

export function parseAccountSnapshotPayload(
  value: unknown,
): AccountSnapshotPayload | null {
  if (
    !isObject(value) ||
    value.schemaVersion !== ACCOUNT_SNAPSHOT_SCHEMA_VERSION ||
    typeof value.accountRecordId !== "string" ||
    typeof value.accountName !== "string" ||
    typeof value.date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value.date) ||
    !isFiniteNumber(value.capturedAt) ||
    !Array.isArray(value.positions) ||
    !isFiniteNumber(value.totalValue) ||
    !isFiniteNumber(value.totalCostBasis)
  ) {
    return null;
  }
  const positions = value.positions.map(parsePosition);
  if (positions.some((position) => position === null)) return null;
  return {
    schemaVersion: ACCOUNT_SNAPSHOT_SCHEMA_VERSION,
    accountRecordId: value.accountRecordId,
    accountName: value.accountName,
    date: value.date,
    capturedAt: value.capturedAt,
    positions: positions.filter(
      (position): position is AccountSnapshotPosition => position !== null,
    ),
    totalValue: value.totalValue,
    totalCostBasis: value.totalCostBasis,
    ...(typeof value.source === "string" &&
    SNAPSHOT_SOURCES.includes(value.source)
      ? { source: value.source as AccountSnapshotSource }
      : {}),
  };
}

export function buildCompleteAccountSnapshotDays(
  snapshots: AccountSnapshotPayload[],
  accountRecordIds: Iterable<string>,
): CompleteAccountSnapshotDay[] {
  const selectedAccounts = [...new Set(accountRecordIds)];
  if (selectedAccounts.length === 0) return [];
  const selectedAccountSet = new Set(selectedAccounts);

  const byDate = new Map<string, Map<string, AccountSnapshotPayload>>();
  const firstSnapshotDateByAccount = new Map<string, string>();
  for (const snapshot of snapshots) {
    if (!selectedAccountSet.has(snapshot.accountRecordId)) continue;
    const firstSnapshotDate = firstSnapshotDateByAccount.get(
      snapshot.accountRecordId,
    );
    if (!firstSnapshotDate || snapshot.date < firstSnapshotDate) {
      firstSnapshotDateByAccount.set(snapshot.accountRecordId, snapshot.date);
    }
    const accounts = byDate.get(snapshot.date) ?? new Map();
    const existing = accounts.get(snapshot.accountRecordId);
    if (!existing || snapshot.capturedAt >= existing.capturedAt) {
      accounts.set(snapshot.accountRecordId, snapshot);
    }
    byDate.set(snapshot.date, accounts);
  }

  const days: CompleteAccountSnapshotDay[] = [];
  for (const date of [...byDate.keys()].sort()) {
    const snapshotsByAccount = byDate.get(date)!;
    const activeAccounts = selectedAccounts.filter((accountRecordId) => {
      const firstSnapshotDate = firstSnapshotDateByAccount.get(accountRecordId);
      return firstSnapshotDate !== undefined && firstSnapshotDate <= date;
    });
    if (
      activeAccounts.some(
        (accountRecordId) => !snapshotsByAccount.has(accountRecordId),
      )
    ) {
      continue;
    }
    days.push({
      date,
      snapshots: activeAccounts.map(
        (accountRecordId) => snapshotsByAccount.get(accountRecordId)!,
      ),
    });
  }
  return days;
}

export function buildPortfolioSnapshotHistory(
  snapshots: AccountSnapshotPayload[],
  accountRecordIds: Iterable<string>,
): PortfolioSnapshotHistoryPoint[] {
  // Each selected account's earliest snapshot, for the days before it.
  const selected = new Set(accountRecordIds);
  const firstSnapshots = new Map<string, AccountSnapshotPayload>();
  for (const snapshot of snapshots) {
    if (!selected.has(snapshot.accountRecordId)) continue;
    const first = firstSnapshots.get(snapshot.accountRecordId);
    if (
      !first ||
      snapshot.date < first.date ||
      (snapshot.date === first.date && snapshot.capturedAt >= first.capturedAt)
    ) {
      firstSnapshots.set(snapshot.accountRecordId, snapshot);
    }
  }
  const untrackedOn = (date: string) => {
    const quantities = new Map<string, number>();
    for (const first of firstSnapshots.values()) {
      if (first.date <= date) continue;
      for (const position of first.positions) {
        if (!ownedBeforeTracking(position)) continue;
        const ticker = position.ticker.trim().toUpperCase();
        quantities.set(
          ticker,
          (quantities.get(ticker) ?? 0) + position.quantity,
        );
      }
    }
    return [...quantities]
      .map(([ticker, quantity]) => ({ ticker, quantity }))
      .sort((a, b) => a.ticker.localeCompare(b.ticker));
  };

  return buildCompleteAccountSnapshotDays(snapshots, selected).map(
    ({ date, snapshots: accountSnapshots }) => {
      const accounts = accountSnapshots
        .map((snapshot) => ({
          accountRecordId: snapshot.accountRecordId,
          accountName: snapshot.accountName,
          value: snapshot.totalValue,
          costBasis: snapshot.totalCostBasis,
        }))
        .sort(
          (a, b) =>
            a.accountName.localeCompare(b.accountName) ||
            a.accountRecordId.localeCompare(b.accountRecordId),
        );
      const holdingMap = new Map<
        string,
        {
          ticker: string;
          name: string;
          quantity: number;
          value: number;
          costBasis: number;
        }
      >();
      for (const snapshot of accountSnapshots) {
        for (const position of snapshot.positions) {
          const ticker = position.ticker.trim().toUpperCase();
          const existing = holdingMap.get(ticker);
          if (existing) {
            existing.name ||= position.name;
            existing.quantity += position.quantity;
            existing.value += position.value;
            existing.costBasis += position.costBasis;
          } else {
            holdingMap.set(ticker, {
              ticker,
              name: position.name,
              quantity: position.quantity,
              value: position.value,
              costBasis: position.costBasis,
            });
          }
        }
      }
      const untracked = untrackedOn(date);
      const holdings = [...holdingMap.values()].sort(
        (a, b) => b.value - a.value || a.ticker.localeCompare(b.ticker),
      );
      return {
        date,
        totalValue: accounts.reduce((sum, account) => sum + account.value, 0),
        totalCostBasis: accounts.reduce(
          (sum, account) => sum + account.costBasis,
          0,
        ),
        accounts,
        holdings,
        ...(untracked.length > 0 ? { untracked } : {}),
      };
    },
  );
}
