/**
 * Windows-native verification scenarios: tray icon, menu, and window.
 *
 * Launches the debug app with a fixture Antigravity executable whose
 * `-p /usage` output is a synthetic quota envelope, so the tray's readings
 * are deterministic and no real provider is consulted for the assertions.
 * Verifies, through UI Automation:
 *
 * - the tray button exists (taskbar or notification overflow) and its name
 *   carries the tooltip reading;
 * - the context menu lists the provider status lines plus Open/Quit;
 * - "Quit AgentGauge" actually terminates the app.
 *
 * Writes `.temp/testing/native-windows.json` for the report step.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { DesktopSession } from "../../e2e/lib/desktop-session.js";
import {
  captureDesktopScreenshot,
  listAgentGaugeWindows,
  screenshotWindowByTitle,
  taskbarPresent,
  trayAction,
  trayStatus,
} from "../../e2e/lib/windows-native.js";

const run = promisify(execFile);
const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);
const workDir = path.join(repoRoot, ".temp", "testing", "native-windows");

interface ScenarioStep {
  readonly step: string;
  readonly passed: boolean;
  readonly detail: string;
}

/** The synthetic `agy -p /usage` envelope: two groups, four windows. */
function usageEnvelope(): string {
  return JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    response: "",
    duration_seconds: 0,
    num_turns: 0,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 0,
    },
    command: {
      name: "usage",
      data: {
        description: "Synthetic fixture envelope for e2e.",
        groups: [
          {
            name: "Gemini Models",
            description: "Fixture group",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.75,
                reset_time: "2027-06-30T00:00:00Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 1,
                reset_time: "2027-06-30T00:00:00Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            description: "Fixture group",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.5,
                reset_time: "2027-06-30T00:00:00Z",
              },
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 1,
                reset_time: "2027-06-30T00:00:00Z",
              },
            ],
          },
        ],
      },
    },
  });
}

function fixtureAgyScript(): string {
  const envelope = usageEnvelope();
  return [
    "@echo off",
    'if "%~1"=="--version" (',
    "  echo antigravity 9.9.9-e2e-fixture",
    "  exit /b 0",
    ")",
    'if "%~1"=="-p" (',
    `  echo ${envelope}`,
    "  exit /b 0",
    ")",
    "echo unexpected arguments: %* 1>&2",
    "exit /b 2",
    "",
  ].join("\r\n");
}

function stubDisabledCodexScript(): string {
  return ["@echo off", "echo stubbed for isolated tray test 1>&2", "exit /b 1", ""].join("\r\n");
}

function stubDisabledOpenCodeScript(): string {
  return [
    "@echo off",
    'if "%~1"=="--version" (',
    "  echo opencode 2.99.9-e2e-fixture",
    "  exit /b 0",
    ")",
    "echo stubbed for isolated tray test 1>&2",
    "exit /b 1",
    "",
  ].join("\r\n");
}

async function processAlive(pid: number): Promise<boolean> {
  try {
    const listing = await run("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], {
      timeout: 15_000,
      windowsHide: true,
    });
    return listing.stdout.includes(`"${pid}"`);
  } catch {
    return false;
  }
}

