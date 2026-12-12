/**
 * The non-interactive CLI: predictable commands for humans, scripts, and AI
 * coding agents.
 *
 * Contract, in order of importance:
 * - An explicit command never launches the interactive interface.
 * - `--json` output is pure data on stdout: no ANSI escapes, no logs, stable
 *   field names mirroring the wire protocol. Missing, unsupported, and stale
 *   readings are preserved as such (`freshness`, `null`, `reason`) — never
 *   flattened into fake zeros.
 * - Exit codes: 0 answered, 1 a runtime failure, 2 a usage error.
 * - Diagnostics go to stderr, never stdout, so pipelines stay clean.
 */

import * as Ipc from "~/lib/ipc";

import { Session } from "./ipc/session";
import type { SessionOptions } from "./ipc/session";

/** The exit code the process should end with for a CLI run. */
export const EXIT_CODES = { ok: 0, failure: 1, usage: 2 } as const;

/** One parsed CLI invocation. */
export interface CliInvocation {
  command: string;
  args: string[];
  json: boolean;
  watch: boolean;
  provider?: string;
  days?: number;
  help: boolean;
  version: boolean;
}

/** The commands the CLI answers to. */
export const CLI_COMMANDS = [
  "status",
  "usage",
  "providers",
  "stats",
  "processes",
  "automation",
  "service",
  "doctor",
  "help",
  "version",
  "tui",
] as const;

/** Parses argv (without the executable name and script path). */
export function parseArgs(argv: readonly string[]): CliInvocation {
  const invocation: CliInvocation = {
    command: "",
    args: [],
    json: false,
    watch: false,
    help: false,
    version: false,
  };
  const consumeValue = (): string | undefined => {
    const value = argv[index + 1];
    if (value !== undefined) index += 1;
    return value;
  };
  let index = 0;
  while (index < argv.length) {
    const arg = argv[index];
    if (arg === "--json") {
      invocation.json = true;
    } else if (arg === "--watch") {
      invocation.watch = true;
    } else if (arg === "--help" || arg === "-h") {
      invocation.help = true;
    } else if (arg === "--version" || arg === "-V") {
      invocation.version = true;
    } else if (arg === "--provider" || arg === "-p") {
      const value = consumeValue();
      if (value === undefined) {
        invocation.args.push(`--provider requires a value`);
      } else {
        invocation.provider = value;
      }
    } else if (arg === "--days" || arg === "-d") {
      const value = consumeValue();
      const parsed = value === undefined ? Number.NaN : Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        invocation.args.push(`--days requires a positive number`);
      } else {
        invocation.days = parsed;
      }
    } else if (invocation.command === "") {
      // The first non-flag token names the command; flags may come before it
      // (`agentgauge --json status` is the same call as
      // `agentgauge status --json`).
      invocation.command = arg;
    } else {
      invocation.args.push(arg);
    }
    index += 1;
  }
  return invocation;
}

/** The CLI's own version, aligned with the app's package version. */
export const CLI_VERSION = "0.3.0";

/** The help text. Plain text; the renderer colourises nothing. */
export const HELP_TEXT = `AgentGauge terminal client and CLI

Usage:
  agentgauge                Launch the interactive terminal application (TTY).
  agentgauge tui            Launch the interactive terminal application.
  agentgauge <command> [flags]   Run one non-interactive command.

Commands:
  status                Service connection, app version, provider summary.
  usage                 Current quota windows for every provider.
  usage --provider NAME Restrict usage to one provider (codex, zai, minimax, kimi, antigravity).
  usage --watch         Refresh usage every 30 seconds until interrupted.
  providers list        Installed coding-agent CLIs and connected plans.
  stats                 Account activity for one provider (tokens, streaks, models).
  processes             Read-only process and storage insights.
  automation status     Rollover monitors and scheduled kickoff state.
  service status        Whether the shared IPC host is reachable.
  doctor                Environment checks for support and debugging.

Flags:
  --json                Machine-readable output on stdout.
  --provider, -p NAME   One provider, where a command supports it.
  --days, -d N          Range length where a command supports it.
  --watch               Poll until interrupted.
  --help, -h            This text.
  --version, -V         Version.

Environment:
  AGENTGAUGE_BIN        Path to the AgentGauge backend executable.
  AGENTGAUGE_IPC_ENDPOINT  Pin the local IPC endpoint (testing).
  AGENTGAUGE_IPC_DEV    Talk to a development (debug) backend.

JSON output is stable for tooling: fields mirror the wire protocol, missing
data stays null with a reason, and stdout never mixes diagnostics into it.
`;

