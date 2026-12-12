/**
 * The interactive terminal application: one screen, five routes, keyboard
 * first.
 *
 * Layout mirrors the desktop shell: a header with connection status, a tab
 * row for the routes (Usage, Stats, Processes, Automation, Settings), the
 * route's body, and a footer of key hints. Global keys never depend on
 * focus: 1–5 switch routes, Ctrl+P opens the command palette, r refreshes,
 * ? explains the keys, q quits. Quota-spending actions live on their screens
 * behind confirmation dialogs; nothing in this app sends a prompt on a timer
 * the user did not opt into.
 */

import {
  Box,
  TabSelect,
  TabSelectEvents,
  Text,
  createCliRenderer,
  type CliRenderer,
} from "@bettertui/core";

import { Session } from "../ipc/session";
import { theme, setTheme, tone } from "./theme";
import { AppStore, ROUTES, ROUTE_LABELS, routeForNumber, type Route } from "./store";
import { CommandPalette, type PaletteAction } from "./palette";
import { ConfirmOverlay } from "./confirm";
import { providerLabel } from "./lines";
import { providerRow } from "./widgets";

/** Footer hints, rewritten whenever an overlay changes what keys mean. */
const BASE_HINTS = "1-5 routes · Ctrl+P palette · r refresh · ? help · q quit";

/** Builds the renderer. Split out so tests can drive the same assembly. */
export async function createAppRenderer(): Promise<CliRenderer> {
  return await createCliRenderer({
    exitOnCtrlC: true,
    targetFps: 30,
    useMouse: true,
    backgroundColor: theme().background,
  });
}

/** The running application. */
export class TerminalApp {
  private readonly store: AppStore;
  private readonly tabs: TabSelect;
  private readonly headerStatus: Text;
  private readonly footer: Text;
  private readonly body: Box;
  private palette: CommandPalette | null = null;
  private confirm: ConfirmOverlay | null = null;
  private bodyChildren: Box[] = [];
  private disposed = false;

  private constructor(
    private readonly renderer: CliRenderer,
    private readonly session: Session,
    private readonly onFinish: (code: number) => void,
  ) {
    const tokens = theme();
    const root = new Box(renderer, {
      flexDirection: "column",
      width: "100%",
      height: "100%",
      backgroundColor: tokens.background,
    });

    const header = new Box(renderer, {
      flexDirection: "row",
      height: 1,
      flexShrink: 0,
      gap: 2,
    });
    header.add(
      new Text(renderer, {
        content: "AgentGauge",
        fg: tokens.primary,
        height: 1,
        flexShrink: 0,
      }),
    );
    this.headerStatus = new Text(renderer, {
      content: "connecting…",
      fg: tokens.textMuted,
      height: 1,
      flexGrow: 1,
    });
    header.add(this.headerStatus);
    root.add(header);

    this.tabs = new TabSelect(renderer, {
      options: ROUTES.map((route) => ({ name: ROUTE_LABELS[route], value: route })),
      selectedIndex: 0,
      height: 1,
      flexShrink: 0,
    });
    root.add(this.tabs);

    this.body = new Box(renderer, {
      flexDirection: "column",
      flexGrow: 1,
      flexShrink: 1,
      overflow: "hidden",
    });
    root.add(this.body);

    this.footer = new Text(renderer, {
      content: BASE_HINTS,
      fg: tokens.textMuted,
      height: 1,
      flexShrink: 0,
    });
    root.add(this.footer);
    renderer.root.add(root);

    this.store = new AppStore(this.session, renderer);
    this.store.subscribe(() => this.onState());
    this.settle(this.store.initialLoad());
    this.store.startAutoRefresh();

    // Every fire-and-forget load ends with a swallowed rejection: quitting
    // closes the session, and an in-flight load must not become an
    // unhandled rejection that flips the exit code to 1 after a clean quit.

    this.tabs.on(TabSelectEvents.SELECTION_CHANGED, (index: unknown) => {
      const route = ROUTES[Number(index)] ?? null;
      if (route && route !== this.store.state.route) {
        this.settle(this.store.navigate(route));
      }
    });

    // One global dispatcher, in priority order: palette, then app keys.
    this.renderer.keyHandler.on("keypress", (key) => {
      if (this.disposed) return;
      if (key.name === "p" && key.ctrl) {
        key.preventDefault();
        key.stopPropagation();
        this.openPalette();
        return;
      }
      if (this.confirm && this.confirm.handleKey(key.name)) {
        key.preventDefault();
        key.stopPropagation();
        return;
      }
      if (this.palette && this.palette.handleKey(key.name)) {
        key.preventDefault();
        key.stopPropagation();
        return;
      }
      if (key.name === "q" && !key.ctrl) {
        this.finish(0);
        return;
      }
      if (key.name === "r" && !key.ctrl) {
        this.settle(this.store.refreshUsage());
        return;
      }
      if (key.name === "?" || (key.name === "/" && key.shift)) {
        this.showHelp();
        return;
      }
      if (key.name === "t" && key.ctrl) {
        key.preventDefault();
        this.toggleTheme();
        return;
      }
      const numeric = Number(key.name);
      if (!key.ctrl && !key.alt && !key.meta && Number.isInteger(numeric) && numeric >= 1 && numeric <= ROUTES.length) {
        const route = routeForNumber(numeric);
        if (route) {
          key.preventDefault();
          this.settle(this.selectRoute(route));
        }
      }
    });
  }

