/**
 * Release-build isolation check.
 *
 * Verifies that a production (release) binary contains none of the
 * test-only surfaces: the wdio plugins are compiled only into debug builds
 * (`#[cfg(debug_assertions)]` in `lib.rs`), so the strings that identify the
 * embedded WebDriver (port env var, server marker) and the debug-only data
 * sandbox must be absent from the release binary. Also verifies the release
 * binary does not listen on the WebDriver port while running.
 *
 * Writes `.temp/testing/release-check.json`. Requires `bun run build:win`
 * (or a release cargo build) first.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { taskControl, taskInfo, taskRegisterFromXml, taskXml } from "../../e2e/lib/windows-native.js";

const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);

interface Check {
  readonly check: string;
  readonly passed: boolean;
  readonly detail: string;
}

const FORBIDDEN_STRINGS = [
  "TAURI_WEBDRIVER_PORT",
  "WDIO_EMBEDDED_SERVER",
  "AGENTGAUGE_DATA_DIR",
];

function binaryContains(binaryPath: string, needle: string): boolean {
  const buffer = fs.readFileSync(binaryPath);
  const haystack = buffer.toString("latin1");
  return haystack.includes(needle);
}

async function main(): Promise<number> {
  const releaseExe = path.join(
    appDir,
    "src-tauri",
    "target",
    "release",
    "agentgauge.exe",
  );
  if (!fs.existsSync(releaseExe)) {
    console.error(`no release binary at ${releaseExe}; run bun run build:win first`);
    return 1;
  }

  const checks: Check[] = [];

  for (const needle of FORBIDDEN_STRINGS) {
    const present = binaryContains(releaseExe, needle);
    checks.push({
      check: `release binary omits "${needle}"`,
      passed: !present,
      detail: present ? "string FOUND in release binary" : "absent",
    });
  }

  const port = 4471;
  const productionTaskBefore = await taskInfo("AgentGaugeBackground");
  let productionTaskXmlPath: string | null = null;
  if (productionTaskBefore.exists) {
    try {
      const xml = await taskXml("AgentGaugeBackground");
      productionTaskXmlPath = path.join(repoRoot, ".temp", "testing", "release-check-task.xml");
      fs.writeFileSync(productionTaskXmlPath, xml);
    } catch {
      productionTaskXmlPath = null;
    }
  }
  const child = spawn(releaseExe, [], {
    env: {
      ...process.env,
      APPDATA: path.join(repoRoot, ".temp", "testing", "release-check-appdata"),
      TAURI_WEBDRIVER_PORT: String(port),
    },
    stdio: "ignore",
    windowsHide: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 8_000));
  let listening = false;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/status`, {
      signal: AbortSignal.timeout(1_500),
    });
    listening = response.ok;
  } catch {
    listening = false;
  }
  checks.push({
    check: "release binary opens no WebDriver server (even with TAURI_WEBDRIVER_PORT set)",
    passed: !listening,
    detail: listening ? `port ${port} answered` : `port ${port} silent`,
  });
  spawn("taskkill", ["/PID", String(child.pid ?? 0), "/T", "/F"], {
    windowsHide: true,
    stdio: "ignore",
  });
  await new Promise((resolve) => setTimeout(resolve, 2_000));

  const productionTaskAfter = await taskInfo("AgentGaugeBackground");
  if (
    productionTaskBefore.exists &&
    (productionTaskAfter.taskToRun !== productionTaskBefore.taskToRun ||
      !productionTaskAfter.exists) &&
    productionTaskXmlPath
  ) {
    try {
      await taskRegisterFromXml("AgentGaugeBackground", productionTaskXmlPath);
      if (productionTaskBefore.running) {
        await taskControl("AgentGaugeBackground", "start");
        await new Promise((resolve) => setTimeout(resolve, 4_000));
      }
      checks.push({
        check: "production background task restored after the release launch",
        passed: true,
        detail: `re-registered to ${productionTaskBefore.taskToRun}`,
      });
    } catch (error) {
      checks.push({
        check: "production background task restored after the release launch",
        passed: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const check of checks) {
    console.log(`${check.passed ? "PASS" : "FAIL"} ${check.check}: ${check.detail}`);
  }

  const passed = checks.every((check) => check.passed);
  const report = {
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    suites: [
      {
        suite: "Release-build test-surface isolation",
        executed: true,
        passed,
        total: checks.length,
        failed: checks.filter((check) => !check.passed).length,
        skipped: 0,
        durationMs: 0,
        detail: checks.map((check) => `${check.check}: ${check.detail}`).join(" | "),
        evidence: ".temp/testing/release-check.json",
      },
    ],
  };
  fs.writeFileSync(
    path.join(repoRoot, ".temp", "testing", "release-check.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  return passed ? 0 : 1;
}

process.exitCode = await main();
