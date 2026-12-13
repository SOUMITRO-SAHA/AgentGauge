/**
 * Release-build isolation check.
 *
 * Verifies that a production (release) binary contains none of the
 * test-only surfaces: the wdio plugins are compiled only into debug builds
 * (`#[cfg(debug_assertions)]` in `lib.rs`), so the strings that identify the
 * embedded WebDriver (port env var, server marker) and the debug-only data
 * sandbox must be absent from the release binary. Also verifies the release
 * binary starts cleanly and does not listen on the WebDriver port while
 * running.
 *
 * Writes `.temp/testing/release-check.json`. Requires a release build first.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { killProcessTree } from "../../e2e/lib/desktop-session.js";
import {
  taskControl,
  taskInfo,
  taskRegisterFromXml,
  taskXml,
  type TaskInfo,
} from "../../e2e/lib/windows-native.js";

const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);
const isWindows = process.platform === "win32";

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
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const binaryName = isWindows ? "agentgauge.exe" : "agentgauge";
  const releaseExe = path.join(appDir, "src-tauri", "target", "release", binaryName);
  if (!fs.existsSync(releaseExe)) {
    console.error(`no release binary at ${releaseExe}; build the release target first`);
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
  let productionTaskBefore: TaskInfo | null = null;
  let productionTaskXmlPath: string | null = null;
  if (isWindows) {
    productionTaskBefore = await taskInfo("AgentGaugeBackground");
    if (productionTaskBefore.exists) {
      try {
        const xml = await taskXml("AgentGaugeBackground");
        productionTaskXmlPath = path.join(repoRoot, ".temp", "testing", "release-check-task.xml");
        fs.mkdirSync(path.dirname(productionTaskXmlPath), { recursive: true });
        fs.writeFileSync(productionTaskXmlPath, xml);
      } catch {
        productionTaskXmlPath = null;
      }
    }
  }

  const sandboxAppData = path.join(repoRoot, ".temp", "testing", "release-check-appdata");
  fs.mkdirSync(sandboxAppData, { recursive: true });

  const child = spawn(releaseExe, [], {
    env: {
      ...process.env,
      ...(isWindows ? { APPDATA: sandboxAppData } : {}),
      TAURI_WEBDRIVER_PORT: String(port),
    },
    stdio: "ignore",
    detached: !isWindows,
    windowsHide: true,
  });

  try {
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    const alive = child.exitCode === null && child.signalCode === null;
    let listening = false;
    if (alive) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/status`, {
          signal: AbortSignal.timeout(1_500),
        });
        listening = response.ok;
      } catch {
        listening = false;
      }
    }
    checks.push({
      check: "release binary stays running and opens no WebDriver server (even with TAURI_WEBDRIVER_PORT set)",
      passed: alive && !listening,
      detail: !alive
        ? `release binary exited prematurely (code=${child.exitCode}, signal=${child.signalCode})`
        : listening
          ? `port ${port} answered`
          : `process alive and port ${port} silent`,
    });
  } finally {
    await killProcessTree(child.pid);
    await new Promise((resolve) => setTimeout(resolve, 2_000));

    if (isWindows && productionTaskBefore) {
      const productionTaskAfter = await taskInfo("AgentGaugeBackground").catch(() => null);
      if (productionTaskBefore.exists) {
        const changed =
          !productionTaskAfter ||
          productionTaskAfter.taskToRun !== productionTaskBefore.taskToRun ||
          !productionTaskAfter.exists;
        if (changed && productionTaskXmlPath) {
          try {
            await taskControl("AgentGaugeBackground", "stop").catch(() => undefined);
            await new Promise((resolve) => setTimeout(resolve, 1_500));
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
      } else if (productionTaskAfter?.exists) {
        try {
          await taskControl("AgentGaugeBackground", "stop");
          await taskControl("AgentGaugeBackground", "unregister");
          checks.push({
            check: "test-registered background task removed on clean host",
            passed: true,
            detail: "unregistered AgentGaugeBackground",
          });
        } catch (error) {
          checks.push({
            check: "test-registered background task removed on clean host",
            passed: false,
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  for (const check of checks) {
    console.log(`${check.passed ? "PASS" : "FAIL"} ${check.check}: ${check.detail}`);
  }

  const passed = checks.every((check) => check.passed);
  const report = {
    startedAt,
    finishedAt: new Date().toISOString(),
    suites: [
      {
        suite: "Release-build test-surface isolation",
        executed: true,
        passed,
        total: checks.length,
        failed: checks.filter((check) => !check.passed).length,
        skipped: 0,
        durationMs: Date.now() - startedMs,
        detail: checks.map((check) => `${check.check}: ${check.detail}`).join(" | "),
        evidence: ".temp/testing/release-check.json",
      },
    ],
  };
  fs.mkdirSync(path.join(repoRoot, ".temp", "testing"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, ".temp", "testing", "release-check.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  return passed ? 0 : 1;
}

function isMainModule(metaUrl: string): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  return path.resolve(fileURLToPath(metaUrl)) === path.resolve(invoked);
}

if (isMainModule(import.meta.url)) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