  /** Launches the app: renderer, session, loop. */
  static async run(
    options: { session?: Session } = {},
  ): Promise<number> {
    const renderer = await createAppRenderer();
    const session = options.session ?? new Session();
    let app: TerminalApp | null = null;
    // Once the app has finished, anything thrown is teardown noise: an
    // in-flight frame callback hitting a stopped engine, a load racing the
    // closed session. It is logged, not fatal — the exit code the user
    // earned by quitting cleanly must survive.
    const teardownGuard = (error: unknown): void => {
      process.stderr.write(
        `agentgauge: teardown noise: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      );
    };
    process.on("uncaughtException", teardownGuard);
    process.on("unhandledRejection", teardownGuard);
    const code = await new Promise<number>((resolve) => {
      app = new TerminalApp(renderer, session, (finished) => resolve(finished));
      renderer.start();
    });
    // Cleanup runs after the code is already in hand: a throw during teardown
    // (an engine already gone, a socket already closed) must not turn a
    // clean quit into exit code 1.
    try {
      const finished = app as TerminalApp | null;
      finished?.dispose();
      renderer.stop();
      renderer.destroy();
    } catch (error) {
      process.stderr.write(
        `agentgauge: cleanup warning: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    // The teardown guards stay installed until the process ends: a promise
    // that rejects after cleanup (a load racing the closed session) would
    // otherwise be fatal after the user already quit cleanly. They are
    // scoped to the interactive path only.
    return code;
  }

  private onState(): void {
    const tokens = theme();
    const status = this.store.state.status;
    const word =
      status === "connected" ? "● Service connected" : status === "connecting" ? "○ Connecting…" : "✕ Offline";
    const tone_ = status === "connected" ? "ok" : status === "connecting" ? "muted" : "error";
    this.headerStatus.content = `${word}${this.store.state.appVersion ? `  ·  v${this.store.state.appVersion}` : ""}${this.store.state.errorMessage ? `  ·  ${this.store.state.errorMessage}` : ""}`;
    this.headerStatus.fg = tone(tone_ as "ok" | "muted" | "error");
    this.tabs.selectedIndex = ROUTES.indexOf(this.store.state.route);
    this.renderBody();
    this.footer.content = this.palette ? "type to search · enter run · esc close" : BASE_HINTS;
    this.footer.fg = tokens.textMuted;
  }

  /** Rebuilds the body for the current route and state. */
  private renderBody(): void {
    if (this.disposed) return;
    const state = this.store.state;
    for (const child of this.bodyChildren) {
      this.body.remove(child);
      child.destroyRecursively();
    }
    this.bodyChildren = [];
    const add = (widget: Box): void => {
      this.body.add(widget);
      this.bodyChildren.push(widget);
    };
    if (state.status === "offline") {
      add(
        new Text(this.renderer, {
          content: `Cannot reach the AgentGauge service.\n${state.errorMessage ?? ""}\n\nStart the desktop app once, or run \`agentgauge serve\`, then press r to retry.`,
          fg: tone("error"),
          wrapMode: "word",
          flexGrow: 1,
        }),
      );
      return;
    }
    if (state.loading) {
      add(
        new Text(this.renderer, { content: "Loading provider readings…", fg: tone("muted"), flexGrow: 1 }),
      );
      return;
    }
    switch (state.route) {
      case "home":
        this.renderHome(add);
        break;
      case "stats":
        this.renderStats(add);
        break;
      case "processes":
        this.renderProcesses(add);
        break;
      case "automation":
        this.renderAutomation(add);
        break;
      case "settings":
        this.renderSettings(add);
        break;
    }
  }

  private renderHome(add: (widget: Box) => void): void {
    const lines = this.store.providerLines();
    if (lines.length === 0) {
      add(
        new Text(this.renderer, {
          content: "No provider readings yet. Press r to refresh.",
          fg: tone("muted"),
          flexGrow: 1,
        }),
      );
      return;
    }
    for (const line of lines) {
      add(providerRow(this.renderer, line));
    }
  }

  private renderStats(add: (widget: Box) => void): void {
    const provider = this.store.statsProvider();
    const usage = this.store.statsByProvider[provider];
    if (!usage) {
      add(
        new Text(this.renderer, {
          content: `Reading ${providerLabel(String(provider))} account activity…`,
          fg: tone("muted"),
          flexGrow: 1,
        }),
      );
      return;
    }
    const tokens = theme();
    add(
      new Text(this.renderer, {
        content: `${providerLabel(String(provider))} account activity`,
        fg: tokens.text,
        height: 1,
        flexShrink: 0,
      }),
    );
    const summary = usage.summary;
    const facts: [string, string][] = [
      ["tokens", summary.totalTokens === null ? "unknown" : String(summary.totalTokens)],
      ["requests", summary.totalRequests === null ? "unknown" : String(summary.totalRequests)],
      [
        "current streak",
        summary.currentStreakDays === null ? "unknown" : `${summary.currentStreakDays} day(s)`,
      ],
      [
        "longest streak",
        summary.longestStreakDays === null ? "unknown" : `${summary.longestStreakDays} day(s)`,
      ],
    ];
    for (const [name, value] of facts) {
      add(
        new Text(this.renderer, {
          content: `  ${name.padEnd(15)} ${value}`,
          fg: tone("muted"),
          height: 1,
          flexShrink: 0,
        }),
      );
    }
    const days = usage.dailyUsageBuckets.slice(-14).filter((bucket) => bucket.tokens !== null);
    if (days.length > 0) {
      const peak = Math.max(...days.map((bucket) => bucket.tokens ?? 0), 1);
      add(
        new Text(this.renderer, {
          content: "  recent daily tokens (last two weeks):",
          fg: tokens.text,
          height: 1,
          flexShrink: 0,
        }),
      );
      for (const bucket of days) {
        const tokens_ = bucket.tokens ?? 0;
        const filled = Math.max(tokens_ > 0 ? 1 : 0, Math.round((tokens_ / peak) * 30));
        add(
          new Text(this.renderer, {
            content: `  ${bucket.startDate}  ${"▰".repeat(filled)}${"▱".repeat(Math.max(0, 30 - filled))} ${tokens_}`,
            fg: tone("muted"),
            height: 1,
            flexShrink: 0,
          }),
        );
      }
    }
    if (usage.models.length > 0) {
      add(
        new Text(this.renderer, {
          content: "  models:",
          fg: tokens.text,
          height: 1,
          flexShrink: 0,
        }),
      );
      for (const model of usage.models.slice(0, 6)) {
        add(
          new Text(this.renderer, {
            content: `    ${model.displayName.padEnd(24)} ${model.tokens} tokens`,
            fg: tone("muted"),
            height: 1,
            flexShrink: 0,
          }),
        );
      }
    }
    add(
      new Text(this.renderer, {
        content: "Full tables: agentgauge stats --provider " + String(provider),
        fg: tone("muted"),
        height: 1,
        flexShrink: 0,
      }),
    );
  }

  private renderProcesses(add: (widget: Box) => void): void {
    const report = this.store.state.processes;
    if (!report) {
      add(
        new Text(this.renderer, { content: "Reading processes…", fg: tone("muted"), flexGrow: 1 }),
      );
      return;
    }
    add(
      new Text(this.renderer, {
        content: `Read at ${new Date(report.fetchedAt).toLocaleString()} — read-only`,
        fg: tone("muted"),
        height: 1,
        flexShrink: 0,
      }),
    );
    for (const group of report.groups) {
      const cpu = group.totalCpuUsage === null ? "?" : `${group.totalCpuUsage.toFixed(1)}%`;
      const memory = `${(group.totalMemoryBytes / 1024 / 1024).toFixed(0)} MiB`;
      add(
        new Text(this.renderer, {
          content: `${group.displayName}  —  ${group.processes.length} process(es), cpu ${cpu}, memory ${memory}`,
          fg: theme().text,
          height: 1,
          flexShrink: 0,
        }),
      );
      for (const process of group.processes) {
        const cpuPct = process.cpuUsage === null ? "?" : `${process.cpuUsage.toFixed(1)}%`;
        const mem =
          process.memoryBytes === null ? "?" : `${(process.memoryBytes / 1024 / 1024).toFixed(0)} MiB`;
        add(
          new Text(this.renderer, {
            content: `    pid ${String(process.pid).padEnd(7)} ${cpuPct.padStart(6)} cpu  ${mem.padStart(8)}  ${process.name}`,
            fg: tone("muted"),
            height: 1,
            flexShrink: 0,
          }),
        );
      }
    }
  }

  private renderAutomation(add: (widget: Box) => void): void {
    const state = this.store.state;
    if (state.automation.length === 0) {
      add(
        new Text(this.renderer, { content: "Reading automation state…", fg: tone("muted"), flexGrow: 1 }),
      );
      return;
    }
    add(
      new Text(this.renderer, {
        content: "Rollover monitors (send nothing; they watch reset windows)",
        fg: theme().text,
        height: 1,
        flexShrink: 0,
      }),
    );
    for (const monitor of state.automation) {
      add(
        new Text(this.renderer, {
          content: `  ${monitor.kind.padEnd(12)} ${monitor.running ? "running" : "stopped"}${monitor.rolledOver ? "  · rollover detected" : ""}`,
          fg: monitor.running ? tone("ok") : tone("muted"),
          height: 1,
          flexShrink: 0,
        }),
      );
    }
    const kickoff = state.kickoff;
    if (kickoff) {
      add(
        new Text(this.renderer, {
          content: "Scheduled kickoff (sends one prompt per window; opt-in only)",
          fg: theme().text,
          height: 1,
          flexShrink: 0,
        }),
      );
      for (const subscription of kickoff.subscriptions) {
        add(
          new Text(this.renderer, {
            content: `  ${subscription.kind.padEnd(12)} ${subscription.enabled ? `enabled — model ${subscription.effectiveModel}` : "disabled"}${subscription.nextKickAt ? `  · next ${new Date(subscription.nextKickAt).toLocaleTimeString()}` : ""}`,
            fg: subscription.enabled ? tone("warn") : tone("muted"),
            height: 1,
            flexShrink: 0,
          }),
        );
      }
      add(
        new Text(this.renderer, {
          content: "Toggle monitors from the command palette (Ctrl+P, search \"monitor\") — each asks before persisting. Kickoff opt-ins stay on the desktop's Automation screen: a scheduled prompt spends quota, and this build keeps that decision behind the GUI's model and effort pickers.",
          fg: tone("muted"),
          wrapMode: "word",
          height: 3,
          flexShrink: 0,
        }),
      );
    }
  }

  private renderSettings(add: (widget: Box) => void): void {
    const info = this.store.state.appInfo;
    const tokens = theme();
    if (info) {
      add(
        new Text(this.renderer, {
          content: `AgentGauge ${info.appVersion} · ${info.os}/${info.arch}${info.osVersion ? ` · ${info.osVersion}` : ""}`,
          fg: tokens.text,
          height: 1,
          flexShrink: 0,
        }),
      );
      add(
        new Text(this.renderer, {
          content: `Repository: ${info.links.repository}`,
          fg: tone("muted"),
          height: 1,
          flexShrink: 0,
        }),
      );
    }
    add(
      new Text(this.renderer, {
        content: "The macOS system widget is placed from the system's own widget gallery; its status lives in the desktop app's Settings screen.",
        fg: tone("muted"),
        wrapMode: "word",
        height: 2,
        flexShrink: 0,
      }),
    );
    const onboarding = this.store.state.onboarding;
    if (onboarding) {
      const position = `step ${onboarding.index + 1} of ${onboarding.total}`;
      const state_ = onboarding.dismissed
        ? "dismissed"
        : !onboarding.visible
          ? "completed"
          : "in progress";
      add(
        new Text(this.renderer, {
          content: `First-run flow: ${state_} (${position})`,
          fg: onboarding.visible ? tone("warn") : tone("muted"),
          height: 1,
          flexShrink: 0,
        }),
      );
      if (onboarding.visible) {
        add(
          new Text(this.renderer, {
            content: "Finish it from the command palette (Ctrl+P, search \"onboarding\").",
            fg: tone("muted"),
            height: 1,
            flexShrink: 0,
          }),
        );
      }
    }
  }

  private async selectRoute(route: Route): Promise<void> {
    await this.store.navigate(route);
  }

  private openPalette(): void {
    if (this.palette) return;
    this.palette = CommandPalette.open(this.renderer, this.paletteActions(), () => {
      this.palette = null;
      this.footer.content = BASE_HINTS;
      this.renderer.requestRender();
    });
    this.footer.content = "type to search · enter run · esc close";
    this.renderer.requestRender();
  }

  /**
   * The action registry, computed at open time so automation entries follow
   * the live monitor state. Navigation and reads are safe; anything that
   * persists a change goes through a confirmation overlay first.
   */
  private paletteActions(): readonly PaletteAction[] {
    const navigationAndReads: PaletteAction[] = [
      ...ROUTES.map((route) => ({
        id: `go-${route}`,
        label: `Go to ${ROUTE_LABELS[route]}`,
        hint: `Switch to the ${ROUTE_LABELS[route]} screen`,
        run: () => this.settle(this.selectRoute(route)),
      })),
      {
        id: "refresh",
        label: "Refresh usage",
        hint: "Re-read every provider now",
        run: () => this.settle(this.store.refreshUsage()),
      },
      {
        id: "refresh-processes",
        label: "Refresh processes",
        hint: "Re-read the process report",
        run: () => this.settle(this.store.loadProcesses()),
      },
      {
        id: "refresh-automation",
        label: "Refresh automation",
        hint: "Re-read monitors and kickoff state",
        run: () => this.settle(this.store.loadAutomation()),
      },
      {
        id: "theme",
        label: "Toggle theme",
        hint: "Switch between dark and light colours",
        run: () => this.toggleTheme(),
      },
      {
        id: "help",
        label: "Help",
        hint: "Show what every key does",
        run: () => this.showHelp(),
      },
      {
        id: "quit",
        label: "Quit",
        hint: "Leave the terminal app (the service keeps running)",
        run: () => this.finish(0),
      },
    ];

    const monitorActions: PaletteAction[] = this.store.state.automation.map(
      (monitor): PaletteAction => ({
        id: `monitor-${monitor.running ? "stop" : "start"}-${monitor.kind}`,
        label: `${monitor.running ? "Stop" : "Start"} the ${providerLabel(monitor.kind)} rollover monitor`,
        hint: monitor.running
          ? "Stops watching that reset window (persists)"
          : "Watches that reset window; sends nothing (persists)",
        run: () =>
          this.confirmThen(
            monitor.running
              ? `Stop the ${providerLabel(monitor.kind)} rollover monitor?`
              : `Start the ${providerLabel(monitor.kind)} rollover monitor?`,
            monitor.running
              ? "The monitor stops watching this provider's reset windows. Nothing was ever sent by watching."
              : "The monitor watches this provider's reset windows and persists the choice. It never sends a prompt.",
            () => this.settle(this.store.setMonitor(monitor.kind, !monitor.running)),
          ),
      }),
    );

    const onboarding = this.store.state.onboarding;
    const onboardingActions: PaletteAction[] =
      onboarding && onboarding.visible && !onboarding.dismissed
        ? [
            {
              id: "onboarding-finish",
              label: "Finish the first-run flow",
              hint: "Marks onboarding complete; the desktop flow stays available",
              run: () =>
                this.confirmThen(
                  "Finish the first-run flow?",
                  "Marks the onboarding progress as done so the app stops showing it. You can still reach every screen from here.",
                  () =>
                    this.settle(
                      this.store
                        .setOnboarding("done", false)
                        .then(() => this.store.loadOnboarding()),
                    ),
                ),
            },
            {
              id: "onboarding-dismiss",
              label: "Dismiss the first-run flow for now",
              hint: "Hides the flow without marking it complete",
              run: () =>
                this.confirmThen(
                  "Dismiss the first-run flow?",
                  "Hides the flow for this session; it may reappear on the desktop until completed.",
                  () =>
                    this.settle(
                      this.store
                        .setOnboarding("done", true)
                        .then(() => this.store.loadOnboarding()),
                    ),
                ),
            },
          ]
        : [];

    return [...navigationAndReads, ...monitorActions, ...onboardingActions];
  }

  /** Opens a confirmation overlay, then runs `action` only on yes. */
  /**
   * Swallows a fire-and-forget load's rejection: quitting closes the
   * session, and an in-flight load must not become an unhandled rejection
   * that flips the exit code to 1 after a clean quit.
   */
  private settle(promise: Promise<unknown>): void {
    promise.catch(() => {});
  }

  /** Opens a confirmation overlay, then runs `action` only on yes. */
  private confirmThen(title: string, detail: string, action: () => void): void {
    if (this.confirm) return;
    this.confirm = ConfirmOverlay.open(
      this.renderer,
      { title, detail },
      (confirmed) => {
        this.confirm = null;
        this.footer.content = BASE_HINTS;
        if (confirmed) action();
        this.renderer.requestRender();
      },
      () => {
        this.confirm = null;
        this.footer.content = BASE_HINTS;
        this.renderer.requestRender();
      },
    );
    this.footer.content = "↑↓ choose · enter confirm · esc no";
    this.renderer.requestRender();
  }

  private toggleTheme(): void {
    const next = setTheme(theme().name === "dark" ? "light" : "dark");
    this.renderer.setBackgroundColor(next.background);
    this.onState();
  }

  private showHelp(): void {
    this.renderer.write(
      "\nKeys: 1-5 routes · Ctrl+P command palette · r refresh · t Ctrl-theme · q quit. " +
        "Quota-spending actions are opt-in and confirmed on their screens.\n",
    );
  }

  private finish(code: number): void {
    this.disposed = true;
    this.onFinish(code);
  }

  private dispose(): void {
    this.store.dispose();
    this.session.close();
  }
}

/** Launches the interactive application. */
export async function runApp(): Promise<number> {
  return await TerminalApp.run();
}
