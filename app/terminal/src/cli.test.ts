import { describe, expect, it } from "vitest";

import type * as Ipc from "~/lib/ipc";

import {
  CLI_COMMANDS,
  EXIT_CODES,
  bar,
  formatReset,
  formatUsageSnapshot,
  parseArgs,
  percentUsed,
  providerKindOrError,
  providerLabel,
  runCommand,
  serialiseSnapshots,
} from "./cli";

const snapshot = (overrides: Partial<Ipc.UsageSnapshot> = {}): Ipc.UsageSnapshot => ({
  provider: "codex",
  freshness: "live",
  fetchedAt: 1_760_000_000_000,
  source: "app-server",
  reason: null,
  plan: "pro",
  permission: "allowed",
  windows: [],
  fiveHour: {
    label: "5 hours",
    usedPercent: 42.4,
    durationMins: 300,
    resetsAt: 1_760_008_000,
    remainingPercent: 57.6,
  },
  weekly: null,
  ...overrides,
});

describe("parseArgs", () => {
  it("recognises the documented flags", () => {
    const invocation = parseArgs([
      "usage",
      "--provider",
      "zai",
      "--json",
      "--watch",
    ]);
    expect(invocation.command).toBe("usage");
    expect(invocation.provider).toBe("zai");
    expect(invocation.json).toBe(true);
    expect(invocation.watch).toBe(true);
    expect(invocation.args).toHaveLength(0);
  });

  it("counts positional words as args", () => {
    const invocation = parseArgs(["providers", "list", "--json"]);
    expect(invocation.command).toBe("providers");
    expect(invocation.args).toEqual(["list"]);
    expect(invocation.json).toBe(true);
  });

  it("a flag missing its value is a usage error, not a crash", () => {
    const invocation = parseArgs(["usage", "--provider"]);
    expect(invocation.args.some((arg) => arg.includes("--provider"))).toBe(true);
  });

  it("--days parses a positive number and rejects the rest", () => {
    expect(parseArgs(["stats", "--days", "7"]).days).toBe(7);
    expect(parseArgs(["stats", "--days", "-3"]).args.length).toBe(1);
    expect(parseArgs(["stats", "--days", "abc"]).args.length).toBe(1);
  });
});

describe("formatting", () => {
  it("a live snapshot renders windows, percentages, and countdowns", () => {
    const lines = formatUsageSnapshot(snapshot());
    expect(lines[0]).toContain("Codex");
    expect(lines[0]).toContain("live");
    expect(lines.some((line) => line.includes("42%"))).toBe(true);
    expect(lines.some((line) => line.startsWith("  5-hour"))).toBe(true);
  });

  it("an unavailable snapshot says why instead of showing bars", () => {
    const lines = formatUsageSnapshot(
      snapshot({
        freshness: "unavailable",
        reason: "codex is not installed",
        fiveHour: null,
      }),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("unavailable");
    expect(lines[0]).toContain("codex is not installed");
  });

  it("percentages clamp into 0..100 before drawing", () => {
    expect(percentUsed(140)).toBe(100);
    expect(percentUsed(-5)).toBe(0);
    expect(percentUsed(42.4)).toBe(42);
  });

  it("the bar is always ten cells", () => {
    expect(bar(0)).toBe("▱".repeat(10));
    expect(bar(100)).toBe("▰".repeat(10));
    expect(bar(50)).toHaveLength(10);
  });

  it("reset countdowns stay honest about unknown and past times", () => {
    const now = 1_000_000;
    expect(formatReset(null, now)).toBe("unknown");
    expect(formatReset(now - 10, now)).toBe("now");
    expect(formatReset(now + 90 * 60, now)).toBe("1h 30m");
    expect(formatReset(now + 26 * 3600, now)).toBe("1d 2h");
  });
});

describe("provider names and kinds", () => {
  it("every provider kind maps to its display name", () => {
    for (const kind of ["codex", "zai", "minimax", "kimi", "antigravity"]) {
      expect(providerKindOrError(kind)).not.toBeNull();
      expect(providerLabel(kind)).not.toBe(kind);
    }
    expect(providerKindOrError("nonsense")).toBeNull();
  });
});

describe("runCommand", () => {
  it("help answers without a session", async () => {
    const outcome = await runCommand({ ...parseArgs(["--help"]), command: "status" });
    expect(outcome.exitCode).toBe(EXIT_CODES.ok);
    expect(outcome.text).toContain("AgentGauge terminal client");
  });

  it("an unknown command is a usage error, not a network attempt", async () => {
    const outcome = await runCommand(parseArgs(["deploy"]));
    expect(outcome.exitCode).toBe(EXIT_CODES.usage);
    expect(outcome.error?.kind).toBe("invalidRequest");
  });

  it("an unknown provider is rejected before any connection is made", async () => {
    const outcome = await runCommand(
      parseArgs(["usage", "--provider", "shadycloud", "--json"]),
    );
    expect(outcome.exitCode).toBe(EXIT_CODES.usage);
    expect(outcome.error?.message).toContain("shadycloud");
  });

  it("every documented command name is listed", () => {
    for (const command of ["status", "usage", "providers", "stats", "processes", "automation", "service", "doctor"]) {
      expect(CLI_COMMANDS).toContain(command);
    }
  });
});

describe("serialiseSnapshots", () => {
  it("preserves nulls and provenance so JSON never fakes a zero", () => {
    const [data] = serialiseSnapshots([
      snapshot({ fetchedAt: null, fiveHour: null, plan: null }),
    ]) as [Record<string, unknown>];
    expect(data.fetchedAt).toBeNull();
    expect(data.fiveHour).toBeNull();
    expect(data.plan).toBeNull();
    expect(data.freshness).toBe("live");
    expect(data.source).toBe("app-server");
  });

  it("a window keeps its used and remaining percentages and reset time", () => {
    const [data] = serialiseSnapshots([snapshot()]) as [
      { fiveHour: { usedPercent: number; remainingPercent: number; resetsAt: number } },
    ];
    expect(data.fiveHour.usedPercent).toBeCloseTo(42.4);
    expect(data.fiveHour.remainingPercent).toBeCloseTo(57.6);
    expect(data.fiveHour.resetsAt).toBe(1_760_008_000);
  });
});
