/**
 * Stored history must render from the database before any provider answers.
 *
 * The panel's whole reason to exist is that a cold start shows yesterday's
 * stored days immediately instead of a skeleton that waits on the slowest
 * network read. These cases pin that order: the stored report renders while
 * the live account read is still in flight (with the fetching badge saying
 * so), the panel re-reads storage once that live read lands and is written
 * through, and a preset change asks the database — never the renderer — for
 * the new range.
 *
 * One provider per case: the stored/liver atoms are session-retained and
 * keyed by provider, so reusing a kind would hand a later case the first
 * case's cached report.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import * as Atom from "effect/unstable/reactivity/Atom";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { statsRangeAtom } from "~/atoms";
import { StoredHistoryPanel } from "~/components/settings/stored-history-panel";
import {
  StoredRangePanel,
  storedRollingText,
  storedTokenText,
} from "~/components/usage/stored-range-panel";
import type { ProviderKind, StatsSource } from "~/lib/ipc";
import type { PriceList } from "~/lib/pricing";
import {
  addDaysToDayKey,
  dayKeyOfTimestamp,
  presetRange,
} from "~/lib/stats-analytics";

type StoredRequest = {
  readonly type: string;
  readonly provider?: string;
  readonly source?: string;
  readonly from?: string;
  readonly to?: string;
};

const storedRequests: StoredRequest[] = [];
const deferredReleases: Array<() => void> = [];

function today(): string {
  return dayKeyOfTimestamp(Date.now());
}

function accountUsage() {
  return {
    fetchedAt: 1791561935000,
    summary: {
      totalTokens: 21700000000,
      peakDailyTokens: 1860000000,
      longestRunningTurnSec: null,
      currentStreakDays: 5,
      longestStreakDays: 9,
      totalRequests: 10419,
    },
    dailyUsageBuckets: [{ startDate: "2026-10-08", tokens: 10 }],
    models: [],
    cacheStats: null,
    local: null,
    windowDays: 30,
  };
}

function storedReport(
  provider: ProviderKind,
  source: StatsSource,
  from: string,
  to: string,
) {
  const yesterday = addDaysToDayKey(to, -1) as string;
  return {
    provider,
    source,
    from,
    to,
    totals: {
      tokens: 2500000,
      requests: null,
      sessions: null,
      peakDailyTokens: 2000000,
      promptTokens: null,
      cachedTokens: null,
    },
    days: [
      {
        day: yesterday,
        tokens: 500000,
        requests: null,
        promptTokens: null,
        cachedTokens: null,
        outputTokens: null,
        sessions: null,
      },
      {
        day: to,
        tokens: 2000000,
        requests: null,
        promptTokens: null,
        cachedTokens: null,
        outputTokens: null,
        sessions: null,
      },
    ],
    modelDays: [],
    models: [{ modelId: "glm-5.3", tokens: 2000000, requests: null }],
    coverage: {
      provider,
      source,
      lastFetchedAt: 1791561935000,
      firstDay: yesterday,
      lastDay: to,
      backfillCursor: null,
      headlineTokens: null,
      headlineRequests: null,
      windowDays: null,
      windowPromptTokens: null,
      windowCachedTokens: null,
      windowHitRate: null,
    },
  };
}

function emptyReport(provider: ProviderKind, source: StatsSource) {
  const range = presetRange("30d", today());
  return {
    provider,
    source,
    from: range.from,
    to: range.to,
    totals: {
      tokens: 0,
      requests: null,
      sessions: null,
      peakDailyTokens: null,
      promptTokens: null,
      cachedTokens: null,
    },
    days: [],
    modelDays: [],
    models: [],
    coverage: {
      provider,
      source,
      lastFetchedAt: null,
      firstDay: null,
      lastDay: null,
      backfillCursor: null,
      headlineTokens: null,
      headlineRequests: null,
      windowDays: null,
      windowPromptTokens: null,
      windowCachedTokens: null,
      windowHitRate: null,
    },
  };
}

function installDispatch(options: {
  readonly report: (request: StoredRequest) => unknown;
  readonly deferAccount?: boolean;
  readonly reportFailure?: boolean;
}): { readonly releaseAccount: () => void } {
  let releaseAccount = (): void => {};
  (window as unknown as { __wdio_mocks__?: unknown }).__wdio_mocks__ = {
    dispatch: ({ request }: { request: StoredRequest }) => {
      switch (request.type) {
        case "readStoredStats": {
          storedRequests.push(request);
          if (options.reportFailure) {
            return {
              type: "failure",
              error: { kind: "storage", message: "the store is unreadable" },
            };
          }
          return {
            type: "storedStats",
            report: options.report(request),
          };
        }
        case "readAccountUsage": {
          if (options.deferAccount) {
            return new Promise((resolve) => {
              releaseAccount = () =>
                resolve({ type: "accountUsage", usage: accountUsage() });
            });
          }
          return { type: "accountUsage", usage: accountUsage() };
        }
        case "readLocalUsage":
          return { type: "localUsage", usage: null };
        case "clearStoredStats":
          storedRequests.push(request);
          return { type: "storedStatsCleared" };
        default:
          return {
            type: "failure",
            error: {
              kind: "protocolMismatch",
              message: `unexpected request ${request.type}`,
            },
          };
      }
    },
  };
  return {
    releaseAccount: () => {
      deferredReleases.push(releaseAccount);
      releaseAccount();
    },
  };
}

const PRICE_LIST: PriceList = {
  meta: { currency: "USD", updated: "2026-10-11", unit: "per 1M tokens" },
  providers: {
    "zai-coding-plan": {
      subscription: { plans: [{ name: "Pro", price_usd_per_month: 80 }] },
      models: {
        "glm-5.3": { api_cost_per_million: { input: 1.4, output: 4.4 } },
      },
    },
  },
} as unknown as PriceList;

beforeEach(() => {
  storedRequests.length = 0;
  Atom.set(statsRangeAtom, { preset: "30d" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => PRICE_LIST })),
  );
});

afterEach(() => {
  Atom.set(statsRangeAtom, { preset: "30d" });
  for (const release of deferredReleases.splice(0)) release();
  delete (window as unknown as { __wdio_mocks__?: unknown }).__wdio_mocks__;
  vi.unstubAllGlobals();
  cleanup();
});

it("renders stored totals and coverage while the live reading is still in flight", async () => {
  installDispatch({
    deferAccount: true,
    report: (request) =>
      storedReport(
        "zai",
        "account",
        request.from as string,
        request.to as string,
      ),
  });

  render(createElement(StoredRangePanel, { kind: "zai", source: "account" }));

  const tokens = await screen.findByTestId("stats-stored-tokens");
  expect(Number((tokens.textContent ?? "").replace(/\D/g, ""))).toBe(2500000);
  expect(screen.getByTestId("stats-stored-fetching")).toBeTruthy();
  expect(screen.getByTestId("stats-stored-coverage").textContent).toContain(
    "nothing stored before",
  );
  expect(
    screen.getByTestId("stats-stored-model-glm-5.3").textContent,
  ).toContain("est.");
});

it("re-reads storage once the live reading lands and renders the fresher report", async () => {
  const { releaseAccount } = installDispatch({
    deferAccount: true,
    report: (request) => {
      const base = storedReport(
        "codex",
        "account",
        request.from as string,
        request.to as string,
      );
      return {
        ...base,
        totals: { ...base.totals, tokens: storedRequests.length * 1000 },
      };
    },
  });

  render(
    createElement(StoredRangePanel, { kind: "codex", source: "account" }),
  );
  await screen.findByTestId("stats-stored-tokens");
  const before = storedRequests.length;

  releaseAccount();

  await waitFor(() => {
    expect(storedRequests.length).toBeGreaterThan(before);
  });
  await waitFor(() => {
    const text =
      screen.getByTestId("stats-stored-tokens").textContent ?? "";
    expect(text.replace(/\D/g, "")).toBe(String((before + 1) * 1000));
  });
});

it("refreshes the retained report when the panel mounts again", async () => {
  Atom.set(statsRangeAtom, { preset: "7d" });
  let tokens = 1000;
  installDispatch({
    report: (request) => {
      const base = storedReport(
        "zai",
        "account",
        request.from as string,
        request.to as string,
      );
      return { ...base, totals: { ...base.totals, tokens } };
    },
  });

  const first = render(
    createElement(StoredRangePanel, { kind: "zai", source: "account" }),
  );
  await screen.findByTestId("stats-stored-tokens");
  first.unmount();

  tokens = 2000;
  render(createElement(StoredRangePanel, { kind: "zai", source: "account" }));

  await waitFor(() => {
    const text =
      screen.getByTestId("stats-stored-tokens").textContent ?? "";
    expect(text.replace(/\D/g, "")).toBe("2000");
  });
});

it("names a stored read failure instead of spinning or inventing figures", async () => {
  installDispatch({
    reportFailure: true,
    report: (request) =>
      storedReport(
        "kimi",
        "account",
        request.from as string,
        request.to as string,
      ),
  });

  render(createElement(StoredRangePanel, { kind: "kimi", source: "account" }));

  expect(await screen.findByTestId("stats-stored-unavailable")).toBeTruthy();
});

it("deletes stored history from Settings only after confirmation", async () => {
  installDispatch({
    report: (request) =>
      storedReport(
        "zai",
        "account",
        request.from as string,
        request.to as string,
      ),
  });

  render(createElement(StoredHistoryPanel));
  fireEvent.click(
    await screen.findByTestId("settings-delete-stored-history"),
  );
  fireEvent.click(
    await screen.findByTestId("settings-delete-stored-confirm"),
  );

  expect(await screen.findByTestId("stored-history-deleted")).toBeTruthy();
  expect(
    storedRequests.some((request) => request.type === "clearStoredStats"),
  ).toBe(true);
});

it("renders no-data tooltip rows as not reported, never as zero", () => {
  render(storedTokenText(null));
  expect(screen.getByText("Not reported")).toBeTruthy();
  cleanup();
  render(storedRollingText(undefined));
  expect(screen.getByText("Not reported")).toBeTruthy();
});

it("asks the database for the new range when a preset changes", async () => {
  installDispatch({
    report: (request) =>
      storedReport(
        "minimax",
        "local",
        request.from as string,
        request.to as string,
      ),
  });

  render(
    createElement(StoredRangePanel, { kind: "minimax", source: "local" }),
  );
  await screen.findByTestId("stats-stored-tokens");
  const countBefore = storedRequests.length;

  fireEvent.click(screen.getByTestId("stats-stored-preset-7d"));

  await waitFor(() => {
    expect(storedRequests.length).toBeGreaterThan(countBefore);
  });
  const asked = storedRequests[storedRequests.length - 1];
  const expected = presetRange("7d", today());
  expect(asked?.provider).toBe("minimax");
  expect(asked?.source).toBe("local");
  expect(asked?.from).toBe(expected.from);
  expect(asked?.to).toBe(expected.to);
});

it("renders unreported counters as not reported, never as zero", async () => {
  installDispatch({
    report: (request) =>
      storedReport(
        "kimi",
        "local",
        request.from as string,
        request.to as string,
      ),
  });

  render(createElement(StoredRangePanel, { kind: "kimi", source: "local" }));

  await screen.findByTestId("stats-stored-tokens");
  expect(screen.getByTestId("stats-stored-requests").textContent).toBe(
    "Not reported",
  );
  expect(screen.getByTestId("stats-stored-sessions").textContent).toBe(
    "Not reported",
  );
});

it("says no stored history yet instead of inventing an empty range", async () => {
  installDispatch({
    report: () => emptyReport("antigravity", "local"),
  });

  render(
    createElement(StoredRangePanel, {
      kind: "antigravity",
      source: "local",
    }),
  );

  expect(
    (await screen.findByTestId("stats-stored-coverage")).textContent,
  ).toContain("No stored history yet");
  expect(screen.getByTestId("stats-stored-tokens").textContent).toBe(
    "Not reported",
  );
  expect(screen.getByTestId("stats-stored-no-days")).toBeTruthy();
});
