import { v } from "convex/values";
import { makeFunctionReference } from "convex/server";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import { getAuthUserId } from "./auth";
import { decryptApiKey } from "./apiKeys";
import { ApiKeyType } from "./schema";
import {
  ACCOUNT_SNAPSHOT_SCHEMA_VERSION,
  buildCompleteAccountSnapshotDays,
  buildPortfolioSnapshotHistory,
  createAccountSnapshotPayload,
  findLateAccounts,
  parseAccountSnapshotPayload,
  type AccountSnapshotPayload,
  type AccountSnapshotPosition,
} from "./lib/accountSnapshots";
import { isCashEquivalentTicker } from "./lib/cashEquivalents";
import {
  toDailyCloses,
  weekdays,
  type DailyCloses,
} from "./lib/dailyCloses";
import { dayGain, shiftDate } from "./lib/portfolioPeriod";
import {
  fillSnapshotGap,
  findSnapshotGaps,
  planPriceHistoryBackfill,
  type BackfillPosition,
  type PriceHistoryRow,
} from "./lib/snapshotBackfill";
import {
  batchMonths,
  decodeDays,
  fromCachedDay,
  groupSnapshotsByMonth,
} from "./lib/snapshotCache";
import { encodeHistory } from "./lib/compactHistory";
import type { Id } from "./_generated/dataModel";

const POSITIONS_TABLE = "Positions";
const INVESTMENT_ACCOUNTS_TABLE = "Investment Accounts";
const ACCOUNT_SNAPSHOTS_TABLE = "Account Snapshots";
const PRICE_HISTORY_TABLE = "Price History";
const ALPACA_BASE_URL = "https://data.alpaca.markets/v2";
const AIRTABLE_BATCH_SIZE = 10;
const AIRTABLE_THROTTLE_MS = 220;
const AIRTABLE_MAX_RETRIES = 3;
const PRICE_SYNC_LEASE_MS = 30 * 60_000;
// How long a read trusts the snapshot cache before asking Airtable for newer
// days, and how many days back it re-reads in case they were updated. A sync
// writes to the cache itself, so the recheck only has to catch snapshots
// edited directly in Airtable; each one re-reads every account's recent month
// documents, which is why it is hours rather than minutes.
const SNAPSHOT_CACHE_RECHECK_MS = 6 * 60 * 60_000;
const SNAPSHOT_CACHE_REREAD_DAYS = 3;
// How long positions read from Airtable are served again without asking.
const POSITIONS_FRESH_MS = 5 * 60_000;
// Which accounts a portfolio covers changes far less often than its values,
// and every positions read refreshes it.
const POSITION_ACCOUNTS_FRESH_MS = 24 * 60 * 60_000;
// Loads are not worth recording for longer than it takes to look into them.
const LOAD_RECORD_DAYS = 30;
const getTimezoneInternal = makeFunctionReference<
  "query",
  { userId: string },
  string
>("users:getTimezoneInternal");
let nextAirtableRequestAt = 0;

const portfolioCredentialTypes = {
  airtableApiKey: "portfolio_airtable_api_key",
  airtableBaseId: "portfolio_airtable_base_id",
} satisfies Record<string, ApiKeyType>;

type AirtableRecord = {
  id: string;
  createdTime?: string;
  fields: Record<string, unknown>;
};

/** What one portfolio load cost, for portfolioLoads. */
export type LoadStats = { airtableRequests: number; convexBytes: number };

type AirtableListResponse = {
  records?: AirtableRecord[];
  offset?: string;
  error?: {
    type?: string;
    message?: string;
  };
};

type PortfolioCredentials = {
  apiKey: string;
  baseId: string;
};

export type PortfolioConfiguration = {
  id: Id<"portfolios"> | null;
  name: string;
  positionsViewId: string;
  startDate: string;
  isDefault: boolean;
  displayOrder: number;
};

type AlpacaCredentials = {
  apiKey: string;
  secretKey: string;
};

type AlpacaBar = {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  n: number;
  vw: number;
};

type AlpacaBarsResponse = {
  bars?: Record<string, AlpacaBar[]>;
  next_page_token?: string;
};

type YahooChartResponse = {
  chart?: {
    result?: Array<{
      timestamp?: number[];
      indicators?: {
        quote?: Array<{
          open?: Array<number | null>;
          high?: Array<number | null>;
          low?: Array<number | null>;
          close?: Array<number | null>;
          volume?: Array<number | null>;
        }>;
      };
    }> | null;
    error?: { code?: string; description?: string } | null;
  };
};

function asNumber(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function linkedRecordIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function datePart(value: string): string {
  return value.split("T")[0] ?? value;
}

function targetPercentFromAirtable(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n * 100 : null;
}

function currentPriceFromValueAndQuantity(
  value: unknown,
  quantity: unknown,
): number | null {
  const q = Number(quantity);
  const v = Number(value);
  if (
    !q ||
    !Number.isFinite(q) ||
    value === undefined ||
    value === null ||
    !Number.isFinite(v)
  ) {
    return null;
  }
  return v / q;
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/**
 * Gain against cost basis. A position whose cost was never entered has no
 * known gain; counting its whole value as one would swamp the real ones.
 */
export function gainAgainstCost(holding: {
  currentValue: number;
  costBasis: number;
  costedFraction: number;
}) {
  const gainLoss =
    holding.currentValue * holding.costedFraction - holding.costBasis;
  return {
    gainLoss,
    gainLossPercent:
      holding.costBasis > 0 ? (gainLoss / holding.costBasis) * 100 : 0,
  };
}

export function calculateHolding(record: AirtableRecord) {
  const shares = asNumber(record.fields.Quantity);
  const ticker = asString(record.fields.Ticker).trim().toUpperCase();
  const currentValue = asNumber(record.fields.Value);
  const rawCostBasis = record.fields["Cost Basis"];
  const costBasis =
    (!ticker || isCashEquivalentTicker(ticker)) &&
    isBlank(rawCostBasis)
      ? currentValue
      : asNumber(rawCostBasis);
  const currentPrice = currentPriceFromValueAndQuantity(
    record.fields.Value,
    shares,
  );
  const costedFraction =
    ticker && currentValue > 0 && isBlank(rawCostBasis) &&
    !isCashEquivalentTicker(ticker)
      ? 0
      : 1;

  return {
    id: record.id,
    ticker,
    companyName: asString(record.fields.Name),
    costBasis,
    shares,
    currentPrice,
    currentValue,
    ...gainAgainstCost({ currentValue, costBasis, costedFraction }),
    /** Part of the value, 0 to 1, whose cost basis is recorded. */
    costedFraction,
    targetAllocation: targetPercentFromAirtable(record.fields["Target %"]),
    createdAt: record.createdTime ?? new Date().toISOString(),
  };
}

type CalculatedHolding = ReturnType<typeof calculateHolding>;

/**
 * Money market settlement funds are shown as cash. The sync still reads the
 * real ticker from calculateHolding so their Position values stay refreshed.
 */
export function foldCashEquivalent(
  holding: CalculatedHolding,
): CalculatedHolding {
  if (!isCashEquivalentTicker(holding.ticker)) return holding;
  return {
    ...holding,
    ticker: "",
    companyName: "Cash",
    shares: 0,
    currentPrice: null,
  };
}

export function aggregateHoldingsByTicker(
  holdings: CalculatedHolding[],
): CalculatedHolding[] {
  const aggregated = new Map<string, CalculatedHolding>();
  for (const holding of holdings) {
    const existing = aggregated.get(holding.ticker);
    if (!existing) {
      aggregated.set(holding.ticker, { ...holding });
      continue;
    }

    const costedValue =
      existing.currentValue * existing.costedFraction +
      holding.currentValue * holding.costedFraction;
    existing.shares += holding.shares;
    existing.costBasis += holding.costBasis;
    existing.currentValue += holding.currentValue;
    existing.companyName ||= holding.companyName;
    existing.createdAt =
      holding.createdAt < existing.createdAt
        ? holding.createdAt
        : existing.createdAt;
    if (holding.targetAllocation !== null) {
      existing.targetAllocation =
        (existing.targetAllocation ?? 0) + holding.targetAllocation;
    }
    existing.currentPrice =
      existing.shares === 0 ? null : existing.currentValue / existing.shares;
    existing.costedFraction =
      existing.currentValue > 0 ? costedValue / existing.currentValue : 1;
    Object.assign(existing, gainAgainstCost(existing));
  }
  return [...aggregated.values()];
}

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

function getTodayDate(timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function getAlpacaCredentials(): AlpacaCredentials | null {
  const apiKey = process.env.ALPACA_API_KEY?.trim();
  const secretKey = process.env.ALPACA_SECRET_KEY?.trim();
  if (!apiKey || !secretKey) {
    return null;
  }
  return { apiKey, secretKey };
}

async function airtableFetch(
  url: string,
  init: RequestInit,
): Promise<Response> {
  for (let attempt = 0; attempt <= AIRTABLE_MAX_RETRIES; attempt += 1) {
    const now = Date.now();
    const requestAt = Math.max(now, nextAirtableRequestAt);
    nextAirtableRequestAt = requestAt + AIRTABLE_THROTTLE_MS;
    if (requestAt > now) {
      await new Promise((resolve) => setTimeout(resolve, requestAt - now));
    }

    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 429 || attempt === AIRTABLE_MAX_RETRIES) {
      return response;
    }

    const retryAfterSeconds = Number(response.headers.get("retry-after"));
    const retryDelay = Number.isFinite(retryAfterSeconds)
      ? Math.max(AIRTABLE_THROTTLE_MS, retryAfterSeconds * 1_000)
      : 1_000 * 2 ** attempt;
    nextAirtableRequestAt = Math.max(
      nextAirtableRequestAt,
      Date.now() + retryDelay,
    );
  }
  throw new Error("Airtable request retry loop exhausted");
}

async function fetchAirtableRecords({
  apiKey,
  baseId,
  table,
  params,
  stats,
}: {
  apiKey: string;
  baseId: string;
  table: string;
  params: URLSearchParams;
  stats?: LoadStats;
}): Promise<AirtableRecord[]> {
  const records: AirtableRecord[] = [];
  let offset: string | undefined;

  do {
    const pageParams = new URLSearchParams(params);
    if (offset) {
      pageParams.set("offset", offset);
    }
    const url = `https://api.airtable.com/v0/${baseId}/${encodeURIComponent(table)}?${pageParams.toString()}`;
    if (stats) stats.airtableRequests += 1;
    const response = await airtableFetch(url, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    });
    const data = (await response.json()) as AirtableListResponse;
    if (!response.ok) {
      const message =
        data.error?.message ??
        `Airtable request failed with ${response.status}`;
      throw new Error(message);
    }
    records.push(...(data.records ?? []));
    offset = data.offset;
  } while (offset);

  return records;
}

async function createAirtableRecords({
  apiKey,
  baseId,
  table,
  records,
}: {
  apiKey: string;
  baseId: string;
  table: string;
  records: Array<{ fields: Record<string, unknown> }>;
}): Promise<number> {
  let created = 0;

  for (let i = 0; i < records.length; i += AIRTABLE_BATCH_SIZE) {
    const chunk = records.slice(i, i + AIRTABLE_BATCH_SIZE);
    const url = `https://api.airtable.com/v0/${baseId}/${encodeURIComponent(table)}`;
    const response = await airtableFetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ records: chunk, typecast: true }),
    });
    const data = (await response.json()) as AirtableListResponse;
    if (!response.ok) {
      const message =
        data.error?.message ??
        `Airtable create request failed with ${response.status}`;
      throw new Error(message);
    }
    created += chunk.length;
  }

  return created;
}

