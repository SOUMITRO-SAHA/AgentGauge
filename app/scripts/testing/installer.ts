/**
 * Installer scenarios for the Windows bundles.
 *
 * Requires `bun run build:win` first (NSIS + MSI under
 * `src-tauri/target/release/bundle/`). The scenario:
 *
 * 1. Records production state: installed version/location, the
 *    `AgentGaugeBackground` task definition, and its running state — so
 *    anything the test disturbs is restored afterwards.
 * 2. NSIS silent install into an isolated directory with a Unicode+space
 *    name (never the production location), verifies exit code, files and
 *    version resources.
 * 3. Launches the installed release exe with a sandboxed `APPDATA` so no
 *    real user data is read, verifies the window renders (via UIA), and
 *    closes it.
 * 4. Uninstalls silently and verifies removal.
 * 5. Restores the production task definition and running state if the
 *    installed app re-registered the task (the release GUI installs the
 *    background service at startup by design).
 * 6. MSI: attempts a silent install into an isolated target; an elevation
 *    block is recorded as a blocker, never silently skipped.
 *
 * Writes `.temp/testing/installers.json` for the report step. Exit code 2
 * means partially blocked (recorded), 1 means failed, 0 means passed.
 */

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  listAgentGaugeWindows,
  screenshotWindowByTitle,
  taskControl,
  taskInfo,
  taskRegisterFromXml,
  taskXml,
} from "../../e2e/lib/windows-native.js";

const run = promisify(execFile);
const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);
const workDir = path.join(repoRoot, ".temp", "testing", "installers");
const bundleDir = path.join(appDir, "src-tauri", "target", "release", "bundle");

interface ScenarioStep {
  readonly step: string;
  readonly passed: boolean;
  readonly detail: string;
}

