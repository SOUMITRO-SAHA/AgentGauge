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
  private readonly actions: readonly PaletteAction[];
  private bodyChildren: Box[] = [];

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
    void this.store.initialLoad();
    this.store.startAutoRefresh();

    this.tabs.on(TabSelectEvents.SELECTION_CHANGED, (index: unknown) => {
      const route = ROUTES[Number(index)] ?? null;
      if (route && route !== this.store.state.route) {
        void this.store.navigate(route);
      }
    });

    this.actions = [
      ...ROUTES.map((route) => ({
        id: `go-${route}`,
        label: `Go to ${ROUTE_LABELS[route]}`,
        hint: `Switch to the ${ROUTE_LABELS[route]} screen`,
        run: () => void this.selectRoute(route),
      })),
      {
        id: "refresh",
        label: "Refresh usage",
        hint: "Re-read every provider now",
        run: () => void this.store.refreshUsage(),
      },
      {
        id: "refresh-processes",
        label: "Refresh processes",
        hint: "Re-read the process report",
        run: () => void this.store.loadProcesses(),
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

    // One global dispatcher, in priority order: palette, then app keys.
    this.renderer.keyHandler.on("keypress", (key) => {
      if (key.name === "p" && key.ctrl) {
        key.preventDefault();
        key.stopPropagation();
        this.openPalette();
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
        void this.store.refreshUsage();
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
          void this.selectRoute(route);
        }
      }
    });
  }

  /** Launches the app: renderer, session, loop. */
  static async run(
    options: { session?: Session } = {},
  ): Promise<number> {
    const renderer = await createAppRenderer();
    return await new Promise<number>((resolve) => {
      const session = options.session ?? new Session();
      const app = new TerminalApp(renderer, session, (code) => {
        app.dispose();
        resolve(code);
      });
      renderer.start();
    });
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
    add(
      new Text(this.renderer, {
        content: "Account activity is read per provider — use the CLI for the full tables:\n  agentgauge stats --provider codex",
        fg: tone("muted"),
        wrapMode: "word",
        flexGrow: 1,
      }),
    );
    for (const tool of this.store.state.cliTools) {
      add(
        new Text(this.renderer, {
          content: `${tool.displayName}: ${tool.installed ? `installed${tool.version ? ` ${tool.version}` : ""}` : "not installed"}`,
          fg: tool.installed ? tone("ok") : tone("muted"),
          height: 1,
          flexShrink: 0,
        }),
      );
    }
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
          content: "Manage kickoffs from the desktop app's Automation screen; this terminal view is read-only.",
          fg: tone("muted"),
          wrapMode: "word",
          height: 2,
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
  }

  private async selectRoute(route: Route): Promise<void> {
    await this.store.navigate(route);
  }

  private openPalette(): void {
    if (this.palette) return;
    this.palette = CommandPalette.open(this.renderer, this.actions, () => {
      this.palette = null;
      this.footer.content = BASE_HINTS;
      this.renderer.requestRender();
    });
    this.footer.content = "type to search · enter run · esc close";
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