/** What a command produced, and how the process should exit. */
export interface CliOutcome {
  readonly exitCode: number;
  /** Human-readable stdout (ignored in json mode). */
  readonly text?: string;
  /** Structured stdout in json mode. */
  readonly data?: unknown;
  /** Structured stderr detail when a command failed in json mode. */
  readonly error?: { kind: string; message: string };
  /** Present when the command wants to keep refreshing (`usage --watch`). */
  readonly watch?: {
    readonly intervalMs: number;
    readonly next: () => Promise<string>;
  };
}

/** Formats one usage snapshot's windows as human-readable lines. */
export function formatUsageSnapshot(snapshot: Ipc.UsageSnapshot): string[] {
  const lines: string[] = [];
  const label = providerLabel(snapshot.provider);
  if (snapshot.freshness === "unavailable") {
    lines.push(`${label}: unavailable${snapshot.reason ? ` — ${snapshot.reason}` : ""}`);
    return lines;
  }
  lines.push(`${label}: ${snapshot.freshness}`);
  for (const [name, window] of [
    ["5-hour", snapshot.fiveHour],
    ["weekly", snapshot.weekly],
  ] as const) {
    if (!window) continue;
    const used = percentUsed(window.usedPercent);
    const reset = window.resetsAt ? formatReset(window.resetsAt) : "reset unknown";
    lines.push(`  ${name.padEnd(7)} ${bar(used)} ${String(used).padStart(3)}% used, ${reset}`);
  }
  return lines;
}

/** A provider's display name. */
export function providerLabel(provider: string): string {
  switch (provider) {
    case "codex":
      return "Codex";
    case "zai":
      return "Z.AI Coding Plan";
    case "minimax":
      return "MiniMax Coding Plan";
    case "kimi":
      return "Kimi for Coding";
    case "antigravity":
      return "Antigravity";
    default:
      return provider;
  }
}

/** Clamps a percentage for display. */
export function percentUsed(usedPercent: number): number {
  return Math.max(0, Math.min(100, Math.round(usedPercent)));
}

/** A ten-cell progress bar. */
export function bar(percent: number): string {
  const filled = Math.round((percent / 100) * 10);
  return `${"▰".repeat(filled)}${"▱".repeat(10 - filled)}`;
}

/** A countdown like `2h 18m` from a reset epoch in seconds. */
export function formatReset(
  resetAtSeconds: number | null | undefined,
  nowSeconds = Date.now() / 1000,
): string {
  if (resetAtSeconds === null || resetAtSeconds === undefined) return "unknown";
  const seconds = resetAtSeconds - nowSeconds;
  if (seconds <= 0) return "now";
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days >= 1) return `${days}d ${hours % 24}h`;
  if (hours >= 1) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

/** Narrows a provider argument, rejecting unknown names at the boundary. */
export function providerKindOrError(value: string): Ipc.ProviderKind | null {
  return Ipc.isProviderKind(value) ? value : null;
}

/** Runs one non-interactive command against a session. */
export async function runCommand(
  invocation: CliInvocation,
  options: SessionOptions = {},
): Promise<CliOutcome> {
  if (invocation.help || invocation.command === "help") {
    return { exitCode: EXIT_CODES.ok, text: HELP_TEXT };
  }
  if (invocation.version || invocation.command === "version") {
    return { exitCode: EXIT_CODES.ok, text: CLI_VERSION };
  }
  if (!CLI_COMMANDS.includes(invocation.command as (typeof CLI_COMMANDS)[number])) {
    return usageError(`Unknown command "${invocation.command}".`);
  }
  if (invocation.command === "tui") {
    // Never reachable through runCommand: the entry point routes to the TUI
    // before dispatch. Guarded here so a library caller cannot misuse this.
    return usageError("The interactive interface is launched without a command.");
  }
  if (invocation.provider !== undefined) {
    const kind = providerKindOrError(invocation.provider);
    if (kind === null) {
      return usageError(
        `"${invocation.provider}" is not a provider this build reads.`,
      );
    }
  }

  const session = new Session(options);
  try {
    switch (invocation.command) {
      case "status":
        return await commandStatus(session, invocation);
      case "usage":
        return await commandUsage(session, invocation);
      case "providers":
        return await commandProviders(session, invocation);
      case "stats":
        return await commandStats(session, invocation);
      case "processes":
        return await commandProcesses(session, invocation);
      case "automation":
        return await commandAutomation(session, invocation);
      case "service":
        return await commandService(session, invocation);
      case "doctor":
        return await commandDoctor(session, invocation);
      default:
        return usageError(`Unknown command "${invocation.command}".`);
    }
  } catch (error) {
    return failure(error);
  } finally {
    session.close();
  }
}

