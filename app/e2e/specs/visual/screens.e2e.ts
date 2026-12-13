import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { browser } from "@wdio/globals";

import {
  boot,
  gotoView,
  processGroup,
  processSummary,
  unavailableSnapshot,
} from "../fixtures.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const candidateDir = path.join(
  repoRoot,
  ".temp",
  "testing",
  "visual",
  "candidates",
  process.platform,
);

const FIXED_FETCHED_AT_MS = 1_700_000_000_000;
const FIXED_RESET_AT_SECS = 2_100_000_000;
const FIXED_PROCESS_STARTED_AT_SECS = 1_699_996_400;

/**
 * Visual-regression captures of representative screens.
 *
 * Every boot uses fixed epoch timestamps so relative labels cannot jitter
 * between runs, and a 960x720 window so font wrapping is stable. These are
 * compared against per-OS baselines by `scripts/testing/visual.ts`; this file
 * only produces the candidates.
 */
describe("visual regression candidates", () => {
  const fixedUsage = () => {
    const fiveHour = {
      label: "5h",
      usedPercent: 12,
      durationMins: 300,
      resetsAt: FIXED_RESET_AT_SECS,
      remainingPercent: 88,
    };
    const weekly = {
      label: "weekly",
      usedPercent: 54,
      durationMins: 10_080,
      resetsAt: FIXED_RESET_AT_SECS + 86_400,
      remainingPercent: 46,
    };
    return {
      provider: "codex",
      freshness: "live",
      fetchedAt: FIXED_FETCHED_AT_MS,
      source: "codex app-server",
      reason: null,
      plan: "team",
      permission: "allowed",
      windows: [fiveHour, weekly],
      fiveHour,
      weekly,
    };
  };

  const fixedProcessInsights = () => ({
    fetchedAt: FIXED_FETCHED_AT_MS,
    groups: [
      processGroup("codex", {
        processes: [
          processSummary({
            pid: 4242,
            startedAt: FIXED_PROCESS_STARTED_AT_SECS,
          }),
        ],
        totalMemoryBytes: 432_000_000,
        storage: {
          state: "measured",
          totalBytes: 500_000_000,
          totalFiles: 95,
          rows: [
            {
              label: "Session transcripts",
              path: "/Users/dev/.codex/sessions",
              bytes: 432_000_000,
              fileCount: 89,
            },
            {
              label: "Databases (SQLite)",
              path: "state_5.sqlite, thread_history_1.sqlite, goals_1.sqlite",
              bytes: 60_000_000,
              fileCount: 5,
            },
            {
              label: "Everything else",
              path: "/Users/dev/.codex",
              bytes: 8_000_000,
              fileCount: 1,
            },
          ],
          externalRows: [],
        },
      }),
      processGroup("opencode", {
        processes: [],
        totalMemoryBytes: 0,
        storage: {
          state: "absent",
          reason:
            "OpenCode has not created `/Users/dev/.local/share/opencode` yet.",
        },
      }),
    ],
  });

  const deterministicFixtures = () => ({
    visible: false,
    usage: fixedUsage(),
    installed: true,
    version: "codex-cli 0.159.0",
    widgetEmbedded: false,
    widgetSupported: false,
    automationRunning: false,
    processInsights: fixedProcessInsights(),
  });

  async function capture(name: string): Promise<void> {
    fs.mkdirSync(candidateDir, { recursive: true });
    await browser.setWindowSize(960, 720);
    await browser.pause(1_200);
    const file = path.join(candidateDir, `${name}.png`);
    const saved = await browser.saveScreenshot(file);
    if (!fs.existsSync(file) || fs.statSync(file).size < 1_000) {
      throw new Error(`capture for ${name} did not produce a real PNG`);
    }
    void saved;
    console.log(`captured ${name} -> ${file}`);
  }

  it("captures the dashboard with a live reading", async () => {
    await boot(deterministicFixtures(), { initialRoute: "home" });
    await capture("dashboard-live");
  });

  it("captures the dashboard in its explicit unavailable state", async () => {
    await boot({
      visible: false,
      usage: unavailableSnapshot(),
      installed: false,
      version: null,
      widgetEmbedded: false,
      widgetSupported: false,
      automationRunning: false,
      processInsights: fixedProcessInsights(),
    });
    await capture("dashboard-unavailable");
  });

  it("captures the onboarding welcome step", async () => {
    await boot({
      ...deterministicFixtures(),
      visible: true,
    });
    await capture("onboarding-welcome");
  });

  it("captures the processes screen with a live report", async () => {
    await boot(deterministicFixtures(), { initialRoute: "home" });
    await gotoView("processes");
    await capture("processes-live");
  });

  it("captures the automation screen", async () => {
    await boot(deterministicFixtures(), { initialRoute: "home" });
    await gotoView("automation");
    await capture("automation");
  });

  it("captures the settings screen", async () => {
    await boot(deterministicFixtures(), { initialRoute: "home" });
    await gotoView("settings");
    await capture("settings");
  });
});
