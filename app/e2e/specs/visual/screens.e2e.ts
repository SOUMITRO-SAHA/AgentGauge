import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { browser } from "@wdio/globals";

import {
  boot,
  gotoView,
  processScreenLive,
  unavailableSnapshot,
  dashboardUnavailable,
  dashboardLive,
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

/**
 * Visual-regression captures of representative screens.
 *
 * Every boot uses fixed far-future epoch timestamps so relative labels
 * cannot jitter between runs, and a 960x720 window so font wrapping is
 * stable. These are captured against per-OS baselines by
 * `scripts/testing/visual.ts`; this file only produces the candidates.
 */
describe("visual regression candidates", () => {
  const fixedUsage = () => {
    const fiveHour = {
      label: "5h",
      usedPercent: 12,
      durationMins: 300,
      resetsAt: 2_100_000_000,
      remainingPercent: 88,
    };
    const weekly = {
      label: "weekly",
      usedPercent: 54,
      durationMins: 10_080,
      resetsAt: 2_100_000_000 + 86_400,
      remainingPercent: 46,
    };
    return {
      provider: "codex",
      freshness: "live",
      fetchedAt: 1_700_000_000_000,
      source: "codex app-server",
      reason: null,
      plan: "team",
      permission: "allowed",
      windows: [fiveHour, weekly],
      fiveHour,
      weekly,
    };
  };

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
    await boot(
      {
        visible: false,
        usage: fixedUsage(),
        installed: true,
        version: "codex-cli 0.159.0",
        widgetEmbedded: false,
        widgetSupported: false,
        automationRunning: true,
      },
      { initialRoute: "home" },
    );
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
    });
    await capture("dashboard-unavailable");
  });

  it("captures the onboarding welcome step", async () => {
    await boot({
      visible: true,
      usage: fixedUsage(),
      installed: true,
      version: "codex-cli 0.159.0",
      widgetEmbedded: false,
      widgetSupported: false,
      automationRunning: false,
    });
    await capture("onboarding-welcome");
  });

  it("captures the processes screen with a live report", async () => {
    await processScreenLive();
    await gotoView("processes");
    await capture("processes-live");
  });

  it("captures the automation screen", async () => {
    await dashboardLive();
    await gotoView("automation");
    await capture("automation");
  });

  it("captures the settings screen", async () => {
    await dashboardLive();
    await gotoView("settings");
    await capture("settings");
  });
});
