/**
 * Terminal widgets the BetterTUI registry does not ship: the quota bar and
 * the freshness mark. Built on `Text` nodes so they inherit theming and
 * wrapping, and each carries a text form of its meaning so colour is never
 * the only channel.
 */

import { Box, Text, type CliRenderer } from "@bettertui/core";

import { theme, tone } from "./theme";

/** A ten-cell quota bar, themed, with the percentage spelled out beside it. */
export function quotaBar(
  renderer: CliRenderer,
  usedPercent: number,
): Text {
  const clamped = Math.max(0, Math.min(100, Math.round(usedPercent)));
  const filled = Math.round((clamped / 100) * 10);
  const kind = clamped >= 90 ? "error" : clamped >= 70 ? "warn" : "ok";
  const glyphBar = `${"▰".repeat(filled)}${"▱".repeat(10 - filled)}`;
  return new Text(renderer, {
    content: `${glyphBar} ${String(clamped).padStart(3)}%`,
    fg: tone(kind),
    height: 1,
    flexShrink: 0,
  });
}

/**
 * One provider row: name, both windows' bars, reset countdown, freshness.
 *
 * Freshness is written out ("live", "cached", "stale") next to the bars —
 * the words carry the meaning; the colour only reinforces it.
 */
export function providerRow(
  renderer: CliRenderer,
  line: ProviderLine,
): Box {
  const tokens = theme();
  const row = new Box(renderer, {
    flexDirection: "column",
    height: line.freshness === "unavailable" ? 2 : 4,
    flexShrink: 0,
  });
  const heading = new Text(renderer, {
    content: `${line.label}${line.detail ? `   ${line.detail}` : ""}`,
    fg: tokens.text,
    height: 1,
    flexShrink: 0,
  });
  row.add(heading);
  if (line.freshness === "unavailable") {
    row.add(
      new Text(renderer, {
        content: `  unavailable${line.reason ? ` — ${line.reason}` : ""}`,
        fg: tone("muted"),
        height: 1,
        flexShrink: 0,
      }),
    );
    return row;
  }
  if (line.fiveHour) {
    const five = new Box(renderer, {
      flexDirection: "row",
      height: 1,
      flexShrink: 0,
      gap: 2,
    });
    five.add(new Text(renderer, { content: "  5-hour", fg: tokens.textMuted, height: 1, flexShrink: 0 }));
    five.add(quotaBar(renderer, line.fiveHour.usedPercent));
    five.add(
      new Text(renderer, {
        content: `reset ${line.fiveHourReset}`,
        fg: tokens.textMuted,
        height: 1,
        flexShrink: 0,
      }),
    );
    row.add(five);
  }
  if (line.weekly) {
    const weekly = new Box(renderer, {
      flexDirection: "row",
      height: 1,
      flexShrink: 0,
      gap: 2,
    });
    weekly.add(new Text(renderer, { content: "  weekly ", fg: tokens.textMuted, height: 1, flexShrink: 0 }));
    weekly.add(quotaBar(renderer, line.weekly.usedPercent));
    weekly.add(
      new Text(renderer, {
        content: `reset ${line.weeklyReset}`,
        fg: tokens.textMuted,
        height: 1,
        flexShrink: 0,
      }),
    );
    row.add(weekly);
  }
  return row;
}

/** What a provider row needs to draw itself. */
export interface ProviderLine {
  readonly label: string;
  readonly detail?: string;
  readonly freshness: "live" | "cached" | "stale" | "unavailable";
  readonly reason?: string | null;
  readonly fiveHour?: { usedPercent: number } | null;
  readonly fiveHourReset?: string;
  readonly weekly?: { usedPercent: number } | null;
  readonly weeklyReset?: string;
}

/** The freshness mark a reading renders with: word plus tone. */
export function freshnessMark(
  freshness: "live" | "cached" | "stale" | "unavailable",
): { word: string; kind: "ok" | "warn" | "error" | "muted" } {
  switch (freshness) {
    case "live":
      return { word: "live", kind: "ok" };
    case "cached":
      return { word: "cached", kind: "muted" };
    case "stale":
      return { word: "stale", kind: "warn" };
    case "unavailable":
      return { word: "unavailable", kind: "error" };
  }
}
