/**
 * Shapes account snapshots for the Convex cache of snapshot history.
 *
 * Airtable is the source of truth, but reading years of daily snapshots from
 * it takes dozens of sequential requests. A past day never changes, so each
 * account's days are kept in one document per month and Airtable is only
 * asked for the most recent days. Each month is stored as compact text (see
 * compactPositions.ts) because every read is billed by its size.
 */

import type {
  AccountSnapshotPayload,
  AccountSnapshotSource,
} from "./accountSnapshots";
import { ACCOUNT_SNAPSHOT_SCHEMA_VERSION } from "./accountSnapshots";
import {
  compactMoney,
  createPositionDecoder,
  createPositionEncoder,
  type PositionEntry,
  type PositionTable,
} from "./compactPositions";

export type CachedSnapshotDay = {
  date: string;
  accountName: string;
  capturedAt: number;
  totalValue: number;
  totalCostBasis: number;
  source?: AccountSnapshotSource;
  positions: Array<{
    ticker: string;
    name: string;
    quantity: number;
    value: number;
    costBasis: number;
    marketDate?: string;
    previousMarketDate?: string;
    previousValue?: number;
  }>;
};

export type CachedSnapshotMonth = {
  accountRecordId: string;
  /** YYYY-MM */
  month: string;
  days: CachedSnapshotDay[];
};

export function toCachedDay(snapshot: AccountSnapshotPayload): CachedSnapshotDay {
  return {
    date: snapshot.date,
    accountName: snapshot.accountName,
    capturedAt: snapshot.capturedAt,
    totalValue: snapshot.totalValue,
    totalCostBasis: snapshot.totalCostBasis,
    ...(snapshot.source === undefined ? {} : { source: snapshot.source }),
    // Only what the portfolio views read; record ids stay in Airtable.
    positions: snapshot.positions.map((position) => ({
      ticker: position.ticker,
      name: position.name,
      quantity: position.quantity,
      value: position.value,
      costBasis: position.costBasis,
      ...(position.marketDate === undefined
        ? {}
        : { marketDate: position.marketDate }),
      ...(position.previousMarketDate === undefined
        ? {}
        : { previousMarketDate: position.previousMarketDate }),
      ...(position.previousValue === undefined
        ? {}
        : { previousValue: position.previousValue }),
    })),
  };
}

// The previous close is only needed for the latest day's return, so only the
// newest days of a month keep it.
const MARKET_DAYS_KEPT = 2;

type EncodedMonth = {
  t: PositionTable;
  d: Array<{
    /** Date, captured at, total value, total cost basis. */
    h: [string, number, number, number];
    /** Account name, when it differs from the day before. */
    n?: string;
    /** Source. */
    s?: AccountSnapshotSource;
    p: PositionEntry[];
    /** Market dates used by `m`. */
    g?: string[];
    /** Per position: market date, previous market date, previous value. */
    m?: Array<[number | null, number | null, number | null]>;
  }>;
};

/** A month of one account's days as the text stored in Convex. */
export function encodeDays(days: CachedSnapshotDay[]): string {
  const encoder = createPositionEncoder();
  let accountName: string | undefined;
  const encoded = days.map((day, index): EncodedMonth["d"][number] => {
    const entry: EncodedMonth["d"][number] = {
      h: [
        day.date,
        day.capturedAt,
        compactMoney(day.totalValue),
        compactMoney(day.totalCostBasis),
      ],
      p: encoder.encode(day.positions),
    };
    if (day.accountName !== accountName) {
      accountName = day.accountName;
      entry.n = day.accountName;
    }
    if (day.source !== undefined) entry.s = day.source;
    if (
      index >= days.length - MARKET_DAYS_KEPT &&
      day.positions.some((position) => position.previousValue !== undefined)
    ) {
      const dates: string[] = [];
      const dateIndex = (date: string | undefined) => {
        if (date === undefined) return null;
        const known = dates.indexOf(date);
        return known >= 0 ? known : dates.push(date) - 1;
      };
      entry.m = day.positions.map((position) => [
        dateIndex(position.marketDate),
        dateIndex(position.previousMarketDate),
        position.previousValue === undefined
          ? null
          : compactMoney(position.previousValue),
      ]);
      entry.g = dates;
    }
    return entry;
  });
  return JSON.stringify({ t: encoder.table, d: encoded } satisfies EncodedMonth);
}