async function updateAirtableRecords({
  apiKey,
  baseId,
  table,
  records,
}: {
  apiKey: string;
  baseId: string;
  table: string;
  records: Array<{ id: string; fields: Record<string, unknown> }>;
}): Promise<number> {
  let updated = 0;

  for (let i = 0; i < records.length; i += AIRTABLE_BATCH_SIZE) {
    const chunk = records.slice(i, i + AIRTABLE_BATCH_SIZE);
    const url = `https://api.airtable.com/v0/${baseId}/${encodeURIComponent(table)}`;
    const response = await airtableFetch(url, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ records: chunk, typecast: true }),
    });
    const data = (await response.json()) as AirtableListResponse;
    if (!response.ok) {
      const message =
        data.error?.message ??
        `Airtable update request failed with ${response.status}`;
      throw new Error(message);
    }
    updated += chunk.length;
  }

  return updated;
}

async function fetchBarsFromAlpaca(
  tickers: string[],
  startDate: string,
  endDate: string,
  credentials: AlpacaCredentials,
): Promise<Record<string, AlpacaBar[]>> {
  const allBars: Record<string, AlpacaBar[]> = Object.fromEntries(
    tickers.map((ticker) => [ticker, []]),
  );
  let nextPageToken: string | undefined;

  do {
    const params = new URLSearchParams({
      symbols: tickers.join(","),
      start: `${startDate}T00:00:00Z`,
      end: `${endDate}T23:59:59Z`,
      timeframe: "1Day",
      limit: "10000",
      adjustment: "split",
      feed: "iex",
    });
    if (nextPageToken) {
      params.set("page_token", nextPageToken);
    }

    const response = await fetch(
      `${ALPACA_BASE_URL}/stocks/bars?${params.toString()}`,
      {
        headers: {
          "APCA-API-KEY-ID": credentials.apiKey,
          "APCA-API-SECRET-KEY": credentials.secretKey,
          Accept: "application/json",
        },
      },
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Alpaca API error (${response.status}): ${errorText}`);
    }

    const data = (await response.json()) as AlpacaBarsResponse;
    for (const [ticker, bars] of Object.entries(data.bars ?? {})) {
      allBars[ticker] = [...(allBars[ticker] ?? []), ...bars];
    }
    nextPageToken = data.next_page_token;
  } while (nextPageToken);

  return allBars;
}

async function fetchBarsFromYahoo(
  ticker: string,
  startDate: string,
  endDate: string,
): Promise<AlpacaBar[]> {
  const start = Math.floor(new Date(startDate).getTime() / 1000);
  const end = Math.floor(new Date(`${endDate}T23:59:59`).getTime() / 1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=1d&period1=${start}&period2=${end}`;

  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Accept: "application/json",
      },
    });
    if (!response.ok) {
      console.warn(`Yahoo Finance error for ${ticker}: ${response.status}`);
      return [];
    }

    const data = (await response.json()) as YahooChartResponse;
    const result = data.chart?.result?.[0];
    const timestamps = result?.timestamp ?? [];
    const quote = result?.indicators?.quote?.[0];
    if (data.chart?.error || !result || !quote) {
      console.warn(`Yahoo Finance: No data for ${ticker}`);
      return [];
    }

    const bars: AlpacaBar[] = [];
    for (let i = 0; i < timestamps.length; i++) {
      const open = quote.open?.[i];
      const high = quote.high?.[i];
      const low = quote.low?.[i];
      const close = quote.close?.[i];
      const volume = quote.volume?.[i];
      if (open == null || high == null || low == null || close == null) {
        continue;
      }

      bars.push({
        t: new Date(timestamps[i]! * 1000).toISOString(),
        o: open,
        h: high,
        l: low,
        c: close,
        v: volume ?? 0,
        n: 0,
        vw: 0,
      });
    }

    return bars;
  } catch (error) {
    console.error(`Yahoo Finance fetch error for ${ticker}:`, error);
    return [];
  }
}

export function supportsMarketPriceLookup(ticker: string): boolean {
  return /^[A-Z][A-Z0-9.-]*$/.test(ticker);
}

async function updatePositionValues(
  credentials: PortfolioCredentials,
  positions: Array<{
    positionRecordId: string;
    shares: number;
    closePrice: number;
  }>,
): Promise<number> {
  if (positions.length === 0) return 0;

  return await updateAirtableRecords({
    apiKey: credentials.apiKey,
    baseId: credentials.baseId,
    table: POSITIONS_TABLE,
    records: positions.map((position) => ({
      id: position.positionRecordId,
      fields: {
        Value: position.closePrice * position.shares,
      },
    })),
  });
}

