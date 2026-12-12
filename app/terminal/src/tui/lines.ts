/**
 * Deriving what the Home screen shows from a raw usage snapshot.
 *
 * Kept separate from the widgets so it is unit-testable without a renderer:
 * the desktop's `lib/usage.ts` does the same job for DOM components, but it
 * imports the atoms layer, which the terminal does not use — so the terminal
 * keeps its own narrow derivation over the exact same protocol types.
 */

import type * as Ipc from "~/lib/ipc";

import type { ProviderLine } from "./widgets";

/** A provider's human label, mirroring the desktop's naming. */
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

/** A countdown like `2h 18m`, or an honest `unknown`. */
export function countdown(
  resetsAt: number | null,
  nowSeconds: number = Date.now() / 1000,
): string {
  if (resetsAt === null) return "unknown";
  return formatReset(resetsAt, nowSeconds);
}

function formatReset(resetAtSeconds: number, nowSeconds: number): string {
  const seconds = resetAtSeconds - nowSeconds;
  if (seconds <= 0) return "now";
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days >= 1) return `${days}d ${hours % 24}h`;
  if (hours >= 1) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

/** One Home-screen row from one snapshot. */
export function providerLine(
  snapshot: Ipc.UsageSnapshot,
  reset: (seconds: number | null) => string = countdown,
): ProviderLine {
  const detail = snapshot.plan
    ? providerLabel(snapshot.provider)
    : providerLabel(snapshot.provider);
  return {
    label: detail,
    detail:
      snapshot.freshness === "unavailable"
        ? undefined
        : snapshot.freshness,
    freshness: snapshot.freshness,
    reason: snapshot.reason,
    fiveHour: snapshot.fiveHour
      ? { usedPercent: snapshot.fiveHour.usedPercent }
      : null,
    fiveHourReset: reset(snapshot.fiveHour?.resetsAt ?? null),
    weekly: snapshot.weekly
      ? { usedPercent: snapshot.weekly.usedPercent }
      : null,
    weeklyReset: reset(snapshot.weekly?.resetsAt ?? null),
  };
}
