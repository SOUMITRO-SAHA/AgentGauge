import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestRendererSync } from "@bettertui/core";

import type * as Ipc from "~/lib/ipc";

import { AppStore, initialState, routeForNumber, ROUTES } from "./store";

const usageResponse = (): Ipc.AppResponse => ({
  type: "usage",
  snapshots: [
    {
      provider: "codex",
      freshness: "live",
      fetchedAt: 1,
      source: "app-server",
      reason: null,
      plan: "pro",
      permission: "allowed",
      windows: [],
      fiveHour: {
        label: "5 hours",
        usedPercent: 42,
        durationMins: 300,
        resetsAt: null,
        remainingPercent: 58,
      },
      weekly: null,
    },
  ],
});

const infoResponse = (): Ipc.AppResponse => ({
  type: "appInfo",
  info: {
    appVersion: "0.3.0",
    os: "windows",
    arch: "x86_64",
    osVersion: null,
    diagnostics: "diag",
    links: {
      repository: "https://github.com/SOUMITRO-SAHA/AgentGauge",
      releases: "",
      bugReport: "",
      featureRequest: "",
      funding: [],
    },
  },
});

/** A transport whose answers (or failures) the test pins. */
function fakeTransport(
  handlers: Record<string, (request: Ipc.AppRequest) => Ipc.AppResponse | Promise<Ipc.AppResponse>>,
  onCall?: (request: Ipc.AppRequest) => void,
) {
  return {
    async call<T extends Ipc.AppResponse>(request: Ipc.AppRequest): Promise<T> {
      onCall?.(request);
      const handler = handlers[request.type];
      if (!handler) {
        throw new Error(`no fixture for ${request.type}`);
      }
      return (await handler(request)) as T;
    },
  };
}

describe("AppStore", () => {
  const setup = () => {
    const test = createTestRendererSync({ width: 40, height: 12 });
    return { ...test, cleanupStore: () => {} };
  };

  let cleanup: () => void;

  beforeEach(() => {
    cleanup = () => {};
  });

  afterEach(() => {
    cleanup();
  });

  it("initial load fills usage and identity, and marks the session connected", async () => {
    const test = setup();
    cleanup = test.cleanup;
    const transport = fakeTransport({
      readUsage: usageResponse,
      appInfo: infoResponse,
      cliDetection: () => ({ type: "cliDetections", tools: [] }),
      openCodeSubscriptions: () => ({ type: "openCodeSubscriptions", subscriptions: [] }),
    });
    const store = new AppStore(transport, test.renderer);
    const unsub = store.subscribe(() => {});
    await store.initialLoad();
    expect(store.state.status).toBe("connected");
    expect(store.state.appVersion).toBe("0.3.0");
    expect(store.state.usage).toHaveLength(1);
    expect(store.state.usage[0]?.provider).toBe("codex");
    unsub();
    store.dispose();
  });

  it("a failing first read lands the app offline with the reason visible", async () => {
    const test = setup();
    cleanup = test.cleanup;
    const transport = fakeTransport({
      readUsage: () => {
        throw new Error("the service stopped");
      },
    });
    const store = new AppStore(transport, test.renderer);
    await store.initialLoad();
    expect(store.state.status).toBe("offline");
    expect(store.state.errorMessage).toContain("the service stopped");
    store.dispose();
  });

  it("a failed refresh keeps the last good readings", async () => {
    const test = setup();
    cleanup = test.cleanup;
    let fail = false;
    const transport = fakeTransport({
      readUsage: () => {
        if (fail) throw new Error("reader failed");
        return usageResponse();
      },
      appInfo: infoResponse,
      cliDetection: () => ({ type: "cliDetections", tools: [] }),
      openCodeSubscriptions: () => ({ type: "openCodeSubscriptions", subscriptions: [] }),
    });
    const store = new AppStore(transport, test.renderer);
    await store.initialLoad();
    expect(store.state.usage).toHaveLength(1);
    fail = true;
    await store.refreshUsage();
    expect(store.state.usage).toHaveLength(1);
    expect(store.state.errorMessage).toContain("reader failed");
    store.dispose();
  });

  it("navigating to processes loads its read exactly once per visit", async () => {
    const test = setup();
    cleanup = test.cleanup;
    let processCalls = 0;
    const transport = fakeTransport({
      readUsage: usageResponse,
      appInfo: infoResponse,
      cliDetection: () => ({ type: "cliDetections", tools: [] }),
      openCodeSubscriptions: () => ({ type: "openCodeSubscriptions", subscriptions: [] }),
      processInsights: () => {
        processCalls += 1;
        return { type: "processInsights", insights: { fetchedAt: 1, groups: [] } };
      },
    });
    const store = new AppStore(transport, test.renderer);
    await store.navigate("processes");
    await store.navigate("home");
    await store.navigate("processes");
    expect(processCalls).toBe(1);
    expect(store.state.processes).toEqual({ fetchedAt: 1, groups: [] });
    store.dispose();
  });

  it("onboarding loads on the settings route and persists an explicit finish", async () => {
    const test = setup();
    cleanup = test.cleanup;
    let saved: Ipc.AppRequest | null = null;
    const transport = fakeTransport({
      readUsage: usageResponse,
      appInfo: infoResponse,
      cliDetection: () => ({ type: "cliDetections", tools: [] }),
      openCodeSubscriptions: () => ({ type: "openCodeSubscriptions", subscriptions: [] }),
      onboardingProgress: () => ({
        type: "onboarding",
        progress: { step: "welcome", dismissed: false, index: 0, total: 5, visible: true },
      }),
      setOnboardingStep: (request) => {
        saved = request;
        return {
          type: "onboarding",
          progress: { step: "done", dismissed: false, index: 4, total: 5, visible: false },
        };
      },
    });
    const store = new AppStore(transport, test.renderer);
    await store.navigate("settings");
    expect(store.state.onboarding?.visible).toBe(true);
    await store.setOnboarding("done", false);
    expect(saved).toEqual({ type: "setOnboardingStep", step: "done", dismissed: false });
    expect(store.state.onboarding?.visible).toBe(false);
    store.dispose();
  });

  it("stats reads are cached per provider, so revisits do not re-fetch", async () => {
    const test = setup();
    cleanup = test.cleanup;
    let statsCalls = 0;
    const transport = fakeTransport({
      readAccountUsage: () => {
        statsCalls += 1;
        return {
          type: "accountUsage",
          usage: {
            fetchedAt: 1,
            summary: { totalTokens: 5, peakDailyTokens: null, longestRunningTurnSec: null, currentStreakDays: 1, longestStreakDays: 2, totalRequests: null },
            dailyUsageBuckets: [],
            models: [],
            cacheStats: null,
            local: null,
            windowDays: null,
          },
        };
      },
    });
    const store = new AppStore(transport, test.renderer);
    const first = await store.loadStats("codex");
    const second = await store.loadStats("codex");
    expect(statsCalls).toBe(2);
    expect(second).toEqual(first);
    expect(store.statsByProvider.codex?.summary.totalTokens).toBe(5);
    store.dispose();
  });

  it("routes map from their 1-based numbers", () => {
    expect(routeForNumber(1)).toBe("home");
    expect(routeForNumber(5)).toBe("settings");
    expect(routeForNumber(6)).toBeNull();
    expect(routeForNumber(0)).toBeNull();
    expect(ROUTES).toEqual(["home", "stats", "processes", "automation", "settings"]);
  });

  it("a fresh store starts loading and unconnected", () => {
    const state = initialState();
    expect(state.status).toBe("connecting");
    expect(state.loading).toBe(true);
    expect(state.usage).toHaveLength(0);
  });
});
