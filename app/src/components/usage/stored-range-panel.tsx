/**
 * Stored history: the range-filtered view over the stats database.
 *
 * Reads the stored report for the selected range and renders from it
 * immediately — the database answers long before any provider does — then
 * re-reads once the live reading it shadows has landed and been written
 * through. Every figure here comes from the range report: totals grouped by
 * SQL, the sparse daily series, per-model range totals and the coverage that
 * bounds them. A day with no stored row is a gap in the chart, never a zero
 * bar, and a range the store cannot fill says so instead of implying it was
 * empty.
 *
 * The lens is the caller's choice: account panels shadow the provider's own
 * readings, local panels the harness-log scans. The two are stored apart and
 * never summed, here or anywhere else.
 */

import * as AsyncResult from "effect/unstable/reactivity/AsyncResult";
import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { CalendarBlank } from "@phosphor-icons/react";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  XAxis,
} from "recharts";
import type { DateRange } from "react-day-picker";

import {
  accountUsageForAtom,
  localUsageForAtom,
  nowAtom,
  priceListAtom,
  statsRangeAtom,
  storedStatsEpochAtom,
  storedStatsForAtom,
} from "~/atoms";
import { PANEL, PanelHeader } from "~/components/dashboard/panel";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Calendar } from "~/components/ui/calendar";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "~/components/ui/chart";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/components/ui/popover";
import { Skeleton } from "~/components/ui/skeleton";
import * as Ipc from "~/lib/ipc";
import {
  estimateModelCosts,
  formatUsd,
  PRICING_PROVIDER_IDS,
} from "~/lib/pricing";
import {
  dateFromDayKey,
  dayKeyFromDate,
  dayKeyOfTimestamp,
  rangeCoverageGaps,
  rangeDays,
  resolveRange,
  rollingSevenDayAverage,
  type RangePreset,
  type StatsRangeSelection,
} from "~/lib/stats-analytics";

const PRESETS: readonly {
  readonly preset: RangePreset;
  readonly label: string;
}[] = [
  { preset: "today", label: "Today" },
  { preset: "7d", label: "7d" },
  { preset: "30d", label: "30d" },
  { preset: "90d", label: "90d" },
];

const storedChartConfig = {
  tokens: { label: "Tokens", color: "var(--chart-1)" },
  rollingAverage: { label: "7-day average", color: "var(--chart-2)" },
} satisfies ChartConfig;

export function StoredRangePanel({
  kind,
  source,
}: {
  readonly kind: Ipc.ProviderKind;
  readonly source: Ipc.StatsSource;
}) {
  const selection = useAtomValue(statsRangeAtom);
  const setSelection = useAtomSet(statsRangeAtom);
  const now = useAtomValue(nowAtom);
  const today = dayKeyOfTimestamp(now);
  const range = resolveRange(selection, today);

  const epoch = useAtomValue(storedStatsEpochAtom);
  const storedAtom = storedStatsForAtom(
    kind,
    source,
    range.from,
    range.to,
    epoch,
  );
  const stored = useAtomValue(storedAtom);
  const refreshStored = useAtomRefresh(storedAtom);

  const accountLive = useAtomValue(accountUsageForAtom(kind));
  const localLive = useAtomValue(localUsageForAtom(kind));
  const refreshAccountLive = useAtomRefresh(accountUsageForAtom(kind));
  const refreshLocalLive = useAtomRefresh(localUsageForAtom(kind));
  const watchAccountLive = source === "account" || kind !== "codex";
  const refreshLive = watchAccountLive ? refreshAccountLive : refreshLocalLive;

  const accountWaiting = AsyncResult.match(accountLive, {
    onInitial: () => true,
    onSuccess: (result) => result.waiting,
    onFailure: () => false,
  });
  const localWaiting = AsyncResult.match(localLive, {
    onInitial: () => true,
    onSuccess: (result) => result.waiting,
    onFailure: () => false,
  });
  const liveWaiting = watchAccountLive ? accountWaiting : localWaiting;
  const storedWaiting = AsyncResult.match(stored, {
    onInitial: () => true,
    onSuccess: (result) => result.waiting,
    onFailure: () => false,
  });
  const refreshing = liveWaiting || storedWaiting;

  const wasLiveWaiting = useRef(false);
  useEffect(() => {
    if (wasLiveWaiting.current && !liveWaiting) {
      refreshStored();
    }
    wasLiveWaiting.current = liveWaiting;
  }, [liveWaiting, refreshStored]);

  const refreshStoredRef = useRef(refreshStored);
  const initialStored = useRef(stored);
  const previousToday = useRef(today);

  useEffect(() => {
    refreshStoredRef.current = refreshStored;
  });

  useEffect(() => {
    if (!AsyncResult.isInitial(initialStored.current)) {
      refreshStoredRef.current();
    }
  }, []);

  useEffect(() => {
    if (previousToday.current !== today) {
      previousToday.current = today;
      refreshStoredRef.current();
    }
  }, [today]);

  const refresh = () => {
    refreshLive();
    refreshStored();
  };

  return (
    <section
      className={`${PANEL} flex flex-col gap-4`}
      data-testid="stats-stored-history"
    >
      <PanelHeader
        title="Stored history"
        testId="stats-stored-refresh"
        onRefresh={refresh}
        refreshing={refreshing}
      />
      <p className="-mt-3 text-xs text-muted-foreground">
        {source === "account"
          ? "Saved from the provider's own readings. Shown from storage first, then refreshed."
          : "Saved from this machine's harness logs. Shown from storage first, then refreshed."}
      </p>
      <StoredRangeControls
        selection={selection}
        range={range}
        now={now}
        onSelect={setSelection}
      />
      {AsyncResult.match(stored, {
        onInitial: () => <StoredRangeSkeleton />,
        onSuccess: (result) => (
          <StoredRangeContent
            kind={kind}
            report={result.value}
            refreshing={refreshing}
          />
        ),
        onFailure: () => (
          <p
            className="text-sm text-muted-foreground"
            data-testid="stats-stored-unavailable"
          >
            Stored history could not be read. Live readings below are not
            affected.
          </p>
        ),
      })}
    </section>
  );
}

