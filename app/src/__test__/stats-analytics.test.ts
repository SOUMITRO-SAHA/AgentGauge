import { describe, expect, it } from "vitest";

import {
  addDaysToDayKey,
  calendarDateRange,
  cumulativeCostSeries,
  costThresholdDay,
  dateFromDayKey,
  dayKeyFromDate,
  dayKeyOfTimestamp,
  presetRange,
  providerDailyCostValues,
  rangeCoverageGaps,
  rangeDays,
  resolveRange,
  rollingSevenDayAverage,
  weeklyModelTimeline,
} from "~/lib/stats-analytics";
import type * as Ipc from "~/lib/ipc";
import type { PriceList } from "~/lib/pricing";

describe("calendarDateRange", () => {
  it("keeps missing dates as calendar slots without assigning them usage", () => {
    expect(
      calendarDateRange(["2026-10-04", "2026-10-01", "2026-10-04"]),
    ).toEqual(["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04"]);
  });

  it("preserves invalid date labels and handles empty input", () => {
    expect(calendarDateRange([])).toEqual([]);
    expect(calendarDateRange(["unknown-day"])).toEqual(["unknown-day"]);
  });
});

describe("rollingSevenDayAverage", () => {
  it("requires seven consecutive reported days", () => {
    const result = rollingSevenDayAverage([
      { day: "2026-10-01", tokens: 10 },
      { day: "2026-10-02", tokens: 20 },
      { day: "2026-10-03", tokens: 30 },
      { day: "2026-10-04", tokens: 40 },
      { day: "2026-10-05", tokens: 50 },
      { day: "2026-10-06", tokens: 60 },
      { day: "2026-10-07", tokens: 70 },
    ]);

    expect(result.map((day) => day.rollingAverage)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      40,
    ]);
  });

  it("leaves a missing date or null bucket unknown instead of treating it as zero", () => {
    const result = rollingSevenDayAverage([
      { day: "2026-10-01", tokens: 10 },
      { day: "2026-10-02", tokens: 20 },
      { day: "2026-10-03", tokens: 30 },
      { day: "2026-10-04", tokens: 40 },
      { day: "2026-10-05", tokens: 50 },
      { day: "2026-10-06", tokens: 60 },
      { day: "2026-10-08", tokens: 80 },
      { day: "2026-10-09", tokens: null },
    ]);

    expect(result[result.length - 2]?.rollingAverage).toBeNull();
    expect(result[result.length - 1]?.rollingAverage).toBeNull();
  });
});

describe("cumulativeCostSeries", () => {
  it("stops cumulative totals at the first day whose cost is incomplete", () => {
    const result = cumulativeCostSeries([
      { day: "2026-10-01", costUsd: 1 },
      { day: "2026-10-02", costUsd: 2 },
      { day: "2026-10-03", costUsd: null },
      { day: "2026-10-04", costUsd: 4 },
    ]);

    expect(result.map((day) => day.cumulativeUsd)).toEqual([1, 3, null, null]);
    expect(result[2]?.incompleteFrom).toBe("2026-10-03");
    expect(costThresholdDay(result, 2.5)).toBe("2026-10-02");
    expect(costThresholdDay(result, null)).toBeNull();
  });

  it("does not bridge a date with no reported daily cost", () => {
    const result = cumulativeCostSeries([
      { day: "2026-10-01", costUsd: 1 },
      { day: "2026-10-03", costUsd: 2 },
    ]);

    expect(result.map((day) => day.cumulativeUsd)).toEqual([1, null]);
    expect(result[1]?.incompleteFrom).toBe("2026-10-02");
  });
});

describe("model-day coverage and costs", () => {
  const priceList: PriceList = {
    meta: {
      updated: "2026-10-11",
      currency: "USD",
      unit: "per 1M tokens",
    },
    providers: {
      example: {
        models: {
          known: { cost_per_million: { input: 1, output: 2 } },
        },
      },
    },
  };

  it("prices provider days only when model rows reconcile to the reported total", () => {
    const modelDays: Ipc.ModelDayUsage[] = [
      {
        day: "2026-10-01",
        modelId: "known",
        displayName: "Known",
        tokens: 1_000_000,
      },
      {
        day: "2026-10-02",
        modelId: "missing",
        displayName: "Missing",
        tokens: 1_000_000,
      },
    ];
    const totals = [
      { day: "2026-10-01", tokens: 1_000_000 },
      { day: "2026-10-02", tokens: 1_000_000 },
      { day: "2026-10-03", tokens: 20 },
    ];

    expect(
      providerDailyCostValues(modelDays, totals, priceList, "example"),
    ).toEqual([
      { day: "2026-10-01", costUsd: 1.2 },
      { day: "2026-10-02", costUsd: null },
      { day: "2026-10-03", costUsd: null },
    ]);
  });
});

