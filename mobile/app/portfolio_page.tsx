import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { useRouter } from "expo-router";
import {
  taskyApi,
  useTaskyAction,
  useTaskyAuth,
  useTaskyQuery,
} from "@/lib/tasky";
import {
  colors,
  fontSize,
  radius,
  sharedStyles,
  spacing,
  tone,
} from "@/lib/theme";
import { automaticKeyboardInsets } from "@/lib/headerItems";
import {
  decodeHistory,
  type HistoryPoint,
} from "tasky-convex/lib/compactHistory";
import { recordedPoints } from "tasky-convex/lib/assumedHoldings";
import { PortfolioHistoryChart } from "@/components/PortfolioHistoryChart";
import { PortfolioMap } from "@/components/PortfolioMap";

type PortfolioSnapshot = FunctionReturnType<
  typeof taskyApi.portfolio.getSnapshot
>;
type SnapshotHistoryResult = Omit<
  FunctionReturnType<typeof taskyApi.portfolio.getCompactHistory>,
  "data"
> & { points: HistoryPoint[] };
type PortfolioConfig = FunctionReturnType<
  typeof taskyApi.portfolios.list
>[number];
type Holding = PortfolioSnapshot["holdings"][number];
type PortfolioSnapshotArgs = FunctionArgs<
  typeof taskyApi.portfolio.getSnapshot
>;
type SnapshotHistoryArgs = FunctionArgs<
  typeof taskyApi.portfolio.getCompactHistory
>;

type PortfolioSelection = {
  id: string;
  key: string;
  snapshotArgs: PortfolioSnapshotArgs;
  historyArgs: SnapshotHistoryArgs;
};

type SortKey = "ticker" | "value" | "dayDollar" | "dayPercent" | "totalPercent";
type SortDirection = "asc" | "desc";
type PortfolioView = "overview" | "map";
const ALL_PORTFOLIOS_ID = "__all_portfolios__";
const DEFAULT_PORTFOLIO_ID = "__default_portfolio__";

function formatCurrency(value: number, digits = 0): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: digits,
  }).format(value);
}

function formatSignedCurrency(value: number, digits = 0): string {
  const formatted = formatCurrency(Math.abs(value), digits);
  return `${value >= 0 ? "+" : "-"}${formatted}`;
}

function formatPercent(value: number, digits = 2): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

function formatOptionalSignedCurrency(
  value: number | null | undefined,
): string {
  return value === null || value === undefined
    ? "—"
    : formatSignedCurrency(value);
}

function formatOptionalPercent(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : formatPercent(value);
}