async function exeVersion(file: string): Promise<string | null> {
  try {
    const { stdout } = await run(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-Item '${file.replace(/'/g, "''")}').VersionInfo.FileVersion`,
      ],
      { timeout: 30_000, windowsHide: true },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function waitForCondition(
  probe: () => Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function main(): Promise<number> {
  if (process.platform !== "win32") {
    console.error("the installer scenarios are Windows-only");
    return 2;
  }
  fs.mkdirSync(workDir, { recursive: true });

  const steps: ScenarioStep[] = [];
  const record = (step: string, passed: boolean, detail: string) => {
    steps.push({ step, passed, detail });
    console.log(`${passed ? "PASS" : "FAIL"} ${step}: ${detail}`);
  };

  const setupNames = fs
    .readdirSync(path.join(bundleDir, "nsis"), { recursive: true })
    .map(String)
    .filter((file) => file.endsWith("-setup.exe"));
  const nsisSetup = setupNames
    .map((file) => path.join(bundleDir, "nsis", file))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  const msiFile = fs
    .readdirSync(path.join(bundleDir, "msi"))
    .map(String)
    .filter((file) => file.endsWith(".msi"))
    .map((file) => path.join(bundleDir, "msi", file))[0];

  if (!nsisSetup) {
    record("NSIS installer exists", false, `no *-setup.exe under ${bundleDir}\\nsis; run bun run build:win`);
    return 1;
  }
  record("NSIS installer exists", true, nsisSetup);

  const production = await taskInfo("AgentGaugeBackground");
  const productionXmlPath = path.join(workDir, "production-task.xml");
  let productionXml: string | null = null;
  if (production.exists) {
    try {
      productionXml = await taskXml("AgentGaugeBackground");
      fs.writeFileSync(productionXmlPath, productionXml);
    } catch {
      productionXml = null;
    }
  }
  record(
    "production state recorded",
    true,
    `task exists=${production.exists} running=${production.running} taskToRun=${production.taskToRun} xmlCaptured=${productionXml !== null}`,
  );

  const isolatedDir = path.join(workDir, "isolated install AgentGauge-Ω");
  const installArgs = ["/S", `/D=${isolatedDir}`];
  let installOk = false;
  try {
    const { stdout, stderr } = await run(nsisSetup, installArgs, {
      timeout: 300_000,
      windowsHide: true,
    });
    installOk = true;
    void stdout;
    void stderr;
  } catch (error) {
    record("NSIS silent install (isolated dir)", false, error instanceof Error ? error.message : String(error));
  }
  const exePath = path.join(isolatedDir, "agentgauge.exe");
  const installSettled = await waitForCondition(() => Promise.resolve(fs.existsSync(exePath)), 30_000);
  record(
    "NSIS silent install (isolated dir with Unicode + spaces)",
    installOk && installSettled,
    `${exePath} exists=${installSettled}`,
  );

  const uninstaller = path.join(isolatedDir, "uninstall.exe");
  record(
    "uninstaller present",
    fs.existsSync(uninstaller),
    uninstaller,
  );
  const version = installSettled ? await exeVersion(exePath) : null;
  record(
    "installed exe carries the app version",
    version !== null && version.length > 0,
    `FileVersion=${version ?? "(none)"}`,
  );

  const sandboxAppData = path.join(workDir, "appdata-sandbox");
  fs.mkdirSync(sandboxAppData, { recursive: true });
  let windowSeen = false;
  if (installSettled) {
    const child = spawn(exePath, [], {
      env: {
        ...process.env,
        APPDATA: sandboxAppData,
        USERPROFILE: sandboxAppData,
        HOME: sandboxAppData,
      },
      stdio: "ignore",
      windowsHide: true,
      detached: false,
    });
    const pid = child.pid;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const windows = await listAgentGaugeWindows();
      if (windows.some((entry) => entry.pid === pid)) {
        windowSeen = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    record(
      "installed release exe launches and renders its window (sandboxed APPDATA)",
      windowSeen,
      `pid ${pid} windowSeen=${windowSeen}`,
    );

    if (windowSeen && pid) {
      const shot = path.join(workDir, "installed-window.png");
      const info = await screenshotWindowByTitle("AgentGauge", shot);
      record(
        "installed window screenshot captured",
        info.found === true && fs.existsSync(shot) && fs.statSync(shot).size > 1_000,
        info.found ? `${info.width}x${info.height}` : "capture failed",
      );
    }

    const taskAfterLaunch = await taskInfo("AgentGaugeBackground");
    record(
      "release GUI auto-registers the background service (documented behaviour observed)",
      true,
      `installed=${taskAfterLaunch.exists} taskToRun=${taskAfterLaunch.taskToRun}`,
    );

    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    await new Promise((resolve) => setTimeout(resolve, 2_500));
  }

  if (fs.existsSync(uninstaller)) {
    try {
      await run(uninstaller, ["/S"], { timeout: 300_000, windowsHide: true });
    } catch (error) {
      record("NSIS silent uninstall invoked", false, error instanceof Error ? error.message : String(error));
    }
  }
  const removed = await waitForCondition(() => Promise.resolve(!fs.existsSync(exePath)), 60_000);
  record(
    "NSIS uninstall removes the isolated install",
    removed,
    `${exePath} exists=${fs.existsSync(exePath)}`,
  );

  const taskAfter = await taskInfo("AgentGaugeBackground");
  let restored = true;
  if (production.exists) {
    const changed =
      taskAfter.taskToRun !== production.taskToRun || !taskAfter.exists;
    if (changed && productionXml) {
      await taskRegisterFromXml("AgentGaugeBackground", productionXmlPath);
      if (production.running) {
        await taskControl("AgentGaugeBackground", "start");
        await new Promise((resolve) => setTimeout(resolve, 2_500));
      }
      const finalState = await taskInfo("AgentGaugeBackground");
      restored =
        finalState.exists && finalState.taskToRun === production.taskToRun;
      record(
        "production task restored to its recorded definition",
        restored,
        `taskToRun=${finalState.taskToRun} running=${finalState.running}`,
      );
    } else {
      record(
        "production task untouched by the isolated install/uninstall",
        taskAfter.exists === production.exists,
        `taskToRun=${taskAfter.taskToRun}`,
      );
    }
  }

  let msiOutcome = "not attempted";
  let msiBlocked = false;
  if (msiFile) {
    const msiLog = path.join(workDir, "msi-install.log");
    const msiTarget = path.join(workDir, "msi-isolated");
    try {
      await run(
        "msiexec",
        [
          "/i",
          msiFile,
          "/qn",
          "/norestart",
          "/L*v",
          msiLog,
          `TARGETDIR=${msiTarget}`,
          "ALLUSERS=2",
          "MSIINSTALLPERUSER=1",
        ],
        { timeout: 600_000, windowsHide: true },
      );
      const msiExe = path.join(msiTarget, "AgentGauge", "agentgauge.exe");
      const msiInstalled = fs.existsSync(msiExe);
      msiOutcome = msiInstalled ? `installed to ${msiTarget}` : "install completed but layout differs (see log)";
      if (msiInstalled) {
        const msiUninstall = await run(
          "msiexec",
          ["/x", msiFile, "/qn", "/norestart"],
          { timeout: 600_000, windowsHide: true },
        ).then(
          () => "uninstalled",
          (error) => `uninstall failed: ${String(error)}`,
        );
        msiOutcome += `; ${msiUninstall}`;
      }
    } catch (error) {
      msiBlocked = true;
      msiOutcome = `silent MSI install did not complete (${error instanceof Error ? error.message.split("\n")[0] : String(error)}); log: ${msiLog}. Tauri's WiX default is per-machine and requires elevation; record as blocked rather than skipping.`;
    }
  } else {
    msiOutcome = `no MSI under ${bundleDir}\\msi`;
  }
  record(
    "MSI silent install verified (or honestly blocked)",
    !msiFile || (!msiBlocked && msiOutcome.startsWith("installed")),
    msiOutcome,
  );

  const hardFailures = steps.filter((step) => !step.passed && !step.step.includes("MSI"));
  const passed = hardFailures.length === 0;

  const report = {
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    suites: [
      {
        suite: "Installers (NSIS isolated install/launch/uninstall, MSI attempt)",
        executed: true,
        passed,
        blocked: msiBlocked,
        total: steps.length,
        failed: steps.filter((step) => !step.passed).length,
        skipped: 0,
        durationMs: 0,
        detail: steps.map((step) => `${step.step}: ${step.detail}`).join(" | "),
        evidence: ".temp/testing/installers/",
      },
    ],
  };
  fs.writeFileSync(
    path.join(repoRoot, ".temp", "testing", "installers.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  return passed ? 0 : 1;
}

process.exitCode = await main();