export function decodeDays(data: string): CachedSnapshotDay[] {
  const { t, d } = JSON.parse(data) as EncodedMonth;
  const decode = createPositionDecoder(t);
  let accountName = "";
  return d.map((day) => {
    accountName = day.n ?? accountName;
    const [date, capturedAt, totalValue, totalCostBasis] = day.h;
    return {
      date,
      accountName,
      capturedAt,
      totalValue,
      totalCostBasis,
      ...(day.s === undefined ? {} : { source: day.s }),
      positions: decode(day.p).map((position, index) => {
        const [market, previousMarket, previousValue] = day.m?.[index] ?? [
          null,
          null,
          null,
        ];
        return {
          ...position,
          ...(market === null ? {} : { marketDate: day.g![market]! }),
          ...(previousMarket === null
            ? {}
            : { previousMarketDate: day.g![previousMarket]! }),
          ...(previousValue === null ? {} : { previousValue }),
        };
      }),
    };
  });
}

export function fromCachedDay(
  accountRecordId: string,
  day: CachedSnapshotDay,
): AccountSnapshotPayload {
  return {
    schemaVersion: ACCOUNT_SNAPSHOT_SCHEMA_VERSION,
    accountRecordId,
    accountName: day.accountName,
    date: day.date,
    capturedAt: day.capturedAt,
    totalValue: day.totalValue,
    totalCostBasis: day.totalCostBasis,
    ...(day.source === undefined ? {} : { source: day.source }),
    positions: day.positions.map((position) => ({
      positionRecordId: "",
      ...position,
    })),
  };
}

/**
 * Groups snapshots into one entry per account and month. Where an account has
 * several snapshots for a day, the most recently captured one wins.
 */
export function groupSnapshotsByMonth(
  snapshots: AccountSnapshotPayload[],
): CachedSnapshotMonth[] {
  const latest = new Map<string, AccountSnapshotPayload>();
  for (const snapshot of snapshots) {
    const key = `${snapshot.accountRecordId}\n${snapshot.date}`;
    const existing = latest.get(key);
    if (!existing || snapshot.capturedAt >= existing.capturedAt) {
      latest.set(key, snapshot);
    }
  }
  const months = new Map<string, CachedSnapshotMonth>();
  for (const snapshot of latest.values()) {
    const month = snapshot.date.slice(0, 7);
    const key = `${snapshot.accountRecordId}\n${month}`;
    const entry = months.get(key) ?? {
      accountRecordId: snapshot.accountRecordId,
      month,
      days: [],
    };
    entry.days.push(toCachedDay(snapshot));
    months.set(key, entry);
  }
  return [...months.values()]
    .map((entry) => ({
      ...entry,
      days: entry.days.sort((a, b) => a.date.localeCompare(b.date)),
    }))
    .sort(
      (a, b) =>
        a.month.localeCompare(b.month) ||
        a.accountRecordId.localeCompare(b.accountRecordId),
    );
}

/** Days already cached for a month, with any re-read days replacing them. */
export function mergeCachedDays(
  existing: CachedSnapshotDay[],
  incoming: CachedSnapshotDay[],
): CachedSnapshotDay[] {
  const byDate = new Map(existing.map((day) => [day.date, day]));
  for (const day of incoming) byDate.set(day.date, day);
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** Splits months into batches small enough for one mutation each. */
export function batchMonths(
  months: CachedSnapshotMonth[],
  maxDaysPerBatch = 400,
): CachedSnapshotMonth[][] {
  const batches: CachedSnapshotMonth[][] = [];
  let current: CachedSnapshotMonth[] = [];
  let days = 0;
  for (const month of months) {
    if (current.length > 0 && days + month.days.length > maxDaysPerBatch) {
      batches.push(current);
      current = [];
      days = 0;
    }
    current.push(month);
    days += month.days.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
