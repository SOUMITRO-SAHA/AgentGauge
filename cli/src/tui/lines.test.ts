import { describe, expect, it } from "vitest";

import type * as Ipc from "~/lib/ipc";

import { countdown, providerLabel, providerLine } from "./lines";

const snapshot = (overrides: Partial<Ipc.UsageSnapshot> = {}): Ipc.UsageSnapshot => ({
  provider: "zai",
  freshness: "live",
  fetchedAt: 1_760_000_000_000,
  source: "coding-plan",
  reason: null,
  plan: "lite",
  permission: "allowed",
  windows: [],
  fiveHour: {
    label: "5 hours",
    usedPercent: 24,
    durationMins: 300,
    resetsAt: null,
    remainingPercent: 76,
  },
  weekly: {
    label: "weekly",
    usedPercent: 81,
    durationMins: 10_080,
    resetsAt: 1_900_000_000,
    remainingPercent: 19,
  },
  ...overrides,
});

describe("providerLine", () => {
  it("carries both windows' percentages and their countdowns", () => {
    const line = providerLine(snapshot(), (seconds) => (seconds === null ? "unknown" : "soon"));
    expect(line.fiveHour).toEqual({ usedPercent: 24 });
    expect(line.fiveHourReset).toBe("unknown");
    expect(line.weekly).toEqual({ usedPercent: 81 });
    expect(line.weeklyReset).toBe("soon");
  });

  it("an unavailable reading exposes the reason and hides its rows", () => {
    const line = providerLine(
      snapshot({
        freshness: "unavailable",
        reason: "no connected credential",
        fiveHour: null,
        weekly: null,
      }),
    );
    expect(line.freshness).toBe("unavailable");
    expect(line.reason).toBe("no connected credential");
    expect(line.fiveHour).toBeNull();
  });
});

describe("countdown", () => {
  const now = 1_000_000;
  it("never invents a reset time", () => {
    expect(countdown(null, now)).toBe("unknown");
  });
  it("answers `now` once the window has passed", () => {
    expect(countdown(now - 1, now)).toBe("now");
  });
  it("formats minutes, hours, and days", () => {
    expect(countdown(now + 5 * 60, now)).toBe("5m");
    expect(countdown(now + 125 * 60, now)).toBe("2h 5m");
    expect(countdown(now + 50 * 3600, now)).toBe("2d 2h");
  });
});

describe("providerLabel", () => {
  it("names every provider this build reads", () => {
    expect(providerLabel("codex")).toBe("Codex");
    expect(providerLabel("zai")).toBe("Z.AI Coding Plan");
    expect(providerLabel("minimax")).toBe("MiniMax Coding Plan");
    expect(providerLabel("kimi")).toBe("Kimi for Coding");
    expect(providerLabel("antigravity")).toBe("Antigravity");
  });
});