function usageError(message: string): CliOutcome {
  return {
    exitCode: EXIT_CODES.usage,
    text: `${message}\n\n${HELP_TEXT}`,
    error: { kind: "invalidRequest", message },
  };
}

function failure(error: unknown): CliOutcome {
  const kind = typeof error === "object" && error !== null && "kind" in error
    ? String((error as { kind: unknown }).kind)
    : "transport";
  const message = error instanceof Error ? error.message : String(error);
  return {
    exitCode: EXIT_CODES.failure,
    text: message,
    error: { kind, message },
  };
}

/** A JSON-mode failure carries structured stderr detail, no stdout data. */
export function render(outcome: CliOutcome, json: boolean): string {
  if (json) {
    if (outcome.exitCode !== EXIT_CODES.ok && outcome.error) {
      // Errors print to stderr by the caller; stdout stays empty.
      return "";
    }
    return `${JSON.stringify(outcome.data ?? {}, null, 2)}\n`;
  }
  return outcome.text ?? "";
}

async function commandStatus(
  session: Session,
  invocation: CliInvocation,
): Promise<CliOutcome> {
  const [usage, info] = await Promise.all([
    session.call<Ipc.AppResponse & { type: "usage"; snapshots: Ipc.UsageSnapshot[] }>({
      type: "readUsage",
    }),
    session.call<Ipc.AppResponse & { type: "appInfo"; info: Ipc.AppInfo }>({
      type: "appInfo",
    }),
  ]);
  const summary = usage.snapshots.map((snapshot) => ({
    provider: snapshot.provider,
    freshness: snapshot.freshness,
    reason: snapshot.reason ?? null,
  }));
  const data = {
    appVersion: info.info.appVersion,
    os: info.info.os,
    arch: info.info.arch,
    providers: summary,
  };
  if (invocation.json) return { exitCode: EXIT_CODES.ok, data };
  const lines = [
    `AgentGauge ${info.info.appVersion} (${info.info.os}/${info.info.arch})`,
    ...usage.snapshots.map((snapshot) => formatUsageSnapshot(snapshot)).flat(),
  ];
  return { exitCode: EXIT_CODES.ok, text: lines.join("\n") + "\n" };
}

async function commandUsage(
  session: Session,
  invocation: CliInvocation,
): Promise<CliOutcome> {
  const snapshots =
    invocation.provider !== undefined
      ? (
          await session.call<
            Ipc.AppResponse & { type: "usage"; snapshots: Ipc.UsageSnapshot[] }
          >({ type: "readUsageFor", provider: invocation.provider as Ipc.ProviderKind })
        ).snapshots
      : (
          await session.call<
            Ipc.AppResponse & { type: "usage"; snapshots: Ipc.UsageSnapshot[] }
          >({ type: "readUsage" })
        ).snapshots;

  if (invocation.watch && !invocation.json) {
    // Human watch mode: refresh in place every 30 seconds until interrupted.
    // JSON consumers run their own loop against one-shot calls.
    const renderOnce = async (): Promise<string> => {
      const fresh = (
        await session.call<
          Ipc.AppResponse & { type: "usage"; snapshots: Ipc.UsageSnapshot[] }
        >({ type: "readUsage" })
      ).snapshots;
      return fresh.map((snapshot) => formatUsageSnapshot(snapshot)).flat().join("\n") + "\n";
    };
    const frame = await renderOnce();
    return {
      exitCode: EXIT_CODES.ok,
      text: frame,
      watch: {
        intervalMs: 30_000,
        next: async () => await renderOnce(),
      },
    };
  }

  if (invocation.json) {
    return {
      exitCode: EXIT_CODES.ok,
      data: { snapshots: serialiseSnapshots(snapshots) },
    };
  }
  const text = snapshots.map((snapshot) => formatUsageSnapshot(snapshot)).flat();
  return { exitCode: EXIT_CODES.ok, text: text.join("\n") + "\n" };
}