function StoredRangeControls({
  selection,
  range,
  now,
  onSelect,
}: {
  readonly selection: StatsRangeSelection;
  readonly range: { readonly from: string; readonly to: string };
  readonly now: number;
  readonly onSelect: (selection: StatsRangeSelection) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<DateRange | undefined>(undefined);
  const [started, setStarted] = useState(false);

  const openCustom = (next: boolean) => {
    if (next) {
      // A fresh draft, not the current range carried in: with a selection
      // already present the picker's first click would complete a range
      // from the old start instead of beginning the new one.
      setDraft(undefined);
      setStarted(false);
    }
    setOpen(next);
  };

  const apply = (from: string, to: string) => {
    onSelect({
      preset: "custom",
      from: from <= to ? from : to,
      to: from <= to ? to : from,
    });
    setOpen(false);
  };

  const pick = (picked: DateRange | undefined) => {
    if (!picked?.from) {
      // A second click on the start day clears the picker's range; that
      // click is the single-day confirmation.
      const startedDay =
        started && draft?.from ? dayKeyFromDate(draft.from) : null;
      if (startedDay) {
        apply(startedDay, startedDay);
      } else {
        setDraft(undefined);
        setStarted(false);
      }
      return;
    }
    const from = dayKeyFromDate(picked.from);
    const to = picked.to ? dayKeyFromDate(picked.to) : from;
    if (from !== to) {
      apply(from, to);
      return;
    }
    if (started) {
      apply(from, from);
      return;
    }
    // First click on an empty range echoes { from: day, to: day }; that is
    // the start of the range, not a chosen one-day range yet.
    setStarted(true);
    setDraft(picked);
  };

  const rangeLabel =
    range.from.slice(0, 4) === range.to.slice(0, 4)
      ? `${formatDateTick(range.from)} – ${formatDateTick(range.to)} ${range.to.slice(0, 4)}`
      : `${range.from} → ${range.to}`;

  return (
    <div
      className="flex flex-wrap items-center gap-2"
      data-testid="stats-stored-range-controls"
    >
      {PRESETS.map(({ preset, label }) => (
        <Button
          key={preset}
          size="sm"
          variant={selection.preset === preset ? "default" : "outline"}
          onClick={() => onSelect({ preset })}
          data-testid={`stats-stored-preset-${preset}`}
          aria-pressed={selection.preset === preset}
        >
          {label}
        </Button>
      ))}
      <Popover open={open} onOpenChange={openCustom}>
        <PopoverTrigger asChild>
          <Button
            size="sm"
            variant={selection.preset === "custom" ? "default" : "outline"}
            data-testid="stats-stored-preset-custom"
            aria-pressed={selection.preset === "custom"}
          >
            <CalendarBlank aria-hidden="true" className="size-4" />
            Custom
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-auto p-0" align="start">
          <Calendar
            mode="range"
            selected={draft}
            onSelect={pick}
            numberOfMonths={1}
            disabled={[
              {
                after:
                  dateFromDayKey(dayKeyFromDate(new Date(now))) ?? new Date(),
              },
            ]}
            data-testid="stats-stored-calendar"
          />
        </PopoverContent>
      </Popover>
      <span
        className="text-xs text-muted-foreground"
        data-testid="stats-stored-range-label"
      >
        {rangeLabel}
      </span>
    </div>
  );
}

function StoredRangeContent({
  kind,
  report,
  refreshing,
}: {
  readonly kind: Ipc.ProviderKind;
  readonly report: Ipc.StoredStatsReport;
  readonly refreshing: boolean;
}) {
  const priceList = useAtomValue(priceListAtom);
  const catalog = AsyncResult.match(priceList, {
    onInitial: () => null,
    onSuccess: (result) => result.value,
    onFailure: () => null,
  });
  const gaps = rangeCoverageGaps(report);
  const hasDays = report.days.length > 0;

  const tokensByDay = new Map(report.days.map((day) => [day.day, day.tokens]));
  const chartData = rollingSevenDayAverage(
    rangeDays(report.from, report.to).map((day) => ({
      day,
      tokens: tokensByDay.get(day) ?? null,
    })),
  ).map((day) => ({
    date: day.day,
    tokens: day.tokens,
    rollingAverage: day.rollingAverage,
  }));

  const coverageLatency =
    report.coverage.lastFetchedAt !== null
      ? ` · last fetched ${formatAbsolute(report.coverage.lastFetchedAt)}`
      : "";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <p
          className="text-xs text-muted-foreground"
          data-testid="stats-stored-coverage"
        >
          {gaps.empty
            ? "No stored history yet. It appears here once a reading has been fetched."
            : `Stored ${report.coverage.firstDay} → ${report.coverage.lastDay}${coverageLatency}`}
          {!gaps.empty && gaps.missingBefore
            ? ` · nothing stored before ${report.coverage.firstDay} yet`
            : ""}
          {!gaps.empty && gaps.missingAfter
            ? ` · nothing stored after ${report.coverage.lastDay} yet`
            : ""}
        </p>
        {refreshing ? (
          <Badge
            variant="secondary"
            data-testid="stats-stored-fetching"
            aria-label="Refreshing stored history"
          >
            Refreshing
          </Badge>
        ) : null}
      </div>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StoredMetricCard
          label="Tokens in range"
          value={hasDays ? formatCount(report.totals.tokens) : "Not reported"}
          testId="stats-stored-tokens"
        />
        <StoredMetricCard
          label="Requests in range"
          value={formatCount(report.totals.requests)}
          testId="stats-stored-requests"
        />
        <StoredMetricCard
          label="Sessions in range"
          value={formatCount(report.totals.sessions)}
          testId="stats-stored-sessions"
        />
        <StoredMetricCard
          label="Peak day tokens"
          value={formatCount(report.totals.peakDailyTokens)}
          testId="stats-stored-peak"
        />
      </div>
      {hasDays ? (
        <ChartContainer
          config={storedChartConfig}
          className="aspect-auto h-56 w-full"
          data-testid="stats-stored-chart"
          aria-label={`Stored daily tokens, ${report.from} to ${report.to}`}
        >
          <ComposedChart
            accessibilityLayer
            data={chartData}
            margin={{ left: 4, right: 4 }}
          >
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="date"
              tickLine={false}
              axisLine={false}
              tickMargin={8}
              minTickGap={24}
              tickFormatter={(value: string) => formatDateTick(value)}
            />
            <ChartTooltip
              content={
                <ChartTooltipContent
                  labelFormatter={(value) => formatDateTick(String(value))}
                  formatter={(value: unknown, name: unknown) =>
                    name === "rollingAverage"
                      ? storedRollingText(value)
                      : storedTokenText(value)
                  }
                />
              }
            />
            <Bar
              dataKey="tokens"
              fill="var(--color-tokens)"
              radius={4}
              maxBarSize={28}
            />
            <Line
              type="monotone"
              dataKey="rollingAverage"
              stroke="var(--color-rollingAverage)"
              strokeWidth={2}
              dot={false}
              activeDot={false}
              connectNulls={false}
            />
          </ComposedChart>
        </ChartContainer>
      ) : (
        <p
          className="text-sm text-muted-foreground"
          data-testid="stats-stored-no-days"
        >
          No stored days in this range.
        </p>
      )}
      {report.models.length > 0 ? (
        <StoredModelList kind={kind} report={report} catalog={catalog} />
      ) : null}
      {report.coverage.windowPromptTokens !== null &&
      report.coverage.windowCachedTokens !== null ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid="stats-stored-cache"
        >
          Cache across the provider window:{" "}
          {formatHitRate(
            report.coverage.windowHitRate ??
              (report.coverage.windowPromptTokens > 0
                ? report.coverage.windowCachedTokens /
                    report.coverage.windowPromptTokens
                : null),
          )}
          .
        </p>
      ) : null}
    </div>
  );
}

