/**
 * The TUI's state store: what the screens render, and how it loads.
 *
 * Deliberately plain TypeScript (no framework, no atoms): the terminal app's
 * state is a handful of protocol reads refreshed on demand, and a tiny
 * observable store keeps that auditable. The Effect side of the desktop
 * architecture lives where it is portable — the schemas and typed errors the
 * shared protocol module exports — and this store consumes them through the
 * same session the CLI uses.
 */

import type { CliRenderer } from "@bettertui/core";

import type * as Ipc from "~/lib/ipc";

import { providerLine } from "./lines";

/** Every screen the terminal app shows, in shortcut order. */
export const ROUTES = ["home", "stats", "processes", "automation", "settings"] as const;
export type Route = (typeof ROUTES)[number];

export const ROUTE_LABELS: Record<Route, string> = {
  home: "Usage",
  stats: "Stats",
  processes: "Processes",
  automation: "Automation",
  settings: "Settings",
};

/** Route from a 1-based number, or null. */
export function routeForNumber(index: number): Route | null {
  return (ROUTES[index - 1] ?? null);
}

/**
 * What the store needs from a connection: one typed call. A structural type
 * so tests can inject a fake without building a real session.
 */
export interface ProtocolTransport {
  call<T extends Ipc.AppResponse>(request: Ipc.AppRequest): Promise<T>;
}

/** What the screens read. Every field starts unknown and fills in. */
export interface AppState {
  route: Route;
  loading: boolean;
  status: "connecting" | "connected" | "offline";
  statusDetail: string;
  errorMessage: string | null;
  appVersion: string;
  usage: readonly Ipc.UsageSnapshot[];
  cliTools: readonly Ipc.CliToolStatus[];
  subscriptions: readonly Ipc.CodingSubscription[];
  automation: readonly Ipc.AutomationState[];
  kickoff: Ipc.KickoffOverview | null;
  processes: Ipc.ProcessInsights | null;
  onboarding: Ipc.OnboardingProgress | null;
  appInfo: Ipc.AppInfo | null;
}

export function initialState(): AppState {
  return {
    route: "home",
    loading: true,
    status: "connecting",
    statusDetail: "",
    errorMessage: null,
    appVersion: "",
    usage: [],
    cliTools: [],
    subscriptions: [],
    automation: [],
    kickoff: null,
    processes: null,
    onboarding: null,
    appInfo: null,
  };
}

/** The store: state plus its subscribers, refreshed through the session. */
export class AppStore {
  private readonly listeners = new Set<() => void>();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  state: AppState = initialState();

  constructor(
    private readonly session: ProtocolTransport,
    private readonly renderer: CliRenderer,
  ) {}