function subtractDays(dateStr: string, days: number): string {
  const date = new Date(`${dateStr}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

async function fetchLatestPrices(
  tickers: string[],
  endDate: string,
  credentials: AlpacaCredentials,
): Promise<{
  prices: Map<
    string,
    {
      date: string;
      close: number;
      previousDate: string | null;
      previousClose: number | null;
    }
  >;
  yahooTickers: string[];
}> {
  if (tickers.length === 0) {
    return { prices: new Map(), yahooTickers: [] };
  }
  const marketTickers = tickers.filter(supportsMarketPriceLookup);
  if (marketTickers.length === 0) {
    return { prices: new Map(), yahooTickers: [] };
  }
  const startDate = subtractDays(endDate, 10);
  const bars = await fetchBarsFromAlpaca(
    marketTickers,
    startDate,
    endDate,
    credentials,
  );
  const yahooTickers: string[] = [];
  for (const ticker of marketTickers) {
    if ((bars[ticker] ?? []).length > 0) continue;
    const yahooBars = await fetchBarsFromYahoo(ticker, startDate, endDate);
    if (yahooBars.length > 0) {
      bars[ticker] = yahooBars;
      yahooTickers.push(ticker);
    }
  }
  const prices = new Map<
    string,
    {
      date: string;
      close: number;
      previousDate: string | null;
      previousClose: number | null;
    }
  >();
  for (const ticker of tickers) {
    const sortedBars = [...(bars[ticker] ?? [])].sort((a, b) =>
      datePart(a.t).localeCompare(datePart(b.t)),
    );
    const latest = sortedBars[sortedBars.length - 1];
    const previous = sortedBars[sortedBars.length - 2];
    if (latest) {
      prices.set(ticker, {
        date: datePart(latest.t),
        close: latest.c,
        previousDate: previous ? datePart(previous.t) : null,
        previousClose: previous?.c ?? null,
      });
    }
  }
  return { prices, yahooTickers };
}

async function getInvestmentAccountNames(
  credentials: PortfolioCredentials,
  accountRecordIds: Set<string>,
): Promise<Map<string, string>> {
  if (accountRecordIds.size === 0) return new Map();
  const records = await fetchAirtableRecords({
    apiKey: credentials.apiKey,
    baseId: credentials.baseId,
    table: INVESTMENT_ACCOUNTS_TABLE,
    params: new URLSearchParams(),
  });
  return new Map(
    records
      .filter((record) => accountRecordIds.has(record.id))
      .map((record) => [
        record.id,
        asString(record.fields.Name).trim() || record.id,
      ]),
  );
}

function snapshotFields(
  payload: ReturnType<typeof createAccountSnapshotPayload>,
): Record<string, unknown> {
  return {
    Name: `${payload.accountRecordId}:${payload.date}`,
    Account: [payload.accountRecordId],
    Date: payload.date,
    "Snapshot JSON": JSON.stringify(payload),
    "Total Value": payload.totalValue,
    "Total Cost Basis": payload.totalCostBasis,
    "Position Count": payload.positions.length,
    "Schema Version": ACCOUNT_SNAPSHOT_SCHEMA_VERSION,
  };
}

async function upsertAccountSnapshots(
  credentials: PortfolioCredentials,
  payloads: ReturnType<typeof createAccountSnapshotPayload>[],
): Promise<{ created: number; updated: number }> {
  if (payloads.length === 0) return { created: 0, updated: 0 };
  const date = payloads[0]!.date;
  const params = new URLSearchParams();
  params.set("filterByFormula", `{Date} = '${date}'`);
  const existing = await fetchAirtableRecords({
    apiKey: credentials.apiKey,
    baseId: credentials.baseId,
    table: ACCOUNT_SNAPSHOTS_TABLE,
    params,
  });
  const existingByName = new Map(
    existing.map((record) => [asString(record.fields.Name), record.id]),
  );
  const creates: Array<{ fields: Record<string, unknown> }> = [];
  const updates: Array<{
    id: string;
    fields: Record<string, unknown>;
  }> = [];
  for (const payload of payloads) {
    const name = `${payload.accountRecordId}:${payload.date}`;
    const fields = snapshotFields(payload);
    const recordId = existingByName.get(name);
    if (recordId) {
      updates.push({ id: recordId, fields });
    } else {
      creates.push({ fields });
    }
  }
  const created = await createAirtableRecords({
    apiKey: credentials.apiKey,
    baseId: credentials.baseId,
    table: ACCOUNT_SNAPSHOTS_TABLE,
    records: creates,
  });
  const updated = await updateAirtableRecords({
    apiKey: credentials.apiKey,
    baseId: credentials.baseId,
    table: ACCOUNT_SNAPSHOTS_TABLE,
    records: updates,
  });
  return { created, updated };
}

async function fetchAccountSnapshotPayloads(
  credentials: PortfolioCredentials,
  startDate: string,
  stats?: LoadStats,
): Promise<{ recordCount: number; snapshots: AccountSnapshotPayload[] }> {
  const params = new URLSearchParams();
  params.set("filterByFormula", `{Date} >= '${startDate}'`);
  // Only the payload is read; leaving out the other columns keeps pages small.
  params.append("fields[]", "Snapshot JSON");
  params.set("sort[0][field]", "Date");
  params.set("sort[0][direction]", "asc");
  const records = await fetchAirtableRecords({
    apiKey: credentials.apiKey,
    baseId: credentials.baseId,
    table: ACCOUNT_SNAPSHOTS_TABLE,
    params,
    stats,
  });
  const snapshots = records.flatMap((record) => {
    const serialized = record.fields["Snapshot JSON"];
    if (typeof serialized !== "string") return [];
    try {
      const parsed = parseAccountSnapshotPayload(JSON.parse(serialized));
      return parsed ? [parsed] : [];
    } catch {
      return [];
    }
  });
  return { recordCount: records.length, snapshots };
}

async function readSnapshotsFromAirtable(
  credentials: PortfolioCredentials,
  startDate: string,
  stats?: LoadStats,
): Promise<AccountSnapshotPayload[]> {
  const { recordCount, snapshots } = await fetchAccountSnapshotPayloads(
    credentials,
    startDate,
    stats,
  );
  if (recordCount > 0 && snapshots.length === 0) {
    throw new Error("Account snapshot rows contain invalid JSON.");
  }
  return snapshots;
}

/**
 * Account snapshots from a date onward, served from the Convex cache.
 *
 * Airtable is only asked for days near the end of the cache, and only every
 * few hours, because a sync adds its own snapshots. Without a usable cache
 * one is built in the background and this read goes to Airtable. A snapshot
 * changed in Airtable further back than the re-read window is not picked up
 * until the cache is rebuilt (see rebuildSnapshotCache).
 */
async function readCachedAccountSnapshots(
  ctx: ActionCtx,
  userId: string,
  credentials: PortfolioCredentials,
  accountRecordIds: Iterable<string>,
  startDate: string,
  stats?: LoadStats,
): Promise<AccountSnapshotPayload[]> {
  const cache = await ctx.runMutation(internal.portfolioSnapshotCache.claim, {
    userId,
    baseId: credentials.baseId,
    staleBefore: Date.now() - SNAPSHOT_CACHE_RECHECK_MS,
  });
  if (cache.status === "building") {
    return await readSnapshotsFromAirtable(credentials, startDate, stats);
  }
  if (cache.status === "refresh") {
    try {
      const snapshots = await readSnapshotsFromAirtable(
        credentials,
        subtractDays(cache.cachedThrough, SNAPSHOT_CACHE_REREAD_DAYS),
        stats,
      );
      for (const months of batchMonths(groupSnapshotsByMonth(snapshots))) {
        await ctx.runMutation(internal.portfolioSnapshotCache.upsertMonths, {
          userId,
          months,
        });
      }
      await ctx.runMutation(internal.portfolioSnapshotCache.advance, {
        userId,
        baseId: credentials.baseId,
        cachedThrough: latestSnapshotDateOf(snapshots),
      });
    } catch (error) {
      // What is cached is still right, only possibly missing recent days.
      console.warn("Unable to refresh cached account snapshots:", error);
      await ctx.runMutation(internal.portfolioSnapshotCache.markStale, {
        userId,
      });
    }
  }

  const months = await ctx.runQuery(
    internal.portfolioSnapshotCache.readMonths,
    {
      userId,
      accountRecordIds: [...new Set(accountRecordIds)],
      fromMonth: startDate.slice(0, 7),
    },
  );
  return months.flatMap(({ accountRecordId, data }) => {
    if (stats) stats.convexBytes += data.length;
    return decodeDays(data)
      .filter((day) => day.date >= startDate)
      .map((day) => fromCachedDay(accountRecordId, day));
  });
}

function latestSnapshotDateOf(snapshots: AccountSnapshotPayload[]): string {
  return snapshots.reduce(
    (latest, snapshot) => (snapshot.date > latest ? snapshot.date : latest),
    "0000-01-01",
  );
}

/** Adds just-synced snapshots to the cache. Never fails the sync. */
async function cacheSyncedSnapshots(
  ctx: ActionCtx,
  userId: string,
  baseId: string,
  date: string,
  payloads: AccountSnapshotPayload[],
): Promise<void> {
  try {
    // Parsed as if read back from Airtable, so both routes cache the same.
    const snapshots = payloads.flatMap((payload) => {
      const parsed = parseAccountSnapshotPayload(payload);
      return parsed ? [parsed] : [];
    });
    await ctx.runMutation(internal.portfolioSnapshotCache.recordSynced, {
      userId,
      baseId,
      date,
      contiguousFrom: subtractDays(date, SNAPSHOT_CACHE_REREAD_DAYS),
      months: groupSnapshotsByMonth(snapshots),
    });
  } catch (error) {
    console.warn("Unable to cache synced account snapshots:", error);
    await ctx.runMutation(internal.portfolioSnapshotCache.markStale, {
      userId,
    });
  }
}

export async function readPortfolioSnapshotHistories(
  ctx: ActionCtx,
  userId: string,
  portfolios: Array<{ key: string; portfolio: PortfolioConfiguration }>,
  allKey: string | null,
  maxPoints: number,
  readPositions?: PositionsReader,
): Promise<
  Map<string, { startDate: string; values: Array<number | null> }>
> {
  const [apiKey, baseId, timezone] = await Promise.all([
    getCredential(ctx, userId, portfolioCredentialTypes.airtableApiKey),
    getCredential(ctx, userId, portfolioCredentialTypes.airtableBaseId),
    ctx.runQuery(getTimezoneInternal, { userId }),
  ]);
  if (!apiKey || !baseId) {
    throw new Error("Portfolio credentials are unavailable");
  }

  const accountIdsByPortfolio = new Map<string, Set<string>>();
  const allAccountIds = new Set<string>();
  for (const { key, portfolio } of portfolios) {
    const records = await (
      readPositions ??
      ((credentials, selected) =>
        fetchPortfolioPositionRecords(credentials, selected))
    )({ apiKey, baseId }, [portfolio]);
    const accountIds = new Set(
      records.flatMap((record) => linkedRecordIds(record.fields.Account)),
    );
    accountIdsByPortfolio.set(key, accountIds);
    for (const accountId of accountIds) allAccountIds.add(accountId);
  }
  if (allKey) accountIdsByPortfolio.set(allKey, allAccountIds);

  const safeMaxPoints = Math.max(1, Math.floor(maxPoints));
  const startDate = subtractDays(getTodayDate(timezone), safeMaxPoints - 1);
  const snapshots = await readCachedAccountSnapshots(
    ctx,
    userId,
    { apiKey, baseId },
    allAccountIds,
    startDate,
  );

  return new Map(
    [...accountIdsByPortfolio].map(([key, accountIds]) => {
      const valuesByDate = new Map(
        buildPortfolioSnapshotHistory(snapshots, accountIds).map((point) => [
          point.date,
          point.totalValue,
        ]),
      );
      return [
        key,
        {
          startDate,
          values: Array.from({ length: safeMaxPoints }, (_, index) => {
            const date = subtractDays(startDate, -index);
            return valuesByDate.get(date) ?? null;
          }),
        },
      ] as const;
    }),
  );
}

async function fetchViewRecords(
  credentials: PortfolioCredentials,
  viewId: string,
  stats?: LoadStats,
): Promise<AirtableRecord[]> {
  const params = new URLSearchParams();
  params.set("view", viewId);
  params.set("sort[0][field]", "Ticker");
  params.set("sort[0][direction]", "asc");
  return await fetchAirtableRecords({
    apiKey: credentials.apiKey,
    baseId: credentials.baseId,
    table: POSITIONS_TABLE,
    params,
    stats,
  });
}

function dedupeRecords(groups: AirtableRecord[][]): AirtableRecord[] {
  return [
    ...new Map(groups.flat().map((record) => [record.id, record])).values(),
  ];
}

export type PositionsReader = (
  credentials: PortfolioCredentials,
  portfolios: PortfolioConfiguration[],
) => Promise<AirtableRecord[]>;

/** Views are read side by side; airtableFetch spaces the requests out. */
async function fetchPortfolioPositionRecords(
  credentials: PortfolioCredentials,
  portfolios: PortfolioConfiguration[],
): Promise<AirtableRecord[]> {
  return dedupeRecords(
    await Promise.all(
      portfolios.map((portfolio) =>
        fetchViewRecords(credentials, portfolio.positionsViewId),
      ),
    ),
  );
}

/**
 * A reader that asks Airtable for each view once, for a run that looks at the
 * same portfolios several ways.
 */
export function createPositionsReader(): PositionsReader {
  const views = new Map<string, Promise<AirtableRecord[]>>();
  return async (credentials, portfolios) =>
    dedupeRecords(
      await Promise.all(
        portfolios.map(({ positionsViewId }) => {
          const key = `${credentials.baseId}/${positionsViewId}`;
          let records = views.get(key);
          if (!records) {
            records = fetchViewRecords(credentials, positionsViewId);
            views.set(key, records);
            // A failed read is tried again by the next portfolio to need it.
            records.catch(() => views.delete(key));
          }
          return records;
        }),
      ),
    );
}

const POSITION_FIELDS = [
  "Quantity",
  "Ticker",
  "Value",
  "Cost Basis",
  "Name",
  "Target %",
  "Account",
] as const;

function accountIdsOf(records: AirtableRecord[]): string[] {
  return [
    ...new Set(
      records.flatMap((record) => linkedRecordIds(record.fields.Account)),
    ),
  ];
}

/** Reads views from Airtable and keeps them for the next load. */
async function refreshViews(
  ctx: ActionCtx,
  userId: string,
  credentials: PortfolioCredentials,
  viewIds: string[],
  stats?: LoadStats,
): Promise<Map<string, AirtableRecord[]>> {
  const fetchedAt = Date.now();
  const views = await Promise.all(
    viewIds.map(async (viewId) => {
      const records = (await fetchViewRecords(credentials, viewId, stats)).map(
        ({ id, createdTime, fields }): AirtableRecord => ({
          id,
          createdTime,
          fields: Object.fromEntries(
            POSITION_FIELDS.flatMap((name) =>
              fields[name] === undefined ? [] : [[name, fields[name]]],
            ),
          ),
        }),
      );
      const data = JSON.stringify(records);
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(data),
      );
      return {
        viewId,
        records,
        data,
        contentHash: Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join(""),
      };
    }),
  );
  await ctx.runMutation(internal.portfolioPositionCache.storeViews, {
    userId,
    baseId: credentials.baseId,
    fetchedAt,
    views: views.map(({ viewId, records, data, contentHash }) => ({
      viewId,
      contentHash,
      accountRecordIds: accountIdsOf(records),
      data,
    })),
  });
  return new Map(views.map(({ viewId, records }) => [viewId, records]));
}

/** Position records, from the cache where it is no older than `maxAgeMs`. */
async function readCachedPositions(
  ctx: ActionCtx,
  userId: string,
  credentials: PortfolioCredentials,
  portfolios: PortfolioConfiguration[],
  maxAgeMs: number,
  stats?: LoadStats,
): Promise<{ records: AirtableRecord[]; fetchedAt: number }> {
  const now = Date.now();
  const viewIds = [
    ...new Set(portfolios.map((portfolio) => portfolio.positionsViewId)),
  ];
  const cached = await ctx.runQuery(internal.portfolioPositionCache.readViews, {
    userId,
    baseId: credentials.baseId,
    viewIds,
    fetchedSince: Math.max(0, now - maxAgeMs),
    includeRecords: true,
  });
  const byView = new Map<string, AirtableRecord[]>();
  let fetchedAt = now;
  for (const view of cached) {
    if (view.data === undefined) continue;
    if (stats) stats.convexBytes += view.data.length;
    byView.set(view.viewId, JSON.parse(view.data) as AirtableRecord[]);
    fetchedAt = Math.min(fetchedAt, view.fetchedAt);
  }
  const missing = viewIds.filter((viewId) => !byView.has(viewId));
  if (missing.length > 0) {
    const fresh = await refreshViews(ctx, userId, credentials, missing, stats);
    for (const [viewId, records] of fresh) byView.set(viewId, records);
  }
  return {
    records: dedupeRecords(viewIds.map((viewId) => byView.get(viewId)!)),
    fetchedAt,
  };
}

/** The accounts the given portfolios hold positions in. */
async function readPortfolioAccountIds(
  ctx: ActionCtx,
  userId: string,
  credentials: PortfolioCredentials,
  portfolios: PortfolioConfiguration[],
  stats?: LoadStats,
): Promise<Set<string>> {
  const viewIds = [
    ...new Set(portfolios.map((portfolio) => portfolio.positionsViewId)),
  ];
  const cached = await ctx.runQuery(internal.portfolioPositionCache.readViews, {
    userId,
    baseId: credentials.baseId,
    viewIds,
    fetchedSince: Date.now() - POSITION_ACCOUNTS_FRESH_MS,
    includeRecords: false,
  });
  const known = new Set(cached.map((view) => view.viewId));
  const missing = viewIds.filter((viewId) => !known.has(viewId));
  const accountIds = new Set(cached.flatMap((view) => view.accountRecordIds));
  if (missing.length > 0) {
    const fresh = await refreshViews(ctx, userId, credentials, missing, stats);
    for (const records of fresh.values()) {
      for (const accountId of accountIdsOf(records)) accountIds.add(accountId);
    }
  }
  return accountIds;
}

async function getCredential(
  ctx: ActionCtx,
  userId: string,
  type: ApiKeyType,
): Promise<string | null> {
  const row = await ctx.runQuery(internal.apiKeys.getLatestByTypeInternal, {
    userId,
    type,
  });
  if (!row) return null;
  const value = await decryptApiKey(row.encryptedValue, row.iv);
  return value.trim() || null;
}

export async function getPortfolioConfigurations(
  ctx: ActionCtx,
  userId: string,
): Promise<PortfolioConfiguration[]> {
  const configured = await ctx.runQuery(
    internal.portfolios.listForUserInternal,
    { userId },
  );
  if (configured.length > 0) {
    return configured.map((portfolio) => ({
      id: portfolio._id,
      name: portfolio.name,
      positionsViewId: portfolio.airtableViewId,
      startDate: portfolio.startDate,
      isDefault: portfolio.isDefault,
      displayOrder: portfolio.displayOrder,
    }));
  }
  return [];
}

async function resolvePortfolioConfiguration(
  ctx: ActionCtx,
  userId: string,
  portfolioId?: Id<"portfolios">,
): Promise<PortfolioConfiguration | null> {
  const portfolios = await getPortfolioConfigurations(ctx, userId);
  if (portfolioId) {
    const selected = portfolios.find(
      (portfolio) => portfolio.id === portfolioId,
    );
    if (!selected) throw new Error("Portfolio not found or access denied");
    return selected;
  }
  return (
    portfolios.find((portfolio) => portfolio.isDefault) ?? portfolios[0] ?? null
  );
}

type PortfolioReadSelection = {
  portfolioId?: Id<"portfolios">;
  portfolioIds?: Id<"portfolios">[];
  allPortfolios?: boolean;
};

async function resolvePortfolioSelection(
  ctx: ActionCtx,
  userId: string,
  selection: PortfolioReadSelection,
): Promise<PortfolioConfiguration[]> {
  const selectorCount =
    (selection.portfolioId ? 1 : 0) +
    (selection.portfolioIds ? 1 : 0) +
    (selection.allPortfolios ? 1 : 0);
  if (selectorCount > 1) {
    throw new Error("Choose only one portfolio selection mode");
  }

  const portfolios = await getPortfolioConfigurations(ctx, userId);
  if (selection.allPortfolios) return portfolios;

  if (selection.portfolioIds) {
    const selectedIds = new Set(selection.portfolioIds);
    if (selectedIds.size === 0) {
      throw new Error("Select at least one portfolio");
    }
    const selected = portfolios.filter(
      (portfolio) => portfolio.id && selectedIds.has(portfolio.id),
    );
    if (selected.length !== selectedIds.size) {
      throw new Error("Portfolio not found or access denied");
    }
    return selected;
  }

  if (selection.portfolioId) {
    const selected = portfolios.find(
      (portfolio) => portfolio.id === selection.portfolioId,
    );
    if (!selected) throw new Error("Portfolio not found or access denied");
    return [selected];
  }

  const selected =
    portfolios.find((portfolio) => portfolio.isDefault) ?? portfolios[0];
  return selected ? [selected] : [];
}

export const getSyncStateInternal = internalQuery({
  args: { userId: v.string() },
  returns: v.union(v.object({ lastSyncedAt: v.number() }), v.null()),
  handler: async (ctx, { userId }) => {
    const row = await ctx.db
      .query("portfolioSyncStates")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    return row ? { lastSyncedAt: row.lastSyncedAt } : null;
  },
});

export const recordSyncInternal = internalMutation({
  args: { userId: v.string(), lastSyncedAt: v.number() },
  returns: v.number(),
  handler: async (ctx, { userId, lastSyncedAt }) => {
    const row = await ctx.db
      .query("portfolioSyncStates")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    if (row) {
      await ctx.db.patch(row._id, { lastSyncedAt });
    } else {
      await ctx.db.insert("portfolioSyncStates", { userId, lastSyncedAt });
    }
    return lastSyncedAt;
  },
});

export const acquireSyncLeaseInternal = internalMutation({
  args: {
    userId: v.string(),
    leaseId: v.string(),
    startedAt: v.number(),
  },
  returns: v.boolean(),
  handler: async (ctx, { userId, leaseId, startedAt }) => {
    const row = await ctx.db
      .query("portfolioSyncStates")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    if (
      row?.syncStartedAt !== undefined &&
      startedAt - row.syncStartedAt < PRICE_SYNC_LEASE_MS
    ) {
      return false;
    }
    if (row) {
      await ctx.db.patch(row._id, {
        syncLeaseId: leaseId,
        syncStartedAt: startedAt,
      });
    } else {
      await ctx.db.insert("portfolioSyncStates", {
        userId,
        lastSyncedAt: 0,
        syncLeaseId: leaseId,
        syncStartedAt: startedAt,
      });
    }
    return true;
  },
});

export const releaseSyncLeaseInternal = internalMutation({
  args: { userId: v.string(), leaseId: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId, leaseId }) => {
    const row = await ctx.db
      .query("portfolioSyncStates")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    if (row?.syncLeaseId === leaseId) {
      await ctx.db.patch(row._id, {
        syncLeaseId: undefined,
        syncStartedAt: undefined,
      });
    }
    return null;
  },
});

const loadClient = v.optional(v.union(v.literal("web"), v.literal("ios")));

export const recordLoad = internalMutation({
  args: {
    userId: v.string(),
    kind: v.union(v.literal("snapshot"), v.literal("history")),
    client: v.union(v.literal("web"), v.literal("ios"), v.literal("unknown")),
    portfolioIds: v.array(v.string()),
    allPortfolios: v.boolean(),
    startDate: v.optional(v.string()),
    status: v.string(),
    durationMs: v.number(),
    airtableRequests: v.number(),
    convexBytes: v.number(),
    responseBytes: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await ctx.db.insert("portfolioLoads", { ...args, at: Date.now() });
    return null;
  },
});

/** Runs one load and records what it asked for and what it cost. */
async function recordingLoad<
  T extends { status: string },
  Args extends PortfolioReadSelection & {
    startDate?: string;
    client?: "web" | "ios";
  },
>(
  ctx: ActionCtx,
  userId: string,
  kind: "snapshot" | "history",
  args: Args,
  load: (
    portfolios: PortfolioConfiguration[],
    stats: LoadStats,
  ) => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  const stats: LoadStats = { airtableRequests: 0, convexBytes: 0 };
  const portfolios = await resolvePortfolioSelection(ctx, userId, args);
  const result = await load(portfolios, stats);
  try {
    await ctx.runMutation(internal.portfolio.recordLoad, {
      userId,
      kind,
      client: args.client ?? "unknown",
      portfolioIds: portfolios.flatMap(({ id }) => (id ? [String(id)] : [])),
      allPortfolios: args.allPortfolios ?? false,
      ...(args.startDate ? { startDate: args.startDate } : {}),
      status: result.status,
      durationMs: Date.now() - startedAt,
      ...stats,
      responseBytes: JSON.stringify(result).length,
    });
  } catch (error) {
    console.warn("Unable to record a portfolio load:", error);
  }
  return result;
}

const MAX_LOADS_READ = 500;

/** Recent portfolio loads, newest first, for the MCP server. */
export const listLoadsForMcp = internalQuery({
  args: { userId: v.string(), since: v.number() },
  returns: v.object({
    portfolios: v.array(v.object({ id: v.string(), name: v.string() })),
    loads: v.array(
      v.object({
        at: v.number(),
        kind: v.string(),
        client: v.string(),
        portfolioIds: v.array(v.string()),
        allPortfolios: v.boolean(),
        startDate: v.optional(v.string()),
        status: v.string(),
        durationMs: v.number(),
        airtableRequests: v.number(),
        convexBytes: v.number(),
        responseBytes: v.number(),
      }),
    ),
    truncated: v.boolean(),
  }),
  handler: async (ctx, { userId, since }) => {
    const [portfolios, loads] = await Promise.all([
      ctx.db
        .query("portfolios")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(20),
      ctx.db
        .query("portfolioLoads")
        .withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", since))
        .order("desc")
        .take(MAX_LOADS_READ + 1),
    ]);
    return {
      portfolios: portfolios.map(({ _id, name }) => ({
        id: String(_id),
        name,
      })),
      loads: loads
        .slice(0, MAX_LOADS_READ)
        .map((load) => ({
          at: load.at,
          kind: load.kind,
          client: load.client,
          portfolioIds: load.portfolioIds,
          allPortfolios: load.allPortfolios,
          startDate: load.startDate,
          status: load.status,
          durationMs: load.durationMs,
          airtableRequests: load.airtableRequests,
          convexBytes: load.convexBytes,
          responseBytes: load.responseBytes,
        })),
      truncated: loads.length > MAX_LOADS_READ,
    };
  },
});

export const cleanupLoads = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const old = await ctx.db
      .query("portfolioLoads")
      .withIndex("by_at", (q) =>
        q.lt("at", Date.now() - LOAD_RECORD_DAYS * 86_400_000),
      )
      .take(1_000);
    for (const load of old) await ctx.db.delete(load._id);
    if (old.length === 1_000) {
      await ctx.scheduler.runAfter(0, internal.portfolio.cleanupLoads, {});
    }
    return null;
  },
});

export const getSnapshot = action({
  args: {
    includePriceStatus: v.optional(v.boolean()),
    /**
     * Answer from the last positions read however old they are, so a page has
     * something to show at once. `positionsFetchedAt` says how old that is;
     * callers follow up without this when it is not recent.
     */
    allowStale: v.optional(v.boolean()),
    client: loadClient,
    portfolioId: v.optional(v.id("portfolios")),
    portfolioIds: v.optional(v.array(v.id("portfolios"))),
    allPortfolios: v.optional(v.boolean()),
  },
  returns: v.object({
    status: v.union(
      v.literal("ok"),
      v.literal("no_credentials"),
      v.literal("airtable_error"),
    ),
    message: v.optional(v.string()),
    positionsFetchedAt: v.optional(v.number()),
    holdings: v.array(
      v.object({
        id: v.string(),
        ticker: v.string(),
        companyName: v.string(),
        costBasis: v.number(),
        shares: v.number(),
        currentPrice: v.union(v.number(), v.null()),
        currentValue: v.number(),
        gainLoss: v.number(),
        gainLossPercent: v.number(),
        costedFraction: v.number(),
        targetAllocation: v.union(v.number(), v.null()),
        createdAt: v.string(),
        latestPriceDate: v.optional(v.union(v.string(), v.null())),
        previousPriceDate: v.optional(v.union(v.string(), v.null())),
        dayReturn: v.optional(v.union(v.number(), v.null())),
        dayReturnPercent: v.optional(v.union(v.number(), v.null())),
      }),
    ),
    summary: v.object({
      totalCost: v.number(),
      totalCurrentValue: v.number(),
      gainLoss: v.number(),
      gainLossPercent: v.number(),
      holdingsCount: v.number(),
      snapshotCapturedAt: v.union(v.number(), v.null()),
      latestPriceDate: v.union(v.string(), v.null()),
      dayReturnDate: v.union(v.string(), v.null()),
      dayReturn: v.union(v.number(), v.null()),
      dayReturnPercent: v.union(v.number(), v.null()),
    }),
  }),
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    return await recordingLoad(
      ctx,
      userId,
      "snapshot",
      args,
      async (portfolios, stats) => {
        let positionsFetchedAt = Date.now();
        const result = await readPortfolioSnapshot(
          ctx,
          userId,
          args.includePriceStatus ?? true,
          portfolios,
          {
            stats,
            readPositions: async (credentials, selected) => {
              const { records, fetchedAt } = await readCachedPositions(
                ctx,
                userId,
                credentials,
                selected,
                args.allowStale ? Infinity : POSITIONS_FRESH_MS,
                stats,
              );
              positionsFetchedAt = fetchedAt;
              return records;
            },
          },
        );
        return {
          ...result,
          positionsFetchedAt:
            result.status === "ok" ? positionsFetchedAt : undefined,
        };
      },
    );
  },
});

/** Shared read-only snapshot; background exports pass the enrolled user explicitly. */
export async function readPortfolioSnapshot(
  ctx: ActionCtx,
  userId: string,
  _includePriceStatus: boolean | "recent" = false,
  selectedPortfolio?: PortfolioConfiguration | PortfolioConfiguration[] | null,
  options: { readPositions?: PositionsReader; stats?: LoadStats } = {},
) {
  const [apiKey, baseId, portfolioSelection, timezone] = await Promise.all([
    getCredential(ctx, userId, portfolioCredentialTypes.airtableApiKey),
    getCredential(ctx, userId, portfolioCredentialTypes.airtableBaseId),
    selectedPortfolio === undefined
      ? resolvePortfolioConfiguration(ctx, userId)
      : selectedPortfolio,
    ctx.runQuery(getTimezoneInternal, { userId }),
  ]);
  const portfolios = Array.isArray(portfolioSelection)
    ? portfolioSelection
    : portfolioSelection
      ? [portfolioSelection]
      : [];

  if (!apiKey || !baseId || portfolios.length === 0) {
    return {
      status: "no_credentials" as const,
      message:
        "Add the Portfolio Airtable API Key and Base ID, then configure a portfolio in Tasky settings.",
      holdings: [],
      summary: {
        totalCost: 0,
        totalCurrentValue: 0,
        gainLoss: 0,
        gainLossPercent: 0,
        holdingsCount: 0,
        snapshotCapturedAt: null,
        latestPriceDate: null,
        dayReturnDate: null,
        dayReturn: null,
        dayReturnPercent: null,
      },
    };
  }

  try {
    const records = await (
      options.readPositions ?? fetchPortfolioPositionRecords
    )({ apiKey, baseId }, portfolios);

    const accountRecordIds = new Set(
      records.flatMap((record) => linkedRecordIds(record.fields.Account)),
    );
    let latestSnapshotDate: string | null = null;
    let latestSnapshotCapturedAt: number | null = null;
    let previousSnapshotDate: string | null = null;
    let hasPrevious = false;
    const previousByTicker = new Map<
      string,
      { quantity: number; value: number }
    >();
    const addPrevious = (rawTicker: string, quantity: number, value: number) => {
      const ticker = rawTicker.trim().toUpperCase();
      const existing = previousByTicker.get(ticker);
      previousByTicker.set(ticker, {
        quantity: (existing?.quantity ?? 0) + quantity,
        value: (existing?.value ?? 0) + value,
      });
    };
    if (_includePriceStatus && accountRecordIds.size > 0) {
      try {
        const snapshots = await readCachedAccountSnapshots(
          ctx,
          userId,
          { apiKey, baseId },
          accountRecordIds,
          subtractDays(getTodayDate(timezone), 14),
          options.stats,
        );
        const completeDays = buildCompleteAccountSnapshotDays(
          snapshots,
          accountRecordIds,
        );
        const latestDay = completeDays[completeDays.length - 1];
        const previousDay = completeDays[completeDays.length - 2];
        latestSnapshotDate = latestDay?.date ?? null;
        latestSnapshotCapturedAt = latestDay
          ? Math.max(
              ...latestDay.snapshots.map((snapshot) => snapshot.capturedAt),
            )
          : null;
        previousSnapshotDate = previousDay?.date ?? null;
        const latestPositions =
          latestDay?.snapshots.flatMap((snapshot) => snapshot.positions) ?? [];
        const hasStoredMarketBaseline =
          latestPositions.length > 0 &&
          latestPositions.every(
            (position) => position.previousValue !== undefined,
          );
        if (hasStoredMarketBaseline) {
          const marketDates = latestPositions.flatMap((position) =>
            position.marketDate ? [position.marketDate] : [],
          );
          const previousMarketDates = latestPositions.flatMap((position) =>
            position.previousMarketDate ? [position.previousMarketDate] : [],
          );
          latestSnapshotDate = marketDates.sort().at(-1) ?? latestSnapshotDate;
          previousSnapshotDate =
            previousMarketDates.sort().at(-1) ?? previousSnapshotDate;
          hasPrevious = true;
          for (const position of latestPositions) {
            addPrevious(
              position.ticker,
              position.quantity,
              position.previousValue!,
            );
          }
        } else if (previousDay) {
          hasPrevious = true;
          for (const snapshot of previousDay.snapshots) {
            for (const position of snapshot.positions) {
              addPrevious(position.ticker, position.quantity, position.value);
            }
          }
        }
      } catch (error) {
        console.warn("Unable to load recent account snapshots:", error);
      }
    }

    const holdings = aggregateHoldingsByTicker(
      records.map((record) => foldCashEquivalent(calculateHolding(record))),
    );
    const holdingsWithPriceStatus = holdings.map((holding) => {
      const day = hasPrevious
        ? dayGain(holding, previousByTicker.get(holding.ticker))
        : null;
      return {
        ...holding,
        latestPriceDate: latestSnapshotDate,
        previousPriceDate: previousSnapshotDate,
        dayReturn: day?.amount ?? null,
        dayReturnPercent: day?.percent ?? null,
      };
    });
    const totalCost = holdingsWithPriceStatus.reduce(
      (sum, holding) => sum + holding.costBasis,
      0,
    );
    const totalCurrentValue = holdingsWithPriceStatus.reduce(
      (sum, holding) => sum + holding.currentValue,
      0,
    );
    const gainLoss = holdingsWithPriceStatus.reduce(
      (sum, holding) => sum + holding.gainLoss,
      0,
    );
    // The sum of the holdings' own gains, so the two never disagree.
    const measured = holdingsWithPriceStatus.filter(
      (holding) => holding.dayReturn !== null,
    );
    const dayReturn =
      measured.length > 0
        ? measured.reduce((sum, holding) => sum + holding.dayReturn!, 0)
        : null;
    const dayBasis =
      measured.reduce((sum, holding) => sum + holding.currentValue, 0) -
      (dayReturn ?? 0);
    const visibleHoldings = holdingsWithPriceStatus.filter(
      (holding) => holding.currentValue !== 0,
    );

    return {
      status: "ok" as const,
      holdings: visibleHoldings,
      summary: {
        totalCost,
        totalCurrentValue,
        gainLoss,
        gainLossPercent: totalCost > 0 ? (gainLoss / totalCost) * 100 : 0,
        holdingsCount: visibleHoldings.length,
        snapshotCapturedAt: latestSnapshotCapturedAt,
        latestPriceDate: latestSnapshotDate,
        dayReturnDate: latestSnapshotDate,
        dayReturn,
        dayReturnPercent:
          dayReturn !== null && dayBasis > 0
            ? (dayReturn / dayBasis) * 100
            : null,
      },
    };
  } catch (error) {
    return {
      status: "airtable_error" as const,
      message:
        error instanceof Error
          ? error.message
          : "Failed to fetch portfolio data.",
      holdings: [],
      summary: {
        totalCost: 0,
        totalCurrentValue: 0,
        gainLoss: 0,
        gainLossPercent: 0,
        holdingsCount: 0,
        snapshotCapturedAt: null,
        latestPriceDate: null,
        dayReturnDate: null,
        dayReturn: null,
        dayReturnPercent: null,
      },
    };
  }
}

const snapshotHistoryPointValidator = v.object({
  date: v.string(),
  totalValue: v.number(),
  totalCostBasis: v.number(),
  accounts: v.array(
    v.object({
      accountRecordId: v.string(),
      accountName: v.string(),
      value: v.number(),
      costBasis: v.number(),
    }),
  ),
  holdings: v.array(
    v.object({
      ticker: v.string(),
      name: v.string(),
      quantity: v.number(),
      value: v.number(),
      costBasis: v.number(),
    }),
  ),
  untracked: v.optional(
    v.array(
      v.object({
        ticker: v.string(),
        quantity: v.number(),
        value: v.optional(v.number()),
      }),
    ),
  ),
});

const emptySnapshotHistory = (
  status: "no_credentials" | "airtable_error",
  message: string,
  startDate: string | null = null,
) => ({
  status,
  message,
  startDate,
  points: [],
});

const snapshotHistoryResult = v.object({
  status: v.union(
    v.literal("ok"),
    v.literal("no_credentials"),
    v.literal("airtable_error"),
  ),
  message: v.optional(v.string()),
  startDate: v.union(v.string(), v.null()),
  points: v.array(snapshotHistoryPointValidator),
});

/**
 * How much further back to read than asked for, so that an account recorded
 * monthly is known to exist on the first day returned instead of seeming to
 * appear at its next snapshot.
 */
const HISTORY_LOOKBACK_DAYS = 31;
// A ticker nobody had prices for is tried again after a day.
const MISSING_CLOSES_RETRY_MS = 24 * 60 * 60_000;
/** Enough before a range's first day to find the market day before it. */
const RANGE_MARGIN_DAYS = 14;

/** The earliest day any of the page's ranges can start from today. */
function earliestRangeStart(): string {
  const today = new Date().toISOString().slice(0, 10);
  const starts = [shiftDate(today, "3m"), shiftDate(today, "ytd")];
  return subtractDays(starts.sort()[0]!, RANGE_MARGIN_DAYS);
}

/**
 * Closes for days before an account was recorded. They are over, so each
 * ticker is fetched once and then served from Convex.
 */
async function loadDailyCloses(
  ctx: ActionCtx,
  tickers: string[],
  startDate: string,
  through: string,
  stats?: LoadStats,
): Promise<Map<string, DailyCloses>> {
  const supported = tickers.filter(supportsMarketPriceLookup);
  const now = Date.now();
  const stored = await ctx.runQuery(internal.dailyCloses.read, {
    tickers: supported,
  });
  if (stats) stats.convexBytes += JSON.stringify(stored).length;
  const closes = new Map<string, DailyCloses>();
  for (const row of stored) {
    const covers = row.from <= startDate && row.through >= through;
    const missing = row.closes.every((close) => close === 0);
    if (!covers || (missing && now - row.fetchedAt > MISSING_CLOSES_RETRY_MS)) {
      continue;
    }
    closes.set(row.ticker, row);
  }
  const wanted = supported.filter((ticker) => !closes.has(ticker));
  const credentials = getAlpacaCredentials();
  if (wanted.length === 0 || !credentials) return closes;

  // Far enough back for every range, so that the next one needs no fetch.
  const ranges = earliestRangeStart();
  const earliest = startDate < ranges ? startDate : ranges;
  const from = weekdays(subtractDays(earliest, 3), earliest).at(-1)!;
  const barsFrom = subtractDays(from, 7);
  const bars = await fetchBarsFromAlpaca(wanted, barsFrom, through, credentials);
  await Promise.all(
    wanted
      .filter((ticker) => (bars[ticker] ?? []).length === 0)
      .map(async (ticker) => {
        bars[ticker] = await fetchBarsFromYahoo(ticker, barsFrom, through);
      }),
  );
  const rows = wanted.map((ticker) => ({
    ticker,
    fetchedAt: now,
    ...toDailyCloses(
      (bars[ticker] ?? []).map((bar) => ({
        date: datePart(bar.t),
        close: bar.c,
      })),
      from,
      through,
    ),
  }));
  await ctx.runMutation(internal.dailyCloses.write, { rows });
  for (const row of rows) closes.set(row.ticker, row);
  return closes;
}

async function loadSnapshotHistory(
  ctx: ActionCtx,
  userId: string,
  portfolios: PortfolioConfiguration[],
  requestedStartDate?: string,
  stats?: LoadStats,
  assumeEarlier = false,
) {
  const [apiKey, baseId] = await Promise.all([
    getCredential(ctx, userId, portfolioCredentialTypes.airtableApiKey),
    getCredential(ctx, userId, portfolioCredentialTypes.airtableBaseId),
  ]);

  if (!apiKey || !baseId || portfolios.length === 0) {
    return emptySnapshotHistory(
      "no_credentials",
      "Add the Portfolio Airtable API Key and Base ID, then configure a portfolio in Tasky settings.",
    );
  }

  const configuredStartDate = portfolios.reduce(
    (earliest, portfolio) =>
      portfolio.startDate < earliest ? portfolio.startDate : earliest,
    portfolios[0]!.startDate,
  );
  const requestedStart =
    requestedStartDate && isValidIsoDate(requestedStartDate)
      ? requestedStartDate
      : configuredStartDate;
  const startDate =
    requestedStart < configuredStartDate ? configuredStartDate : requestedStart;
  // A range starts on its own date, whatever the portfolio's start date.
  const ranges = earliestRangeStart();
  const readFrom = !assumeEarlier
    ? startDate
    : requestedStartDate
      ? requestedStart
      : startDate < ranges
        ? startDate
        : ranges;

  try {
    const accountRecordIds = await readPortfolioAccountIds(
      ctx,
      userId,
      { apiKey, baseId },
      portfolios,
      stats,
    );
    if (accountRecordIds.size === 0) {
      return {
        status: "ok" as const,
        startDate,
        points: [],
      };
    }
    const snapshots = await readCachedAccountSnapshots(
      ctx,
      userId,
      { apiKey, baseId },
      accountRecordIds,
      subtractDays(readFrom, HISTORY_LOOKBACK_DAYS),
      stats,
    );
    // Assumptions go back no further than the ranges need.
    const assumeFrom = readFrom > ranges ? readFrom : ranges;
    const late = assumeEarlier
      ? findLateAccounts(snapshots, accountRecordIds, assumeFrom)
      : null;
    let earlier: Parameters<typeof buildPortfolioSnapshotHistory>[2];
    if (late) {
      try {
        earlier = {
          from: assumeFrom,
          through: late.through,
          closes: await loadDailyCloses(
            ctx,
            late.tickers,
            assumeFrom,
            late.through,
            stats,
          ),
        };
      } catch (error) {
        // Without prices, those accounts count from their first snapshot.
        console.warn("Unable to load earlier prices:", error);
      }
    }
    const points = buildPortfolioSnapshotHistory(
      snapshots,
      accountRecordIds,
      earlier,
    ).filter((point) => point.date >= readFrom);

    return {
      status: "ok" as const,
      startDate,
      points,
    };
  } catch (error) {
    return emptySnapshotHistory(
      "airtable_error",
      error instanceof Error
        ? error.message
        : "Failed to fetch account snapshot history.",
      startDate,
    );
  }
}

export const getSnapshotHistory = action({
  args: {
    startDate: v.optional(v.string()),
    portfolioId: v.optional(v.id("portfolios")),
    portfolioIds: v.optional(v.array(v.id("portfolios"))),
    allPortfolios: v.optional(v.boolean()),
  },
  returns: snapshotHistoryResult,
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }
    return await recordingLoad(
      ctx,
      userId,
      "history",
      args,
      (portfolios, stats) =>
        loadSnapshotHistory(ctx, userId, portfolios, args.startDate, stats),
    );
  },
});

/**
 * The same history as getSnapshotHistory in a form several times smaller,
 * read with decodeHistory. getSnapshotHistory stays for phone builds that
 * predate this.
 */
export const getCompactHistory = action({
  args: {
    startDate: v.optional(v.string()),
    portfolioId: v.optional(v.id("portfolios")),
    portfolioIds: v.optional(v.array(v.id("portfolios"))),
    allPortfolios: v.optional(v.boolean()),
    client: loadClient,
    /**
     * Also price what accounts first recorded later evidently held already,
     * and reach back far enough for every range. Read the result with
     * withAssumedHoldings or recordedPoints.
     */
    assumeEarlier: v.optional(v.boolean()),
  },
  returns: v.object({
    status: v.union(
      v.literal("ok"),
      v.literal("no_credentials"),
      v.literal("airtable_error"),
    ),
    message: v.optional(v.string()),
    startDate: v.union(v.string(), v.null()),
    data: v.string(),
  }),
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }
    return await recordingLoad(
      ctx,
      userId,
      "history",
      args,
      async (portfolios, stats) => {
        const { points, ...history } = await loadSnapshotHistory(
          ctx,
          userId,
          portfolios,
          args.startDate,
          stats,
          args.assumeEarlier,
        );
        return { ...history, data: encodeHistory(points) };
      },
    );
  },
});

/**
 * Snapshot history for the MCP server. Portfolios are chosen by name because
 * MCP clients never see Convex document IDs; omitting the name reads them all.
 */
export const getSnapshotHistoryForMcp = internalAction({
  args: {
    userId: v.string(),
    startDate: v.optional(v.string()),
    portfolioName: v.optional(v.string()),
  },
  returns: v.object({
    portfolios: v.array(v.string()),
    availablePortfolios: v.array(v.string()),
    history: snapshotHistoryResult,
  }),
  handler: async (ctx, args) => {
    const configured = await getPortfolioConfigurations(ctx, args.userId);
    const availablePortfolios = configured.map((portfolio) => portfolio.name);
    const wanted = args.portfolioName?.trim().toLowerCase();
    const selected = wanted
      ? configured.filter(
          (portfolio) => portfolio.name.trim().toLowerCase() === wanted,
        )
      : configured;
    if (wanted && selected.length === 0) {
      return {
        portfolios: [],
        availablePortfolios,
        history: { status: "ok" as const, startDate: null, points: [] },
      };
    }
    return {
      portfolios: selected.map((portfolio) => portfolio.name),
      availablePortfolios,
      history: await loadSnapshotHistory(
        ctx,
        args.userId,
        selected,
        args.startDate,
      ),
    };
  },
});

const portfolioSyncResult = v.object({
  success: v.boolean(),
  message: v.string(),
  synced: v.number(),
  details: v.object({
    tickersProcessed: v.number(),
    accountsProcessed: v.number(),
    snapshotsCreated: v.number(),
    snapshotsUpdated: v.number(),
    positionsUpdated: v.number(),
    unassignedPositions: v.number(),
    yahooTickers: v.array(v.string()),
  }),
});

function emptySyncDetails() {
  return {
    tickersProcessed: 0,
    accountsProcessed: 0,
    snapshotsCreated: 0,
    snapshotsUpdated: 0,
    positionsUpdated: 0,
    unassignedPositions: 0,
    yahooTickers: [] as string[],
  };
}

async function runPortfolioSyncStage<T>(
  stage: string,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "portfolio_sync_stage_failed",
        stage,
        error:
          error instanceof Error
            ? error.message.slice(0, 500)
            : "Unknown error",
      }),
    );
    throw error;
  }
}

async function performPortfolioSnapshotSync(
  ctx: ActionCtx,
  userId: string,
  snapshotDate?: string,
) {
  const [apiKey, baseId, portfolios, timezone] = await runPortfolioSyncStage(
    "load_configuration",
    async () =>
      await Promise.all([
        getCredential(ctx, userId, portfolioCredentialTypes.airtableApiKey),
        getCredential(ctx, userId, portfolioCredentialTypes.airtableBaseId),
        getPortfolioConfigurations(ctx, userId),
        ctx.runQuery(getTimezoneInternal, { userId }),
      ]),
  );
  if (!apiKey || !baseId || portfolios.length === 0) {
    return {
      success: false,
      message:
        "Add the Portfolio Airtable API Key and Base ID, then configure at least one portfolio in Tasky settings.",
      synced: 0,
      details: emptySyncDetails(),
    };
  }

  const alpacaCredentials = getAlpacaCredentials();
  if (!alpacaCredentials) {
    return {
      success: false,
      message:
        "Set ALPACA_API_KEY and ALPACA_SECRET_KEY in the Tasky Convex environment.",
      synced: 0,
      details: emptySyncDetails(),
    };
  }

  const credentials = { apiKey, baseId };
  const records = await runPortfolioSyncStage(
    "read_positions",
    async () => await fetchPortfolioPositionRecords(credentials, portfolios),
  );
  if (records.length === 0) {
    return {
      success: true,
      message: `No positions found across ${portfolios.length} portfolios.`,
      synced: 0,
      details: emptySyncDetails(),
    };
  }

  const recordsWithAccounts = records.map((record) => ({
    accountRecordIds: linkedRecordIds(record.fields.Account),
    holding: calculateHolding(record),
  }));
  const invalidAccounts = recordsWithAccounts.filter(
    ({ accountRecordIds }) => accountRecordIds.length !== 1,
  );
  if (invalidAccounts.length > 0) {
    const details = emptySyncDetails();
    details.unassignedPositions = invalidAccounts.length;
    return {
      success: false,
      message: `${invalidAccounts.length} Position record${invalidAccounts.length === 1 ? "" : "s"} must link to exactly one Account before snapshots can be stored.`,
      synced: 0,
      details,
    };
  }

  const tickers = [
    ...new Set(
      recordsWithAccounts.map(({ holding }) => holding.ticker).filter(Boolean),
    ),
  ];
  const endDate = snapshotDate ?? getTodayDate(timezone);
  const { prices, yahooTickers } = await runPortfolioSyncStage(
    "fetch_prices",
    async () =>
      await fetchLatestPrices(tickers, endDate, alpacaCredentials),
  );
  const positionsUpdated = await runPortfolioSyncStage(
    "update_positions",
    async () =>
      await updatePositionValues(
        credentials,
        recordsWithAccounts.flatMap(({ holding }) => {
          const latest = prices.get(holding.ticker);
          return latest
            ? [
                {
                  positionRecordId: holding.id,
                  shares: holding.shares,
                  closePrice: latest.close,
                },
              ]
            : [];
        }),
      ),
  );

  const positionsByAccount = new Map<string, AccountSnapshotPosition[]>();
  for (const { accountRecordIds, holding } of recordsWithAccounts) {
    const accountRecordId = accountRecordIds[0]!;
    const latest = prices.get(holding.ticker);
    const value = latest ? latest.close * holding.shares : holding.currentValue;
    const positions = positionsByAccount.get(accountRecordId) ?? [];
    positions.push({
      positionRecordId: holding.id,
      ticker: holding.ticker,
      name: holding.companyName,
      quantity: holding.shares,
      costBasis: holding.costBasis,
      value,
      previousValue:
        latest?.previousClose == null
          ? value
          : latest.previousClose * holding.shares,
      ...(latest ? { marketDate: latest.date } : {}),
      ...(latest?.previousDate
        ? { previousMarketDate: latest.previousDate }
        : {}),
    });
    positionsByAccount.set(accountRecordId, positions);
  }
  const accountRecordIds = new Set(positionsByAccount.keys());
  const accountNames = await runPortfolioSyncStage(
    "read_account_names",
    async () =>
      await getInvestmentAccountNames(credentials, accountRecordIds),
  );
  const capturedAt = Date.now();
  const payloads = [...positionsByAccount].map(([accountRecordId, positions]) =>
    createAccountSnapshotPayload({
      accountRecordId,
      accountName: accountNames.get(accountRecordId) ?? accountRecordId,
      date: endDate,
      capturedAt,
      positions,
    }),
  );
  const snapshots = await runPortfolioSyncStage(
    "write_snapshots",
    async () => await upsertAccountSnapshots(credentials, payloads),
  );
  await cacheSyncedSnapshots(ctx, userId, baseId, endDate, payloads);
  const synced = snapshots.created + snapshots.updated;
  return {
    success: true,
    message: `Stored ${synced} account snapshot${synced === 1 ? "" : "s"} for ${endDate} and refreshed ${positionsUpdated} Position values.`,
    synced,
    details: {
      tickersProcessed: tickers.length,
      accountsProcessed: payloads.length,
      snapshotsCreated: snapshots.created,
      snapshotsUpdated: snapshots.updated,
      positionsUpdated,
      unassignedPositions: 0,
      yahooTickers,
    },
  };
}

/** Same Airtable/Alpaca sync the app runs. Caller supplies an already-authorized user id. */
export async function syncPortfolioForUser(
  ctx: ActionCtx,
  userId: string,
  snapshotDate?: string,
) {
  const leaseId = crypto.randomUUID();
  const startedAt = Date.now();
  const acquired = await ctx.runMutation(
    internal.portfolio.acquireSyncLeaseInternal,
    { userId, leaseId, startedAt },
  );
  if (!acquired) {
    return {
      success: false,
      message: "A portfolio sync is already running.",
      synced: 0,
      details: emptySyncDetails(),
    };
  }
  try {
    const result = await performPortfolioSnapshotSync(
      ctx,
      userId,
      snapshotDate,
    );
    if (result.success) {
      await ctx.runMutation(internal.portfolio.recordSyncInternal, {
        userId,
        lastSyncedAt: Date.now(),
      });
      // The sync just repriced every Position; the next read should see that.
      await ctx.runMutation(internal.portfolioPositionCache.expire, {
        userId,
        fetchedAt: Date.now() - POSITIONS_FRESH_MS - 1,
      });
    }
    return result;
  } finally {
    await ctx.runMutation(internal.portfolio.releaseSyncLeaseInternal, {
      userId,
      leaseId,
    });
  }
}

export const syncPortfolio = action({
  args: {},
  returns: portfolioSyncResult,
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }
    return await syncPortfolioForUser(ctx, userId);
  },
});

export const backfillSnapshot = internalAction({
  args: {
    userId: v.string(),
    date: v.string(),
  },
  returns: portfolioSyncResult,
  handler: async (ctx, { userId, date }) => {
    if (!isValidIsoDate(date)) {
      throw new Error("Backfill date must use YYYY-MM-DD");
    }
    return await syncPortfolioForUser(ctx, userId, date);
  },
});

const snapshotBackfillResult = v.object({
  written: v.boolean(),
  priceHistory: v.object({
    snapshots: v.number(),
    accounts: v.number(),
    firstDate: v.union(v.string(), v.null()),
    lastDate: v.union(v.string(), v.null()),
    rowsWithoutPosition: v.number(),
  }),
  gaps: v.object({
    snapshots: v.number(),
    dates: v.array(v.string()),
  }),
  created: v.number(),
  updated: v.number(),
});

/**
 * Reconstructs snapshots for days the daily sync never captured: days before
 * an account's first snapshot that the Price History table covers, and short
 * holes between captured days. Existing snapshots are never changed.
 *
 * Reports what it would store unless `write` is true. Narrow a long run with
 * `startDate` and `endDate`.
 */
export const backfillSnapshots = internalAction({
  args: {
    userId: v.string(),
    write: v.optional(v.boolean()),
    startDate: v.optional(v.string()),
    endDate: v.optional(v.string()),
    maxGapDays: v.optional(v.number()),
  },
  returns: snapshotBackfillResult,
  handler: async (ctx, args) => {
    for (const date of [args.startDate, args.endDate]) {
      if (date !== undefined && !isValidIsoDate(date)) {
        throw new Error("Backfill dates must use YYYY-MM-DD");
      }
    }
    const [apiKey, baseId] = await Promise.all([
      getCredential(ctx, args.userId, portfolioCredentialTypes.airtableApiKey),
      getCredential(ctx, args.userId, portfolioCredentialTypes.airtableBaseId),
    ]);
    if (!apiKey || !baseId) {
      throw new Error("Portfolio credentials are unavailable");
    }
    const alpacaCredentials = getAlpacaCredentials();
    if (!alpacaCredentials) {
      throw new Error("Alpaca credentials are unavailable");
    }
    const credentials = { apiKey, baseId };
    const inRange = (date: string) =>
      (args.startDate === undefined || date >= args.startDate) &&
      (args.endDate === undefined || date <= args.endDate);

    const positionRecords = await fetchAirtableRecords({
      ...credentials,
      table: POSITIONS_TABLE,
      params: new URLSearchParams(),
    });
    const positions: BackfillPosition[] = positionRecords.flatMap((record) => {
      const accountRecordIds = linkedRecordIds(record.fields.Account);
      if (accountRecordIds.length !== 1) return [];
      const holding = calculateHolding(record);
      return [
        {
          positionRecordId: record.id,
          accountRecordId: accountRecordIds[0]!,
          ticker: holding.ticker,
          name: holding.companyName,
          quantity: holding.shares,
          costBasis: holding.costBasis,
        },
      ];
    });
    const positionIds = new Set(
      positions.map((position) => position.positionRecordId),
    );

    const historyRecords = await fetchAirtableRecords({
      ...credentials,
      table: PRICE_HISTORY_TABLE,
      params: new URLSearchParams(),
    });
    let rowsWithoutPosition = 0;
    const rows: PriceHistoryRow[] = historyRecords.flatMap((record) => {
      const linked = linkedRecordIds(record.fields.Position);
      const date = asString(record.fields.Date);
      if (linked.length !== 1 || !positionIds.has(linked[0]!)) {
        rowsWithoutPosition += 1;
        return [];
      }
      if (!isValidIsoDate(date)) return [];
      return [
        {
          positionRecordId: linked[0]!,
          date,
          closePrice: asNumber(record.fields["Close Price"]),
          quantity: asNumber(record.fields.Quantity),
        },
      ];
    });

    const { snapshots: existing } = await fetchAccountSnapshotPayloads(
      credentials,
      "0000-01-01",
    );
    const firstSnapshotDateByAccount = new Map<string, string>();
    for (const snapshot of existing) {
      const first = firstSnapshotDateByAccount.get(snapshot.accountRecordId);
      if (first === undefined || snapshot.date < first) {
        firstSnapshotDateByAccount.set(snapshot.accountRecordId, snapshot.date);
      }
    }

    // A position's cost basis as first captured is a better guide to the past
    // than today's, which is zero for anything sold since.
    const firstCaptured = new Map<
      string,
      { date: string; quantity: number; costBasis: number }
    >();
    for (const snapshot of existing) {
      for (const position of snapshot.positions) {
        const known = firstCaptured.get(position.positionRecordId);
        if (position.quantity > 0 && (!known || snapshot.date < known.date)) {
          firstCaptured.set(position.positionRecordId, {
            date: snapshot.date,
            quantity: position.quantity,
            costBasis: position.costBasis,
          });
        }
      }
    }
    const basisPositions = positions.map((position) => {
      const captured = firstCaptured.get(position.positionRecordId);
      return captured
        ? {
            ...position,
            quantity: captured.quantity,
            costBasis: captured.costBasis,
          }
        : position;
    });

    const capturedAt = Date.now();
    const accountNames = await getInvestmentAccountNames(
      credentials,
      new Set(positions.map((position) => position.accountRecordId)),
    );
    const fromHistory = planPriceHistoryBackfill({
      rows,
      positions: basisPositions,
      accountNames,
      firstSnapshotDateByAccount,
      capturedAt,
      startDate: args.startDate,
      endDate: args.endDate,
    });

    const gaps = findSnapshotGaps(existing, args.maxGapDays ?? 5).filter(
      (gap) => inRange(gap.date),
    );
    const gapDates = [...new Set(gaps.map((gap) => gap.date))];
    const fromGaps: AccountSnapshotPayload[] = [];
    for (const date of gapDates) {
      const dayGaps = gaps.filter((gap) => gap.date === date);
      const tickers = [
        ...new Set(
          dayGaps.flatMap((gap) =>
            gap.previous.positions
              .map((position) => position.ticker.trim().toUpperCase())
              .filter(Boolean),
          ),
        ),
      ];
      const { prices } = await fetchLatestPrices(
        tickers,
        date,
        alpacaCredentials,
      );
      for (const gap of dayGaps) {
        fromGaps.push(fillSnapshotGap(gap, prices, capturedAt));
      }
    }

    let created = 0;
    let updated = 0;
    if (args.write === true) {
      const byDate = new Map<string, AccountSnapshotPayload[]>();
      for (const payload of [...fromHistory, ...fromGaps]) {
        byDate.set(payload.date, [...(byDate.get(payload.date) ?? []), payload]);
      }
      for (const date of [...byDate.keys()].sort()) {
        const result = await upsertAccountSnapshots(
          credentials,
          byDate.get(date)!,
        );
        created += result.created;
        updated += result.updated;
      }
    }

    return {
      written: args.write === true,
      priceHistory: {
        snapshots: fromHistory.length,
        accounts: new Set(fromHistory.map((payload) => payload.accountRecordId))
          .size,
        firstDate: fromHistory[0]?.date ?? null,
        lastDate: fromHistory.at(-1)?.date ?? null,
        rowsWithoutPosition,
      },
      gaps: { snapshots: fromGaps.length, dates: gapDates },
      created,
      updated,
    };
  },
});

async function clearSnapshotCache(ctx: ActionCtx, userId: string) {
  while (
    await ctx.runMutation(internal.portfolioSnapshotCache.clearBatch, {
      userId,
    })
  ) {
    // Keep clearing until nothing is left.
  }
}

/**
 * Copies every account snapshot from Airtable into the cache. Started by the
 * first read that finds no usable cache; reads go to Airtable until it is
 * done. If it fails, a read starts it again once its lease runs out.
 */
export const buildSnapshotCache = internalAction({
  args: { userId: v.string(), baseId: v.string(), startedAt: v.number() },
  returns: v.null(),
  handler: async (ctx, { userId, baseId, startedAt }) => {
    const apiKey = await getCredential(
      ctx,
      userId,
      portfolioCredentialTypes.airtableApiKey,
    );
    if (!apiKey) return null;
    const snapshots = await readSnapshotsFromAirtable(
      { apiKey, baseId },
      "0000-01-01",
    );
    // The build may have been replaced while Airtable was being read.
    const owned = await ctx.runQuery(
      internal.portfolioSnapshotCache.ownsBuild,
      { userId, startedAt },
    );
    if (!owned) return null;
    await clearSnapshotCache(ctx, userId);
    for (const months of batchMonths(groupSnapshotsByMonth(snapshots))) {
      await ctx.runMutation(internal.portfolioSnapshotCache.upsertMonths, {
        userId,
        months,
      });
    }
    await ctx.runMutation(internal.portfolioSnapshotCache.finishBuild, {
      userId,
      startedAt,
      cachedThrough: latestSnapshotDateOf(snapshots),
    });
    return null;
  },
});

/**
 * Empties a user's snapshot history cache so the next read copies everything
 * from Airtable again. Run it after changing snapshots older than a few days
 * in Airtable, for example after loading a backfill.
 */
export const rebuildSnapshotCache = internalAction({
  args: { userId: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId }) => {
    await ctx.runMutation(internal.portfolioSnapshotCache.reset, { userId });
    await clearSnapshotCache(ctx, userId);
    return null;
  },
});