function StoredModelList({
  kind,
  report,
  catalog,
}: {
  readonly kind: Ipc.ProviderKind;
  readonly report: Ipc.StoredStatsReport;
  readonly catalog: import("~/lib/pricing").PriceList | null;
}) {
  const estimate =
    catalog !== null
      ? estimateModelCosts(
          report.models.map((model) => ({
            id: model.modelId,
            displayName: model.modelId,
            tokens: model.tokens,
            requests: model.requests,
          })),
          catalog,
          PRICING_PROVIDER_IDS[kind],
        )
      : null;
  const costByModel = new Map(
    (estimate?.rows ?? []).map((row) => [row.id, row.costUsd]),
  );
  const total = report.totals.tokens;

  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-display text-sm font-medium text-foreground">
        Models in range
      </h3>
      {report.models.map((model) => {
        const cost = costByModel.get(model.modelId);
        return (
          <div
            key={model.modelId}
            className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm"
            data-testid={`stats-stored-model-${model.modelId}`}
          >
            <span className="font-medium text-foreground">{model.modelId}</span>
            <span className="text-muted-foreground tabular">
              {formatCount(model.tokens)} tokens
              {total > 0
                ? ` · ${(((model.tokens / total) * 100).toFixed(1))}%`
                : ""}
              {catalog === null
                ? ""
                : cost === null || cost === undefined
                  ? " · No reference price"
                  : ` · ${formatUsd(cost)} est.`}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function StoredMetricCard({
  label,
  value,
  testId,
}: {
  readonly label: string;
  readonly value: string;
  readonly testId: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border/70 bg-surface/60 p-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span
        className="text-xl font-semibold tabular text-foreground"
        data-testid={testId}
      >
        {value}
      </span>
    </div>
  );
}

function StoredRangeSkeleton() {
  return (
    <div
      className="flex flex-col gap-3"
      data-testid="stats-stored-loading"
      aria-label="Loading stored history"
    >
      <Skeleton className="h-4 w-48" />
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Skeleton className="h-20 rounded-lg" />
        <Skeleton className="h-20 rounded-lg" />
        <Skeleton className="h-24 rounded-lg" />
        <Skeleton className="h-24 rounded-lg" />
      </div>
      <Skeleton className="h-56 rounded-lg" />
    </div>
  );
}

function formatCount(value: number | null): string {
  return value === null
    ? "Not reported"
    : new Intl.NumberFormat().format(value);
}

function formatAbsolute(ms: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(ms));
}

function formatDateTick(value: string): string {
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
      }).format(date);
}

function formatHitRate(rate: number | null): string {
  return rate === null
    ? "Not reported"
    : `${(rate * 100).toFixed(1)}% hit rate`;
}

function noDataTooltipRow(label: string, swatchClass: string): ReactElement {
  return (
    <div className="flex w-full flex-wrap items-center gap-2">
      <div className={swatchClass} />
      <span className="text-sm text-muted-foreground">{label}</span>
      <span className="text-sm text-muted-foreground">Not reported</span>
    </div>
  );
}

export function storedTokenText(value: unknown): ReactElement {
  if (
    value === null ||
    value === undefined ||
    Number.isNaN(Number(value))
  ) {
    return noDataTooltipRow(
      "Tokens",
      "h-2.5 w-2.5 shrink-0 rounded-[2px] bg-(--color-tokens)",
    );
  }
  const tokens = Number(value);
  return (
    <div className="flex w-full flex-wrap items-center gap-2">
      <div className="h-2.5 w-2.5 shrink-0 rounded-[2px] bg-(--color-tokens)" />
      <span className="text-sm text-muted-foreground">Tokens</span>
      <span className="font-mono text-sm font-medium tabular text-foreground">
        {formatCount(tokens)}
      </span>
    </div>
  );
}

export function storedRollingText(value: unknown): ReactElement {
  if (
    value === null ||
    value === undefined ||
    Number.isNaN(Number(value))
  ) {
    return noDataTooltipRow(
      "7-day average",
      "h-0.5 w-3 shrink-0 bg-(--color-rollingAverage)",
    );
  }
  const tokens = Math.round(Number(value));
  return (
    <div className="flex w-full flex-wrap items-center gap-2">
      <div className="h-0.5 w-3 shrink-0 bg-(--color-rollingAverage)" />
      <span className="text-sm text-muted-foreground">7-day average</span>
      <span className="font-mono text-sm font-medium tabular text-foreground">
        {formatCount(tokens)}
      </span>
    </div>
  );
}