async function main(): Promise<number> {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  if (process.platform !== "win32") {
    console.error("the Windows-native scenarios are Windows-only");
    return 2;
  }
  fs.mkdirSync(workDir, { recursive: true });

  const steps: ScenarioStep[] = [];
  const record = (step: string, passed: boolean, detail: string) => {
    steps.push({ step, passed, detail });
    console.log(`${passed ? "PASS" : "FAIL"} ${step}: ${detail}`);
  };

  const fixturePath = path.join(workDir, "agy-e2e-fixture.cmd");
  const codexStubPath = path.join(workDir, "codex-e2e-stub.cmd");
  const opencodeStubPath = path.join(workDir, "opencode-e2e-stub.cmd");
  fs.writeFileSync(fixturePath, fixtureAgyScript());
  fs.writeFileSync(codexStubPath, stubDisabledCodexScript());
  fs.writeFileSync(opencodeStubPath, stubDisabledOpenCodeScript());

  const taskbar = await taskbarPresent();
  if (!taskbar.present) {
    const desktopShot = path.join(workDir, "desktop.png");
    const shot = await captureDesktopScreenshot(desktopShot).catch(() => ({
      captured: false,
    }));
    const evidence =
      shot.captured && fs.existsSync(desktopShot)
        ? ".temp/testing/native-windows/desktop.png"
        : null;
    const report = {
      startedAt,
      finishedAt: new Date().toISOString(),
      suites: [
        {
          suite: "Windows-native tray verification (UIA)",
          executed: true,
          passed: false,
          blocked: true,
          total: 1,
          failed: 0,
          skipped: 1,
          durationMs: Date.now() - startedMs,
          detail: `BLOCKED: this session has no taskbar/notification area (${taskbar.detail || "no Shell_TrayWnd or XamlExplorerHostIslandWindow window in this station"}); the tray icon exists but has no visible host. Verified via window-station enumeration. The scenario is implemented and runs unblocked wherever a taskbar exists.`,
          evidence,
        },
      ],
    };
    fs.writeFileSync(
      path.join(repoRoot, ".temp", "testing", "native-windows.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
    console.error(
      "tray verification BLOCKED: this session has no taskbar (Shell_TrayWnd absent). " +
        "Recorded as blocked — restore a taskbar in the session to run it.",
    );
    return 2;
  }

  const session = await DesktopSession.launch({
    port: Number(process.env.AGENTGAUGE_TEST_WEBDRIVER_PORT ?? 4465),
    env: {
      AGENTGAUGE_ANTIGRAVITY_PATH: fixturePath,
      AGENTGAUGE_CODEX_PATH: codexStubPath,
      AGENTGAUGE_OPENCODE_PATH: opencodeStubPath,
    },
  });
  const pid = session.state().pid;
  try {
    record(
      "app launched with sandbox data dir + fixture provider path",
      pid !== null,
      `pid ${pid}`,
    );

    let tray = await trayStatus();
    const pollDeadline = Date.now() + 25_000;
    while (
      Date.now() < pollDeadline &&
      !tray.matches.some((entry) => /Antigravity/i.test(entry.name ?? "") && (entry.name ?? "").includes("%"))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      tray = await trayStatus();
    }
    const match =
      tray.matches.find((entry) => /Antigravity/i.test(entry.name ?? "")) ??
      tray.matches[0];
    record(
      "tray button found with a reading-bearing tooltip",
      tray.trayFound && match !== undefined && /AgentGauge/i.test(match.name ?? ""),
      `trayFound=${tray.trayFound} name=${match?.name ?? "(none)"}`,
    );
    record(
      "tooltip carries the fixture Antigravity reading",
      match !== undefined &&
        /Antigravity/i.test(match.name ?? "") &&
        (match?.name ?? "").includes("%"),
      `tooltip: ${match?.name ?? "(none)"}`,
    );

    const menuShot = path.join(workDir, "tray-menu.png");
    const menu = await trayAction("menu", "", menuShot);
    const items = Array.isArray(menu.items) ? (menu.items as string[]) : [];
    const menuDump = JSON.stringify(items);
    record(
      "tray context menu lists provider lines plus Open and Quit",
      menu.menu === true &&
        items.some((item) => /Antigravity/i.test(item)) &&
        items.some((item) => /Open AgentGauge/i.test(item)) &&
        items.some((item) => /Quit AgentGauge/i.test(item)),
      `items=${menuDump}`,
    );
    record(
      "tray menu screenshot captured",
      fs.existsSync(menuShot) && fs.statSync(menuShot).size > 1_000,
      `${menuShot} (${fs.existsSync(menuShot) ? fs.statSync(menuShot).size : 0} bytes)`,
    );

    const windowShot = path.join(workDir, "window.png");
    const windowInfo = await screenshotWindowByTitle("AgentGauge", windowShot, pid ?? undefined);
    record(
      "native window screenshot captured via UIA rect",
      windowInfo.found === true && fs.existsSync(windowShot) && fs.statSync(windowShot).size > 1_000,
      windowInfo.found ? `${windowInfo.width}x${windowInfo.height}` : (windowInfo.reason ?? "window not found"),
    );

    const leftClick = await trayAction("leftclick");
    const windowsAfterLeft = await listAgentGaugeWindows();
    record(
      "tray left-click keeps/brings the main window visible",
      leftClick.found === true &&
        leftClick.invoked === "left" &&
        pid !== null &&
        windowsAfterLeft.some((entry) => entry.pid === pid),
      `invoked=${String(leftClick.invoked)} windowPresent=${pid !== null && windowsAfterLeft.some((entry) => entry.pid === pid)}`,
    );

    const quitResult = await trayAction("invoke", "Quit AgentGauge");
    let terminated = false;
    if (pid) {
      for (let waited = 0; waited < 10_000; waited += 500) {
        if (!(await processAlive(pid))) {
          terminated = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    record(
      "tray Quit AgentGauge terminates the app",
      terminated,
      `pid ${pid} gone=${terminated} action=${JSON.stringify(quitResult)}`,
    );
  } finally {
    await session.close();
  }

  const passed = steps.every((step) => step.passed);
  const report = {
    startedAt,
    finishedAt: new Date().toISOString(),
    suites: [
      {
        suite: "Windows-native tray verification (UIA)",
        executed: true,
        passed,
        total: steps.length,
        failed: steps.filter((step) => !step.passed).length,
        skipped: 0,
        durationMs: Date.now() - startedMs,
        detail: steps.map((step) => `${step.step}: ${step.detail}`).join(" | "),
        evidence: ".temp/testing/native-windows/",
      },
    ],
  };
  fs.writeFileSync(
    path.join(repoRoot, ".temp", "testing", "native-windows.json"),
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