function formatMarketDate(value: string | null | undefined): string {
  if (!value) return "—";
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function getSortValue(holding: Holding, key: SortKey): number | string {
  switch (key) {
    case "ticker":
      return holding.ticker;
    case "value":
      return holding.currentValue;
    case "dayDollar":
      return holding.dayReturn ?? Number.NEGATIVE_INFINITY;
    case "dayPercent":
      return holding.dayReturnPercent ?? Number.NEGATIVE_INFINITY;
    case "totalPercent":
      return holding.gainLossPercent;
  }
}

function sortHoldings(
  holdings: Holding[],
  key: SortKey,
  direction: SortDirection,
): Holding[] {
  const factor = direction === "asc" ? 1 : -1;
  return [...holdings].sort((a, b) => {
    const av = getSortValue(a, key);
    const bv = getSortValue(b, key);
    if (typeof av === "string" || typeof bv === "string") {
      const aStr = String(av);
      const bStr = String(bv);
      return aStr.localeCompare(bStr) * factor;
    }
    return (av - bv) * factor;
  });
}

type SortableColumn = {
  key: SortKey;
  label: string;
  width: number;
  align?: "left" | "right";
};

const COLUMNS: SortableColumn[] = [
  { key: "ticker", label: "Ticker", width: 92, align: "left" },
  { key: "dayDollar", label: "Day $", width: 80, align: "right" },
  { key: "dayPercent", label: "Day %", width: 76, align: "right" },
  { key: "value", label: "Value", width: 88, align: "right" },
  { key: "totalPercent", label: "Total %", width: 80, align: "right" },
];

const COLUMN_WIDTHS = COLUMNS.reduce(
  (acc, column) => {
    acc[column.key] = column.width;
    return acc;
  },
  {} as Record<SortKey, number>,
);

function SummaryStrip({
  summary,
  onRefresh,
  onSync,
  isLoading,
  isSyncing,
  canSync,
}: {
  summary: PortfolioSnapshot["summary"];
  onRefresh: () => void;
  onSync: () => void;
  isLoading: boolean;
  isSyncing: boolean;
  canSync: boolean;
}) {
  const dayHas = summary.dayReturn !== null;
  const syncDisabled = !canSync || isSyncing || isLoading;
  const refreshDisabled = isLoading || isSyncing;
  return (
    <View style={styles.summaryCard}>
      <View style={styles.summaryHeader}>
        <View style={styles.summaryHeaderText}>
          <Text
            style={styles.summaryValue}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.75}
          >
            {formatCurrency(summary.totalCurrentValue)}
          </Text>
          <Text style={sharedStyles.muted}>
            {summary.latestPriceDate
              ? `As of ${formatMarketDate(summary.latestPriceDate)}`
              : "Current Airtable values"}
          </Text>
        </View>
        <View style={styles.summaryActions}>
          <TouchableOpacity
            style={[styles.syncButton, syncDisabled && styles.actionDisabled]}
            onPress={onSync}
            disabled={syncDisabled}
            hitSlop={6}
          >
            {isSyncing ? (
              <ActivityIndicator
                size="small"
                color={colors.systemBlue as unknown as string}
              />
            ) : (
              <Text style={styles.syncButtonText}>Sync</Text>
            )}
          </TouchableOpacity>
          <TouchableOpacity
            style={[
              styles.refreshButton,
              refreshDisabled && styles.actionDisabled,
            ]}
            onPress={onRefresh}
            disabled={refreshDisabled}
            hitSlop={6}
          >
            {isLoading ? (
              <ActivityIndicator
                size="small"
                color={colors.systemBlue as unknown as string}
              />
            ) : (
              <Text style={styles.refreshIcon}>{"\u21BB"}</Text>
            )}
          </TouchableOpacity>
        </View>
      </View>
      <View style={styles.summaryStats}>
        <SummaryStat
          label="Today"
          primary={dayHas ? formatSignedCurrency(summary.dayReturn!) : "—"}
          secondary={
            summary.dayReturnPercent !== null
              ? formatPercent(summary.dayReturnPercent)
              : null
          }
          tone={tone(summary.dayReturn ?? 0)}
        />
        <View style={styles.summaryDivider} />
        <SummaryStat
          label="Total return"
          primary={formatPercent(summary.gainLossPercent)}
          secondary={formatSignedCurrency(summary.gainLoss)}
          tone={tone(summary.gainLoss)}
        />
        <View style={styles.summaryDivider} />
        <SummaryStat
          label="Cost basis"
          primary={formatCurrency(summary.totalCost)}
          secondary={null}
          tone={colors.label}
        />
      </View>
    </View>
  );
}

function SummaryStat({
  label,
  primary,
  secondary,
  tone: valueTone,
}: {
  label: string;
  primary: string;
  secondary: string | null;
  tone: unknown;
}) {
  return (
    <View style={styles.summaryStat}>
      <Text style={styles.summaryStatLabel}>{label}</Text>
      <Text
        style={[
          styles.summaryStatPrimary,
          { color: valueTone as unknown as string },
        ]}
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.75}
      >
        {primary}
      </Text>
      {secondary ? (
        <Text
          style={[
            styles.summaryStatSecondary,
            { color: valueTone as unknown as string },
          ]}
        >
          {secondary}
        </Text>
      ) : null}
    </View>
  );
}