/** Shape-preserving snapshot serialisation: nulls stay null, reasons stay. */
export function serialiseSnapshots(snapshots: readonly Ipc.UsageSnapshot[]): unknown[] {
  return snapshots.map((snapshot) => ({
    provider: snapshot.provider,
    freshness: snapshot.freshness,
    reason: snapshot.reason ?? null,
    fetchedAt: snapshot.fetchedAt ?? null,
    source: snapshot.source,
    permission: snapshot.permission,
    plan: snapshot.plan ?? null,
    fiveHour: windowOrNull(snapshot.fiveHour),
    weekly: windowOrNull(snapshot.weekly),
  }));
}

function windowOrNull(window: Ipc.UsageWindow | null): unknown {
  if (!window) return null;
  return {
    usedPercent: window.usedPercent,
    remainingPercent: window.remainingPercent,
    resetsAt: window.resetsAt ?? null,
  };
}

async function commandProviders(
  session: Session,
  invocation: CliInvocation,
): Promise<CliOutcome> {
  if (invocation.args[0] !== "list") {
    return usageError("providers supports `list`.");
  }
  const [statuses, subscriptions] = await Promise.all([
    session.call<
      Ipc.AppResponse & { type: "providerStatuses"; providers: Ipc.ProviderStatus[] }
    >({ type: "providerStatus" }),
    session.call<
      Ipc.AppResponse & {
        type: "openCodeSubscriptions";
        subscriptions: Ipc.CodingSubscription[];
      }
    >({ type: "openCodeSubscriptions" }),
  ]);
  if (invocation.json) {
    return {
      exitCode: EXIT_CODES.ok,
      data: {
        providers: statuses.providers,
        subscriptions: subscriptions.subscriptions,
      },
    };
  }
  const lines = statuses.providers.map(
    (provider) =>
      `${providerLabel(provider.kind)}: ${provider.installed ? "installed" : "not installed"}${provider.version ? ` (${provider.version})` : ""}`,
  );
  for (const subscription of subscriptions.subscriptions) {
    lines.push(
      `${subscription.label}: connected via OpenCode${subscription.integration ? "" : " (no usage reader)"}`,
    );
  }
  return { exitCode: EXIT_CODES.ok, text: lines.join("\n") + "\n" };
}

async function commandStats(
  session: Session,
  invocation: CliInvocation,
): Promise<CliOutcome> {
  const provider =
    invocation.provider === undefined ? "codex" : (invocation.provider as Ipc.ProviderKind);
  const usage = await session.call<
    Ipc.AppResponse & { type: "accountUsage"; usage: Ipc.AccountUsage }
  >({ type: "readAccountUsage", provider });
  if (invocation.json) {
    return { exitCode: EXIT_CODES.ok, data: { provider, usage: usage.usage } };
  }
  const summary = usage.usage.summary;
  const lines = [
    `${providerLabel(provider)} account activity`,
    `  tokens: ${summary.totalTokens ?? "unknown"}`,
    `  requests: ${summary.totalRequests ?? "unknown"}`,
    `  current streak: ${summary.currentStreakDays ?? 0} day(s), longest ${summary.longestStreakDays ?? 0}`,
    ...usage.usage.models
      .slice()
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 8)
      .map(
        (model) =>
          `  ${model.displayName}: ${model.tokens} tokens${model.requests !== null ? `, ${model.requests} request(s)` : ""}`,
      ),
  ];
  return { exitCode: EXIT_CODES.ok, text: lines.join("\n") + "\n" };
}

async function commandProcesses(
  session: Session,
  invocation: CliInvocation,
): Promise<CliOutcome> {
  const insights = await session.call<
    Ipc.AppResponse & { type: "processInsights"; insights: Ipc.ProcessInsights }
  >({ type: "processInsights" });
  if (invocation.json) {
    return { exitCode: EXIT_CODES.ok, data: { insights: insights.insights } };
  }
  const lines = [`Read at ${new Date(insights.insights.fetchedAt * 1000).toISOString()}`];
  for (const group of insights.insights.groups) {
    lines.push(
      `${group.displayName}: ${group.processes.length} tracked process(es), cpu ${(group.totalCpuUsage ?? 0).toFixed(1)}%, memory ${(group.totalMemoryBytes / 1024 / 1024).toFixed(0)} MiB`,
    );
    for (const process of group.processes) {
      const cpu = process.cpuUsage === null ? "?" : `${process.cpuUsage.toFixed(1)}%`;
      const memory =
        process.memoryBytes === null ? "?" : `${(process.memoryBytes / 1024 / 1024).toFixed(0)} MiB`;
      lines.push(
        `  pid ${process.pid}  ${cpu.padStart(7)} cpu  ${memory.padStart(9)}  ${process.name}${process.command ? ` — ${process.command}` : ""}`,
      );
    }
  }
  return { exitCode: EXIT_CODES.ok, text: lines.join("\n") + "\n" };
}