describe("presetRange", () => {
  it("counts inclusively backwards from the given today", () => {
    expect(presetRange("today", "2026-10-13")).toEqual({
      from: "2026-10-13",
      to: "2026-10-13",
    });
    expect(presetRange("7d", "2026-10-13")).toEqual({
      from: "2026-10-07",
      to: "2026-10-13",
    });
    expect(presetRange("30d", "2026-10-13")).toEqual({
      from: "2026-09-14",
      to: "2026-10-13",
    });
    expect(presetRange("90d", "2026-10-13")).toEqual({
      from: "2026-07-16",
      to: "2026-10-13",
    });
  });

  it("crosses month and year boundaries", () => {
    expect(presetRange("7d", "2027-01-03")).toEqual({
      from: "2026-12-28",
      to: "2027-01-03",
    });
  });
});

describe("day-key arithmetic and conversion", () => {
  it("adds and subtracts whole days on the day axis", () => {
    expect(addDaysToDayKey("2026-10-13", -1)).toBe("2026-10-12");
    expect(addDaysToDayKey("2026-10-13", 20)).toBe("2026-11-02");
    expect(addDaysToDayKey("not-a-day", 1)).toBeNull();
  });

  it("lists every day of an inclusive range and refuses an inverted one", () => {
    expect(rangeDays("2026-10-12", "2026-10-14")).toEqual([
      "2026-10-12",
      "2026-10-13",
      "2026-10-14",
    ]);
    expect(rangeDays("2026-10-14", "2026-10-12")).toEqual([]);
    expect(rangeDays("2026-10-12", "2026-10-12")).toEqual(["2026-10-12"]);
  });

  it("derives the UTC day key of a timestamp", () => {
    expect(dayKeyOfTimestamp(1791878400000)).toBe("2026-10-13");
  });

  it("round-trips a calendar date through its day key", () => {
    const picked = new Date(2026, 9, 13);
    expect(dayKeyFromDate(picked)).toBe("2026-10-13");
    const restored = dateFromDayKey("2026-10-13");
    expect(restored?.getFullYear()).toBe(2026);
    expect(restored?.getMonth()).toBe(9);
    expect(restored?.getDate()).toBe(13);
    expect(dateFromDayKey("not-a-day")).toBeNull();
  });
});

describe("resolveRange", () => {
  it("resolves presets against today and passes custom ranges through", () => {
    expect(resolveRange({ preset: "7d" }, "2026-10-13")).toEqual({
      from: "2026-10-07",
      to: "2026-10-13",
    });
    expect(
      resolveRange(
        { preset: "custom", from: "2026-09-01", to: "2026-09-05" },
        "2026-10-13",
      ),
    ).toEqual({ from: "2026-09-01", to: "2026-09-05" });
  });
});

describe("rangeCoverageGaps", () => {
  const coverage = (
    firstDay: string | null,
    lastDay: string | null,
  ): Ipc.StoredCoverage => ({
    provider: "zai",
    source: "account",
    lastFetchedAt: null,
    firstDay,
    lastDay,
    backfillCursor: null,
    headlineTokens: null,
    headlineRequests: null,
    windowDays: null,
    windowPromptTokens: null,
    windowCachedTokens: null,
    windowHitRate: null,
  });

  it("names the sides of the requested range storage cannot fill", () => {
    expect(
      rangeCoverageGaps({
        from: "2026-10-01",
        to: "2026-10-31",
        coverage: coverage("2026-10-08", "2026-10-20"),
      }),
    ).toEqual({ empty: false, missingBefore: true, missingAfter: true });
    expect(
      rangeCoverageGaps({
        from: "2026-10-10",
        to: "2026-10-15",
        coverage: coverage("2026-10-08", "2026-10-20"),
      }),
    ).toEqual({ empty: false, missingBefore: false, missingAfter: false });
  });

  it("reports an unstored lens as empty, not as a gap on both sides", () => {
    expect(
      rangeCoverageGaps({
        from: "2026-10-01",
        to: "2026-10-31",
        coverage: coverage(null, null),
      }),
    ).toEqual({ empty: true, missingBefore: false, missingAfter: false });
  });
});

describe("weeklyModelTimeline", () => {
  it("groups models by UTC Monday and keeps lower-volume models in an Other series", () => {
    const timeline = weeklyModelTimeline(
      [
        { day: "2026-10-05", modelId: "alpha", displayName: "Alpha", tokens: 30 },
        { day: "2026-10-06", modelId: "beta", displayName: "Beta", tokens: 70 },
        { day: "2026-10-12", modelId: "beta", displayName: "Beta", tokens: 60 },
        { day: "2026-10-12", modelId: "gamma", displayName: "Gamma", tokens: 40 },
      ],
      1,
    );

    expect(timeline.series.map((item) => item.displayName)).toEqual([
      "Beta",
      "Other models",
    ]);
    expect(timeline.rows).toEqual([
      {
        weekStart: "2026-10-05",
        model0: 70,
        other: 30,
      },
      {
        weekStart: "2026-10-12",
        model0: 60,
        other: 40,
      },
    ]);
  });
});