  /** Subscribes to state changes; returns the unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(): void {
    if (this.disposed) return;
    for (const listener of this.listeners) listener();
    this.renderer.requestRender();
  }

  private patch(partial: Partial<AppState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...partial };
    this.publish();
  }

  /** First load: connection, identity, and the Home screen's reads. */
  async initialLoad(): Promise<void> {
    try {
      const [usage, info] = await Promise.all([
        this.session.call<Ipc.AppResponse & { type: "usage"; snapshots: Ipc.UsageSnapshot[] }>({
          type: "readUsage",
        }),
        this.session.call<Ipc.AppResponse & { type: "appInfo"; info: Ipc.AppInfo }>({
          type: "appInfo",
        }),
      ]);
      this.patch({
        loading: false,
        status: "connected",
        appVersion: info.info.appVersion,
        appInfo: info.info,
        usage: usage.snapshots,
      });
      // Supporting reads stay whatever they were; the screens say stale.
      // Their rejections must not surface after a quit either.
      this.refreshSupporting().catch(() => {});
    } catch (error) {
      this.patch({
        loading: false,
        status: "offline",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The non-Home reads, loaded once in the background. */
  async refreshSupporting(): Promise<void> {
    try {
      const [detections, subscriptions] = await Promise.all([
        this.session.call<Ipc.AppResponse & { type: "cliDetections"; tools: Ipc.CliToolStatus[] }>({
          type: "cliDetection",
        }),
        this.session.call<
          Ipc.AppResponse & { type: "openCodeSubscriptions"; subscriptions: Ipc.CodingSubscription[] }
        >({ type: "openCodeSubscriptions" }),
      ]);
      this.patch({ cliTools: detections.tools, subscriptions: subscriptions.subscriptions });
    } catch {
      // Supporting reads stay whatever they were; the screens say stale.
    }
  }

  /** The Home screen's reads. */
  async refreshUsage(): Promise<void> {
    if (this.state.status !== "connected") return;
    try {
      const usage = await this.session.call<
        Ipc.AppResponse & { type: "usage"; snapshots: Ipc.UsageSnapshot[] }
      >({ type: "readUsage" });
      this.patch({ usage: usage.snapshots, errorMessage: null });
    } catch (error) {
      this.patch({
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The Stats screen's per-provider account activity. */
  async loadStats(provider: Ipc.ProviderKind): Promise<Ipc.AccountUsage | null> {
    try {
      const response = await this.session.call<
        Ipc.AppResponse & { type: "accountUsage"; usage: Ipc.AccountUsage }
      >({ type: "readAccountUsage", provider });
      this.statsByProvider[provider] = response.usage;
      return response.usage;
    } catch {
      return null;
    }
  }

  /** Account activity already read, for screens that must not re-fetch. */
  statsByProvider: Partial<Record<Ipc.ProviderKind, Ipc.AccountUsage>> = {};

  /** Loads onboarding progress for the Settings screen. */
  async loadOnboarding(): Promise<void> {
    try {
      const response = await this.session.call<
        Ipc.AppResponse & { type: "onboarding"; progress: Ipc.OnboardingProgress }
      >({ type: "onboardingProgress" });
      this.patch({ onboarding: response.progress });
    } catch {
      // The screen reports "unknown" rather than a guessed state.
    }
  }

  /** Marks the first-run flow done (or dismissed) from the terminal. */
  async setOnboarding(step: Ipc.OnboardingStep, dismissed: boolean): Promise<void> {
    const response = await this.session.call<
      Ipc.AppResponse & { type: "onboarding"; progress: Ipc.OnboardingProgress }
    >({ type: "setOnboardingStep", step, dismissed });
    this.patch({ onboarding: response.progress });
  }

  /** The Processes screen's read-only report. */
  async loadProcesses(): Promise<void> {
    try {
      const response = await this.session.call<
        Ipc.AppResponse & { type: "processInsights"; insights: Ipc.ProcessInsights }
      >({ type: "processInsights" });
      this.patch({ processes: response.insights });
    } catch (error) {
      this.patch({
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The Automation screen's monitors and kickoff state. */
  async loadAutomation(): Promise<void> {
    try {
      const [monitors, kickoff] = await Promise.all([
        this.session.call<Ipc.AppResponse & { type: "automation"; monitors: Ipc.AutomationState[] }>({
          type: "automationState",
        }),
        this.session.call<Ipc.AppResponse & { type: "kickoff"; state: Ipc.KickoffOverview }>({
          type: "kickoffState",
        }),
      ]);
      this.patch({ automation: monitors.monitors, kickoff: kickoff.state });
    } catch (error) {
      this.patch({
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Starts or stops one rollover monitor; re-reads the screen's state. */
  async setMonitor(kind: Ipc.ProviderKind, enabled: boolean): Promise<void> {
    await this.session.call<Ipc.AppResponse & { type: "automation"; monitors: Ipc.AutomationState[] }>(
      enabled ? { type: "startAutomation", kind } : { type: "stopAutomation", kind },
    );
    await this.loadAutomation();
  }

  /** Switches routes and loads the route's data on first arrival. */
  async navigate(route: Route): Promise<void> {
    this.patch({ route, errorMessage: null });
    if (route === "processes" && this.state.processes === null) {
      await this.loadProcesses();
    }
    if (route === "automation" && this.state.kickoff === null) {
      await this.loadAutomation();
    }
    if (route === "stats" && this.statsByProviderReady() === false) {
      await this.loadStats("codex");
      this.patch({ route });
    }
    if (route === "settings" && this.state.onboarding === null) {
      await this.loadOnboarding();
    }
  }

  /** Whether at least one provider's account activity has been read. */
  private statsByProviderReady(): boolean {
    return Object.keys(this.statsByProvider).length > 0;
  }

  /** The provider whose stats the Stats screen shows, if any can be read. */
  statsProvider(): Ipc.ProviderKind {
    const withReader = this.state.usage.find(
      (snapshot) => snapshot.freshness !== "unavailable",
    );
    return (withReader?.provider ?? "codex") as Ipc.ProviderKind;
  }

  /** The provider rows the Home screen renders. */
  providerLines(): ReturnType<typeof providerLine>[] {
    return this.state.usage.map((snapshot) => providerLine(snapshot));
  }

  /** Starts the idle auto-refresh and the display clock. */
  startAutoRefresh(intervalMs = 30_000): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setInterval(() => {
      if (this.state.status === "connected") {
        this.refreshUsage().catch(() => {});
      } else {
        // Offline and loading states still tick: the screen must not go
        // silent, or a terminal harness (and a human) cannot tell a live
        // app from a frozen one.
        this.publish();
      }
    }, intervalMs);
  }

  stopAutoRefresh(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  /** Releases timers; further loads become no-ops. */
  dispose(): void {
    this.disposed = true;
    this.stopAutoRefresh();
    this.listeners.clear();
  }
}