async function commandAutomation(
  session: Session,
  invocation: CliInvocation,
): Promise<CliOutcome> {
  if (invocation.args[0] !== undefined && invocation.args[0] !== "status") {
    return usageError("automation supports `status`.");
  }
  const [monitors, kickoff] = await Promise.all([
    session.call<
      Ipc.AppResponse & { type: "automation"; monitors: Ipc.AutomationState[] }
    >({ type: "automationState" }),
    session.call<
      Ipc.AppResponse & { type: "kickoff"; state: Ipc.KickoffOverview }
    >({ type: "kickoffState" }),
  ]);
  if (invocation.json) {
    return {
      exitCode: EXIT_CODES.ok,
      data: { monitors: monitors.monitors, kickoff: kickoff.state },
    };
  }
  const lines = ["Rollover monitors:"];
  for (const monitor of monitors.monitors) {
    lines.push(
      `  ${providerLabel(monitor.kind)}: ${monitor.running ? "running" : "stopped"}`,
    );
  }
  lines.push("Scheduled kickoff:");
  for (const subscription of kickoff.state.subscriptions) {
    lines.push(
      `  ${providerLabel(subscription.kind)}: ${subscription.enabled ? `enabled (${subscription.modelId ?? "default model"})` : "disabled"}`,
    );
  }
  return { exitCode: EXIT_CODES.ok, text: lines.join("\n") + "\n" };
}

async function commandService(
  session: Session,
  invocation: CliInvocation,
): Promise<CliOutcome> {
  // Answering this question *is* connecting: the report is only honest after
  // one real round trip against whatever host is out there.
  await session.call<Ipc.AppResponse & { type: "appInfo"; info: Ipc.AppInfo }>({
    type: "appInfo",
  });
  const endpoint = session.activeEndpoint;
  if (invocation.json) {
    return {
      exitCode: EXIT_CODES.ok,
      data: {
        connected: endpoint !== null,
        endpoint: endpoint ? (endpoint.kind === "pipe" ? endpoint.name : endpoint.path) : null,
      },
    };
  }
  return {
    exitCode: EXIT_CODES.ok,
    text: `Service connected: ${endpoint ? (endpoint.kind === "pipe" ? endpoint.name : endpoint.path) : "no"}`,
  };
}

async function commandDoctor(
  session: Session,
  invocation: CliInvocation,
): Promise<CliOutcome> {
  const [detections, statuses, info] = await Promise.all([
    session.call<
      Ipc.AppResponse & { type: "cliDetections"; tools: Ipc.CliToolStatus[] }
    >({ type: "cliDetection" }),
    session.call<
      Ipc.AppResponse & { type: "providerStatuses"; providers: Ipc.ProviderStatus[] }
    >({ type: "providerStatus" }),
    session.call<Ipc.AppResponse & { type: "appInfo"; info: Ipc.AppInfo }>({
      type: "appInfo",
    }),
  ]);
  if (invocation.json) {
    return {
      exitCode: EXIT_CODES.ok,
      data: {
        app: info.info,
        cliTools: detections.tools,
        providers: statuses.providers,
      },
    };
  }
  const lines = [`AgentGauge ${info.info.appVersion} on ${info.info.os} (${info.info.arch})`];
  for (const tool of detections.tools) {
    lines.push(
      `  ${tool.displayName}: ${tool.installed ? `installed ${tool.version ?? ""}` : `not installed${tool.reason ? ` — ${tool.reason}` : ""}`}`,
    );
  }
  for (const provider of statuses.providers) {
    lines.push(
      `  ${providerLabel(provider.kind)} usage: ${provider.installed ? "readable" : provider.reason ?? "unavailable"}`,
    );
  }
  return { exitCode: EXIT_CODES.ok, text: lines.join("\n") + "\n" };
}