function HoldingsTable({
  holdings,
  sortKey,
  sortDirection,
  onSort,
}: {
  holdings: Holding[];
  sortKey: SortKey;
  sortDirection: SortDirection;
  onSort: (key: SortKey) => void;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.tableScrollContent}
    >
      <View style={styles.tableCard}>
        <View style={[styles.tableRow, styles.tableHeader]}>
          {COLUMNS.map((column) => {
            const active = column.key === sortKey;
            return (
              <TouchableOpacity
                key={column.key}
                style={[styles.cell, { width: column.width }]}
                onPress={() => onSort(column.key)}
                hitSlop={4}
              >
                <Text
                  style={[
                    styles.headerCellText,
                    column.align === "right" && styles.cellRight,
                    active && styles.headerCellActive,
                  ]}
                  numberOfLines={1}
                >
                  {column.label}
                  {active
                    ? sortDirection === "asc"
                      ? " \u25B2"
                      : " \u25BC"
                    : ""}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
        {holdings.map((holding, index) => (
          <View key={holding.id}>
            {index > 0 ? <View style={styles.tableDivider} /> : null}
            <HoldingRow holding={holding} />
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

function HoldingRow({ holding }: { holding: Holding }) {
  return (
    <View style={styles.tableRow}>
      <View style={[styles.cell, { width: COLUMN_WIDTHS.ticker }]}>
        <Text style={styles.tickerText} numberOfLines={1}>
          {holding.ticker || "Cash"}
        </Text>
        {holding.companyName ? (
          <Text style={styles.companyText} numberOfLines={1}>
            {holding.companyName}
          </Text>
        ) : null}
      </View>
      <View style={[styles.cell, { width: COLUMN_WIDTHS.dayDollar }]}>
        <Text
          style={[
            styles.cellPrimary,
            styles.cellRight,
            { color: tone(holding.dayReturn ?? 0) as unknown as string },
          ]}
          numberOfLines={1}
        >
          {formatOptionalSignedCurrency(holding.dayReturn)}
        </Text>
      </View>
      <View style={[styles.cell, { width: COLUMN_WIDTHS.dayPercent }]}>
        <Text
          style={[
            styles.cellPrimary,
            styles.cellRight,
            { color: tone(holding.dayReturnPercent ?? 0) as unknown as string },
          ]}
          numberOfLines={1}
        >
          {formatOptionalPercent(holding.dayReturnPercent)}
        </Text>
      </View>
      <View style={[styles.cell, { width: COLUMN_WIDTHS.value }]}>
        <Text style={[styles.cellPrimary, styles.cellRight]} numberOfLines={1}>
          {formatCurrency(holding.currentValue)}
        </Text>
        <Text style={[styles.cellMeta, styles.cellRight]} numberOfLines={1}>
          {holding.shares.toLocaleString()} sh
        </Text>
      </View>
      <View style={[styles.cell, { width: COLUMN_WIDTHS.totalPercent }]}>
        <Text
          style={[
            styles.cellPrimary,
            styles.cellRight,
            { color: tone(holding.gainLossPercent) as unknown as string },
          ]}
          numberOfLines={1}
        >
          {holding.costedFraction === 0
            ? "—"
            : formatPercent(holding.gainLossPercent)}
        </Text>
      </View>
    </View>
  );
}

function MoversCard({ holdings }: { holdings: Holding[] }) {
  const movers = useMemo(() => {
    const withDay = holdings.filter(
      (h): h is Holding & { dayReturn: number; dayReturnPercent: number } =>
        h.dayReturn !== null &&
        h.dayReturn !== undefined &&
        h.dayReturnPercent !== null &&
        h.dayReturnPercent !== undefined,
    );
    const sorted = [...withDay].sort(
      (a, b) => b.dayReturnPercent - a.dayReturnPercent,
    );
    const best = sorted[0] ?? null;
    const worst = sorted[sorted.length - 1] ?? null;
    return { best, worst };
  }, [holdings]);

  if (!movers.best && !movers.worst) return null;

  return (
    <View style={styles.moversCard}>
      <Text style={sharedStyles.sectionTitle}>Today&rsquo;s movers</Text>
      <View style={styles.moversRow}>
        {movers.best ? (
          <MoverPanel label="Top gainer" holding={movers.best} />
        ) : null}
        {movers.worst && movers.worst !== movers.best ? (
          <MoverPanel label="Top loser" holding={movers.worst} />
        ) : null}
      </View>
    </View>
  );
}

function SyncFeedbackBanner({
  feedback,
  onDismiss,
}: {
  feedback: SyncFeedback;
  onDismiss: () => void;
}) {
  const isSuccess = feedback.kind === "success";
  const accent = isSuccess ? colors.systemGreen : colors.systemRed;
  const details = feedback.details;
  return (
    <View
      style={[
        styles.feedbackBanner,
        { borderLeftColor: accent as unknown as string },
      ]}
    >
      <View style={styles.feedbackHeader}>
        <Text
          style={[styles.feedbackTitle, { color: accent as unknown as string }]}
        >
          {isSuccess ? "Portfolio synced" : "Sync failed"}
        </Text>
        <TouchableOpacity onPress={onDismiss} hitSlop={8}>
          <Text style={styles.feedbackDismiss}>Dismiss</Text>
        </TouchableOpacity>
      </View>
      <Text style={styles.feedbackMessage}>{feedback.message}</Text>
      {isSuccess && details ? (
        <Text style={sharedStyles.muted}>
          {details.snapshotsCreated} created · {details.snapshotsUpdated}{" "}
          updated · {details.accountsProcessed} account
          {details.accountsProcessed === 1 ? "" : "s"}
        </Text>
      ) : null}
    </View>
  );
}

function MoverPanel({
  label,
  holding,
}: {
  label: string;
  holding: Holding & { dayReturn: number; dayReturnPercent: number };
}) {
  return (
    <View style={styles.moverPanel}>
      <Text style={styles.moverLabel}>{label}</Text>
      <Text style={styles.moverTicker}>{holding.ticker}</Text>
      <Text
        style={[
          styles.moverDelta,
          { color: tone(holding.dayReturn) as unknown as string },
        ]}
      >
        {formatPercent(holding.dayReturnPercent)}
      </Text>
      <Text style={sharedStyles.muted}>
        {formatSignedCurrency(holding.dayReturn)}
      </Text>
    </View>
  );
}

type SyncFeedback = {
  kind: "success" | "error";
  message: string;
  details?: SyncResult["details"];
};

type SyncResult = NonNullable<
  Awaited<
    ReturnType<
      ReturnType<typeof useTaskyAction<typeof taskyApi.portfolio.syncPortfolio>>
    >
  >
>;

function PortfolioViewToggle({
  view,
  onChange,
}: {
  view: PortfolioView;
  onChange: (view: PortfolioView) => void;
}) {
  return (
    <View style={styles.viewToggle}>
      {(["overview", "map"] as const).map((option) => {
        const selected = view === option;
        return (
          <TouchableOpacity
            key={option}
            style={[
              styles.viewToggleButton,
              selected && styles.viewToggleButtonSelected,
            ]}
            onPress={() => onChange(option)}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
          >
            <Text
              style={[
                styles.viewToggleText,
                selected && styles.viewToggleTextSelected,
              ]}
            >
              {option === "overview" ? "Overview" : "Map"}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

export default function PortfolioPage() {
  const router = useRouter();
  const taskyAuth = useTaskyAuth();
  const taskyEnabled =
    taskyAuth.isAuthenticated && taskyAuth.convexAuthenticated;
  const getPortfolioSnapshot = useTaskyAction(taskyApi.portfolio.getSnapshot);
  const getSnapshotHistory = useTaskyAction(
    taskyApi.portfolio.getCompactHistory,
  );
  const syncPortfolio = useTaskyAction(taskyApi.portfolio.syncPortfolio);
  const { data: portfolios, isLoading: portfoliosLoading } = useTaskyQuery(
    taskyApi.portfolios.list,
    taskyAuth.isAuthenticated ? {} : "skip",
  );

  const portfolioCacheRef = useRef(
    new Map<string, PortfolioSnapshot>(),
  );
  const historyCacheRef = useRef(
    new Map<string, SnapshotHistoryResult>(),
  );
  const pendingSelectionRef = useRef<string | null>(null);
  const portfolioRequestsRef = useRef(new Map<string, Promise<void>>());
  const historyRequestsRef = useRef(new Map<string, Promise<void>>());
  const [portfolioCache, setPortfolioCache] = useState<
    ReadonlyMap<string, PortfolioSnapshot>
  >(() => new Map());
  const [historyCache, setHistoryCache] = useState<
    ReadonlyMap<string, SnapshotHistoryResult>
  >(() => new Map());
  const [portfolioLoading, setPortfolioLoading] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [historyLoading, setHistoryLoading] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [portfolioErrors, setPortfolioErrors] = useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  const [historyErrors, setHistoryErrors] = useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<SyncFeedback | null>(null);
  const [sortKey, setSortKey] = useState<SortKey>("value");
  const [sortDirection, setSortDirection] = useState<SortDirection>("desc");
  const [portfolioView, setPortfolioView] =
    useState<PortfolioView>("overview");
  const [selectedPortfolioId, setSelectedPortfolioId] = useState<string | null>(
    null,
  );
  const allPortfoliosSelected = selectedPortfolioId === ALL_PORTFOLIOS_ID;
  const selectedPortfolio = useMemo<PortfolioConfig | null>(() => {
    if (allPortfoliosSelected) return null;
    return (
      portfolios?.find(
        (candidate) => String(candidate._id) === selectedPortfolioId,
      ) ??
      portfolios?.find((candidate) => candidate.isDefault) ??
      portfolios?.[0] ??
      null
    );
  }, [allPortfoliosSelected, portfolios, selectedPortfolioId]);
  if (
    !allPortfoliosSelected &&
    selectedPortfolio &&
    selectedPortfolioId !== String(selectedPortfolio._id)
  ) {
    setSelectedPortfolioId(String(selectedPortfolio._id));
  }

  const portfolioSelections = useMemo<PortfolioSelection[]>(() => {
    if (!portfolios) return [];
    if (portfolios.length === 0) {
      return [
        {
          id: DEFAULT_PORTFOLIO_ID,
          key: `${taskyAuth.cacheScope}:${DEFAULT_PORTFOLIO_ID}`,
          snapshotArgs: { includePriceStatus: true },
          historyArgs: {},
        },
      ];
    }
    const individualSelections = portfolios.map((candidate) => ({
      id: String(candidate._id),
      key: `${taskyAuth.cacheScope}:${String(candidate._id)}:${candidate.updatedAt}`,
      snapshotArgs: {
        includePriceStatus: true,
        portfolioId: candidate._id,
      },
      historyArgs: { portfolioId: candidate._id },
    }));
    return portfolios.length > 1
      ? [
          {
            id: ALL_PORTFOLIOS_ID,
            key: `${taskyAuth.cacheScope}:${ALL_PORTFOLIOS_ID}:${portfolios
              .map((candidate) => candidate.updatedAt)
              .join(",")}`,
            snapshotArgs: {
              includePriceStatus: true,
              allPortfolios: true,
            },
            historyArgs: { allPortfolios: true },
          },
          ...individualSelections,
        ]
      : individualSelections;
  }, [portfolios, taskyAuth.cacheScope]);

  const selectedId = allPortfoliosSelected
    ? ALL_PORTFOLIOS_ID
    : selectedPortfolio
      ? String(selectedPortfolio._id)
      : portfolios
        ? DEFAULT_PORTFOLIO_ID
        : null;
  const selectedSelection =
    portfolioSelections.find((selection) => selection.id === selectedId) ??
    null;
  const selectedKey = selectedSelection?.key ?? null;
  const portfolio =
    selectedKey === null ? null : (portfolioCache.get(selectedKey) ?? null);
  const snapshotHistory =
    selectedKey === null ? null : (historyCache.get(selectedKey) ?? null);
  const recordedHistory =
    snapshotHistory?.status === "ok"
      ? recordedPoints(snapshotHistory.points, snapshotHistory.startDate)
      : [];
  const error =
    selectedKey === null ? null : (portfolioErrors.get(selectedKey) ?? null);
  const historyError =
    selectedKey === null ? null : (historyErrors.get(selectedKey) ?? null);
  const isLoading =
    portfoliosLoading ||
    (selectedKey !== null &&
      (portfolioLoading.has(selectedKey) || (!portfolio && !error)));
  const isHistoryLoading =
    selectedKey !== null &&
    (historyLoading.has(selectedKey) ||
      (!snapshotHistory && !historyError));

  const loadPortfolio = useCallback(
    async (selection: PortfolioSelection, force = false): Promise<void> => {
      if (!taskyEnabled) return Promise.resolve();
      if (!force && portfolioCacheRef.current.has(selection.key)) {
        return Promise.resolve();
      }
      while (true) {
        const pending = portfolioRequestsRef.current.get(selection.key);
        if (!pending) break;
        if (!force) return pending;
        await pending;
      }

      setPortfolioLoading((current) => {
        const next = new Set(current);
        next.add(selection.key);
        return next;
      });
      setPortfolioErrors((current) => {
        const next = new Map(current);
        next.delete(selection.key);
        return next;
      });

      const request = (async () => {
        try {
          const snapshot = await getPortfolioSnapshot({
            ...selection.snapshotArgs,
            client: "ios",
          });
          if (!snapshot) {
            throw new Error("Tasky session is unavailable.");
          }
          portfolioCacheRef.current.set(selection.key, snapshot);
          setPortfolioCache(new Map(portfolioCacheRef.current));
        } catch (refreshError) {
          const message =
            refreshError instanceof Error
              ? refreshError.message
              : "Failed to load portfolio";
          setPortfolioErrors((current) => {
            const next = new Map(current);
            next.set(selection.key, message);
            return next;
          });
        } finally {
          portfolioRequestsRef.current.delete(selection.key);
          setPortfolioLoading((current) => {
            const next = new Set(current);
            next.delete(selection.key);
            return next;
          });
        }
      })();
      portfolioRequestsRef.current.set(selection.key, request);
      return request;
    },
    [getPortfolioSnapshot, taskyEnabled],
  );

  const loadHistory = useCallback(
    async (selection: PortfolioSelection, force = false): Promise<void> => {
      if (!taskyEnabled) return Promise.resolve();
      if (!force && historyCacheRef.current.has(selection.key)) {
        return Promise.resolve();
      }
      while (true) {
        const pending = historyRequestsRef.current.get(selection.key);
        if (!pending) break;
        if (!force) return pending;
        await pending;
      }

      setHistoryLoading((current) => {
        const next = new Set(current);
        next.add(selection.key);
        return next;
      });
      setHistoryErrors((current) => {
        const next = new Map(current);
        next.delete(selection.key);
        return next;
      });

      const request = (async () => {
        try {
          const response = await getSnapshotHistory({
            ...selection.historyArgs,
            client: "ios",
            assumeEarlier: true,
          });
          if (!response) {
            throw new Error("Tasky session is unavailable.");
          }
          const { data, ...rest } = response;
          const history = { ...rest, points: decodeHistory(data) };
          historyCacheRef.current.set(selection.key, history);
          setHistoryCache(new Map(historyCacheRef.current));
          if (history.status !== "ok") {
            setHistoryErrors((current) => {
              const next = new Map(current);
              next.set(
                selection.key,
                history.message ?? "Account history unavailable.",
              );
              return next;
            });
          }
        } catch (refreshError) {
          const message =
            refreshError instanceof Error
              ? refreshError.message
              : "Failed to load account history";
          setHistoryErrors((current) => {
            const next = new Map(current);
            next.set(selection.key, message);
            return next;
          });
        } finally {
          historyRequestsRef.current.delete(selection.key);
          setHistoryLoading((current) => {
            const next = new Set(current);
            next.delete(selection.key);
            return next;
          });
        }
      })();
      historyRequestsRef.current.set(selection.key, request);
      return request;
    },
    [getSnapshotHistory, taskyEnabled],
  );

  const loadSelection = useCallback(
    async (selection: PortfolioSelection, force = false): Promise<void> => {
      await Promise.all([
        loadPortfolio(selection, force),
        loadHistory(selection, force),
      ]);
    },
    [loadHistory, loadPortfolio],
  );

  // Every portfolio's full history is by far the largest thing this page can
  // load, so each is only loaded once it is looked at.
  useEffect(() => {
    if (!taskyEnabled || !selectedSelection) return;
    void loadSelection(selectedSelection);
  }, [loadSelection, selectedSelection, taskyEnabled]);

  const refreshPortfolio = useCallback(async () => {
    if (selectedSelection) {
      await loadPortfolio(selectedSelection, true);
    }
  }, [loadPortfolio, selectedSelection]);

  const refreshHistory = useCallback(async () => {
    if (selectedSelection) {
      await loadHistory(selectedSelection, true);
    }
  }, [loadHistory, selectedSelection]);

  const selectPortfolio = useCallback(
    async (portfolioId: string): Promise<void> => {
      const selection = portfolioSelections.find(
        (candidate) => candidate.id === portfolioId,
      );
      if (!selection) return;
      pendingSelectionRef.current = portfolioId;
      // The history chart has its own loading state; only wait for holdings.
      void loadHistory(selection);
      await loadPortfolio(selection);
      if (pendingSelectionRef.current === portfolioId) {
        setSelectedPortfolioId(portfolioId);
      }
    },
    [loadHistory, loadPortfolio, portfolioSelections],
  );

  const handleSyncPortfolio = useCallback(async () => {
    if (!taskyEnabled || isSyncing || isLoading) return;
    setIsSyncing(true);
    setSyncFeedback(null);
    try {
      const result = await syncPortfolio({});
      if (!result) {
        setSyncFeedback({
          kind: "error",
          message:
            "Tasky session is unavailable. Reconnect from Settings and try again.",
        });
        return;
      }
      setSyncFeedback({
        kind: result.success ? "success" : "error",
        message: result.message,
        details: result.details,
      });
      if (result.success) {
        // The others reload when they are next looked at.
        for (const { key } of portfolioSelections) {
          if (key === selectedKey) continue;
          portfolioCacheRef.current.delete(key);
          historyCacheRef.current.delete(key);
        }
        if (selectedSelection) await loadSelection(selectedSelection, true);
      }
    } catch (syncError) {
      setSyncFeedback({
        kind: "error",
        message:
          syncError instanceof Error
            ? syncError.message
            : "Failed to sync portfolio",
      });
    } finally {
      setIsSyncing(false);
    }
  }, [
    taskyEnabled,
    isSyncing,
    isLoading,
    syncPortfolio,
    portfolioSelections,
    selectedKey,
    selectedSelection,
    loadSelection,
  ]);

  const handleSort = (key: SortKey) => {
    if (key === sortKey) {
      setSortDirection((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDirection(key === "ticker" ? "asc" : "desc");
    }
  };

  const sortedHoldings = useMemo(() => {
    if (portfolio?.status !== "ok") return [];
    return sortHoldings(portfolio.holdings, sortKey, sortDirection);
  }, [portfolio, sortKey, sortDirection]);

  if (!taskyAuth.isAuthenticated) {
    return (
      <ScrollView
        style={sharedStyles.screen}
        contentContainerStyle={sharedStyles.screenContent}
        {...automaticKeyboardInsets}
      >
        <View style={sharedStyles.card}>
          <Text style={styles.notConnectedTitle}>Tasky not connected</Text>
          <Text style={sharedStyles.muted}>
            Connect Tasky in Settings to see your portfolio.
          </Text>
          <TouchableOpacity
            style={styles.linkButton}
            onPress={() => router.push("/settings_page")}
          >
            <Text style={styles.linkButtonText}>Open Settings</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    );
  }

  if (isLoading && !portfolio) {
    return (
      <View style={[sharedStyles.screen, styles.centerColumn]}>
        <ActivityIndicator />
        <Text style={sharedStyles.muted}>Loading portfolio…</Text>
      </View>
    );
  }

  if (portfolio?.status === "no_credentials") {
    return (
      <ScrollView
        style={sharedStyles.screen}
        contentContainerStyle={sharedStyles.screenContent}
        {...automaticKeyboardInsets}
      >
        <View style={sharedStyles.card}>
          <Text style={styles.notConnectedTitle}>No portfolio credentials</Text>
          <Text style={sharedStyles.muted}>
            {portfolio.message ??
              "Add Airtable and Schwab credentials in the Tasky web app to enable this view."}
          </Text>
        </View>
      </ScrollView>
    );
  }

  if (!portfolio || portfolio.status !== "ok") {
    return (
      <ScrollView
        style={sharedStyles.screen}
        contentContainerStyle={sharedStyles.screenContent}
        {...automaticKeyboardInsets}
      >
        <Text style={sharedStyles.error}>
          {portfolio?.message ?? error ?? "Portfolio data unavailable."}
        </Text>
      </ScrollView>
    );
  }

  return (
    <ScrollView
      style={sharedStyles.screen}
      contentContainerStyle={sharedStyles.screenContent}
      {...automaticKeyboardInsets}
    >
      {portfolios && portfolios.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.portfolioTabs}
        >
          <TouchableOpacity
            style={[
              styles.portfolioTab,
              allPortfoliosSelected && styles.portfolioTabSelected,
            ]}
            accessibilityRole="tab"
            accessibilityState={{ selected: allPortfoliosSelected }}
            onPress={() => void selectPortfolio(ALL_PORTFOLIOS_ID)}
          >
            <Text
              style={[
                styles.portfolioTabText,
                allPortfoliosSelected && styles.portfolioTabTextSelected,
              ]}
            >
              All
            </Text>
          </TouchableOpacity>
          {portfolios.map((candidate) => {
            const selected = candidate._id === selectedPortfolio?._id;
            return (
              <TouchableOpacity
                key={candidate._id}
                style={[
                  styles.portfolioTab,
                  selected && styles.portfolioTabSelected,
                ]}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => void selectPortfolio(String(candidate._id))}
              >
                <Text
                  style={[
                    styles.portfolioTabText,
                    selected && styles.portfolioTabTextSelected,
                  ]}
                >
                  {candidate.name}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      ) : null}
      <SummaryStrip
        summary={portfolio.summary}
        onRefresh={() => {
          void refreshPortfolio();
          void refreshHistory();
        }}
        onSync={() => void handleSyncPortfolio()}
        isLoading={isLoading}
        isSyncing={isSyncing}
        canSync={taskyEnabled}
      />
      {syncFeedback ? (
        <SyncFeedbackBanner
          feedback={syncFeedback}
          onDismiss={() => setSyncFeedback(null)}
        />
      ) : null}
      {portfolioView === "map" ? (
        <PortfolioMap
          key={selectedKey ?? "default"}
          holdings={portfolio.holdings}
          latestPriceDate={portfolio.summary.latestPriceDate}
          historyPoints={
            snapshotHistory?.status === "ok" ? snapshotHistory.points : []
          }
          isHistoryLoading={isHistoryLoading && !snapshotHistory}
          historyError={historyError}
          viewToggle={
            <PortfolioViewToggle
              view={portfolioView}
              onChange={setPortfolioView}
            />
          }
        />
      ) : (
        <>
          <PortfolioHistoryChart
            key={selectedKey ?? "default"}
            points={recordedHistory}
            startDate={snapshotHistory?.startDate ?? null}
            isLoading={isHistoryLoading && !snapshotHistory}
            error={historyError}
            viewToggle={
              <PortfolioViewToggle
                view={portfolioView}
                onChange={setPortfolioView}
              />
            }
          />
          <MoversCard holdings={portfolio.holdings} />
          <View style={styles.holdingsHeader}>
            <Text style={sharedStyles.sectionTitle}>Holdings</Text>
            <Text style={styles.holdingsHint}>Tap a column to sort</Text>
          </View>
          <HoldingsTable
            holdings={sortedHoldings}
            sortKey={sortKey}
            sortDirection={sortDirection}
            onSort={handleSort}
          />
        </>
      )}
      {error ? <Text style={sharedStyles.error}>{error}</Text> : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  viewToggle: {
    flexDirection: "row",
    alignSelf: "center",
    padding: 3,
    borderRadius: radius.pill,
    backgroundColor: colors.secondarySystemGroupedBackground,
  },
  viewToggleButton: {
    minWidth: 104,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderRadius: radius.pill,
    alignItems: "center",
  },
  viewToggleButtonSelected: {
    backgroundColor: colors.systemBlue,
  },
  viewToggleText: {
    fontSize: fontSize.small,
    fontWeight: "700",
    color: colors.secondaryLabel,
  },
  viewToggleTextSelected: {
    color: "#ffffff",
  },
  portfolioTabs: {
    gap: spacing.sm,
    paddingHorizontal: spacing.xs,
  },
  portfolioTab: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderRadius: radius.pill,
    backgroundColor: colors.secondarySystemGroupedBackground,
  },
  portfolioTabSelected: {
    backgroundColor: colors.systemBlue,
  },
  portfolioTabText: {
    fontSize: fontSize.small,
    fontWeight: "700",
    color: colors.secondaryLabel,
  },
  portfolioTabTextSelected: {
    color: "white",
  },
  summaryCard: {
    borderRadius: radius.lg,
    backgroundColor: colors.secondarySystemGroupedBackground,
    padding: spacing.lg,
    gap: spacing.lg,
  },
  summaryHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: spacing.md,
  },
  summaryHeaderText: {
    flex: 1,
    minWidth: 0,
    gap: spacing.xs,
  },
  summaryValue: {
    fontSize: 32,
    fontWeight: "800",
    color: colors.label,
    fontVariant: ["tabular-nums"],
  },
  summaryActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  syncButton: {
    minHeight: 36,
    minWidth: 64,
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    backgroundColor: colors.tertiarySystemGroupedBackground,
    alignItems: "center",
    justifyContent: "center",
  },
  syncButtonText: {
    fontSize: fontSize.small,
    fontWeight: "700",
    color: colors.systemBlue,
  },
  refreshButton: {
    width: 36,
    height: 36,
    borderRadius: radius.pill,
    backgroundColor: colors.tertiarySystemGroupedBackground,
    alignItems: "center",
    justifyContent: "center",
  },
  actionDisabled: {
    opacity: 0.4,
  },
  refreshIcon: {
    fontSize: 20,
    color: colors.systemBlue,
  },
  feedbackBanner: {
    borderRadius: radius.lg,
    backgroundColor: colors.secondarySystemGroupedBackground,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    gap: spacing.xs,
    borderLeftWidth: 4,
  },
  feedbackHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.sm,
  },
  feedbackTitle: {
    fontSize: fontSize.small,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
  feedbackDismiss: {
    fontSize: fontSize.small,
    fontWeight: "600",
    color: colors.secondaryLabel,
  },
  feedbackMessage: {
    fontSize: fontSize.body,
    color: colors.label,
    lineHeight: 21,
  },
  summaryStats: {
    flexDirection: "row",
    alignItems: "stretch",
    gap: spacing.md,
  },
  summaryDivider: {
    width: StyleSheet.hairlineWidth,
    backgroundColor: colors.separator,
  },
  summaryStat: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  summaryStatLabel: {
    fontSize: fontSize.micro,
    color: colors.secondaryLabel,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    fontWeight: "600",
  },
  summaryStatPrimary: {
    fontSize: fontSize.subhead,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  summaryStatSecondary: {
    fontSize: fontSize.caption,
    fontVariant: ["tabular-nums"],
  },
  moversCard: {
    gap: spacing.sm,
  },
  moversRow: {
    flexDirection: "row",
    gap: spacing.md,
  },
  moverPanel: {
    flex: 1,
    backgroundColor: colors.secondarySystemGroupedBackground,
    padding: spacing.md,
    borderRadius: radius.lg,
    gap: 2,
  },
  moverLabel: {
    fontSize: fontSize.micro,
    color: colors.secondaryLabel,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    fontWeight: "600",
  },
  moverTicker: {
    fontSize: fontSize.bodyLg,
    fontWeight: "800",
    color: colors.label,
    marginTop: spacing.xs,
  },
  moverDelta: {
    fontSize: fontSize.subhead,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  holdingsHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: spacing.xs,
  },
  holdingsHint: {
    fontSize: fontSize.caption,
    color: colors.tertiaryLabel,
  },
  tableScrollContent: {
    flexGrow: 1,
  },
  tableCard: {
    borderRadius: radius.xl,
    backgroundColor: colors.secondarySystemGroupedBackground,
    overflow: "hidden",
  },
  tableHeader: {
    backgroundColor: colors.tertiarySystemGroupedBackground,
    paddingVertical: spacing.sm,
  },
  tableRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    gap: spacing.xs,
  },
  tableDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.separator,
    marginLeft: spacing.md,
  },
  cell: {
    paddingHorizontal: spacing.xs,
  },
  cellRight: {
    textAlign: "right",
  },
  headerCellText: {
    fontSize: fontSize.micro,
    fontWeight: "700",
    color: colors.secondaryLabel,
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  headerCellActive: {
    color: colors.label,
  },
  cellPrimary: {
    fontSize: fontSize.small,
    fontWeight: "600",
    color: colors.label,
    fontVariant: ["tabular-nums"],
  },
  cellMeta: {
    fontSize: fontSize.micro,
    color: colors.tertiaryLabel,
    fontVariant: ["tabular-nums"],
    marginTop: 2,
  },
  tickerText: {
    fontSize: fontSize.body,
    fontWeight: "800",
    color: colors.label,
  },
  companyText: {
    fontSize: fontSize.micro,
    color: colors.tertiaryLabel,
    marginTop: 2,
  },
  centerColumn: {
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.md,
  },
  notConnectedTitle: {
    fontSize: fontSize.subhead,
    fontWeight: "700",
    color: colors.label,
  },
  linkButton: {
    alignSelf: "flex-start",
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    backgroundColor: colors.systemBlue,
    borderRadius: radius.md,
  },
  linkButtonText: {
    color: "white",
    fontWeight: "700",
    fontSize: fontSize.body,
  },
});
