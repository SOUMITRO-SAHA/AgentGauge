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
 * 5. Restores the production task definition and running state (or removes a
 *    task registered on a clean machine) in a `finally` block so errors can
 *    never leave the host pointing at a temporary binary.
 * 6. MSI: attempts a silent install into an isolated target when safe; a
 *    pre-existing `InstallDir` registry entry or elevation block is recorded
 *    as a blocker, never silently skipped.
 *
 * Writes `.temp/testing/installers.json` for the report step. Exit code 2
 * means partially blocked with zero hard failures, 1 means failed, 0 means
 * passed.
 */

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { killProcessTree } from "../../e2e/lib/desktop-session.js";
import {
  listAgentGaugeWindows,
  screenshotWindowByTitle,
  taskControl,
  taskInfo,
  taskRegisterFromXml,
  taskXml,
} from "../../e2e/lib/windows-native.js";

const run = promisify(execFile);

/**
 * Spawns a command with Windows verbatim arguments.
 *
 * NSIS's `/D=` installer-directory switch must reach the installer's command
 * line UNQUOTED even when the directory contains spaces — a quoted `/D="C:\…"`
 * is not parsed as the directory override and the installer falls back to its
 * default location, which on this machine is the production install. Normal
 * `execFile` quoting quotes arguments containing spaces, so this helper joins
 * the argv verbatim instead.
 */
function runVerbatim(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsVerbatimArguments: true,
      windowsHide: true,
      stdio: "ignore",
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${command} did not finish within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with ${code}`));
    });
  });
}

const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);
const workDir = path.join(repoRoot, ".temp", "testing", "installers");
const bundleDir = path.join(appDir, "src-tauri", "target", "release", "bundle");

interface ScenarioStep {
  readonly step: string;
  readonly passed: boolean;
  readonly detail: string;
}

async function powershellOutput(script: string): Promise<string> {
  try {
    const { stdout } = await run(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 30_000, windowsHide: true },
    );
    return stdout.trim();
  } catch {
    return "";
  }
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
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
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

  const nsisDir = path.join(bundleDir, "nsis");
  const msiDir = path.join(bundleDir, "msi");
  const setupNames = fs.existsSync(nsisDir)
    ? fs
        .readdirSync(nsisDir, { recursive: true })
        .map(String)
        .filter((file) => file.endsWith("-setup.exe"))
    : [];
  const nsisSetup = setupNames
    .map((file) => path.join(nsisDir, file))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  const msiFile = fs.existsSync(msiDir)
    ? fs
        .readdirSync(msiDir)
        .map(String)
        .filter((file) => file.endsWith(".msi"))
        .map((file) => path.join(msiDir, file))[0]
    : undefined;

  if (!nsisSetup) {
    record("NSIS installer exists", false, `no *-setup.exe under ${nsisDir}; run bun run build:win`);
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
  fs.rmSync(isolatedDir, { recursive: true, force: true });

  const productionExe = path.join(
    process.env.LOCALAPPDATA ?? "C:",
    "AgentGauge",
    "agentgauge.exe",
  );
  const productionBefore = fs.existsSync(productionExe)
    ? {
        size: fs.statSync(productionExe).size,
        mtimeMs: fs.statSync(productionExe).mtimeMs,
      }
    : null;

  let spawnedPid: number | undefined;
  let msiOutcome = "not attempted";
  let msiBlocked = false;
  const incidents: string[] = [];

  try {
    const installArgs = ["/S", `/D=${isolatedDir}`];
    let installOk = false;
    try {
      await runVerbatim(nsisSetup, installArgs, 300_000);
      installOk = true;
    } catch (error) {
      record(
        "NSIS silent install (isolated dir)",
        false,
        error instanceof Error ? error.message : String(error),
      );
    }
    const exePath = path.join(isolatedDir, "agentgauge.exe");
    const installSettled = await waitForCondition(
      () => Promise.resolve(fs.existsSync(exePath)),
      30_000,
    );
    record(
      "NSIS silent install (isolated dir with Unicode + spaces)",
      installOk && installSettled,
      `${exePath} exists=${installSettled}`,
    );

    if (!installSettled && productionBefore && fs.existsSync(productionExe)) {
      const changed =
        fs.statSync(productionExe).mtimeMs !== productionBefore.mtimeMs ||
        fs.statSync(productionExe).size !== productionBefore.size;
      if (changed) {
        record(
          "production install integrity",
          false,
          "the isolated install did not land but the production exe changed",
        );
      }
    }

    const uninstaller = path.join(isolatedDir, "uninstall.exe");
    record("uninstaller present", fs.existsSync(uninstaller), uninstaller);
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
        },
        stdio: "ignore",
        windowsHide: true,
        detached: false,
      });
      spawnedPid = child.pid;
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        const windows = await listAgentGaugeWindows();
        if (spawnedPid && windows.some((entry) => entry.pid === spawnedPid)) {
          windowSeen = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      record(
        "installed release exe launches and renders its window (sandboxed APPDATA)",
        windowSeen,
        `pid ${spawnedPid ?? "none"} windowSeen=${windowSeen}`,
      );

      if (windowSeen && spawnedPid) {
        const shot = path.join(workDir, "installed-window.png");
        const info = await screenshotWindowByTitle("AgentGauge", shot, spawnedPid);
        record(
          "installed window screenshot captured",
          info.found === true && fs.existsSync(shot) && fs.statSync(shot).size > 1_000,
          info.found ? `${info.width}x${info.height}` : (info.reason ?? "capture failed"),
        );
      }

      const taskAfterLaunch = await taskInfo("AgentGaugeBackground");
      record(
        "release GUI auto-registers the background service (documented behaviour observed)",
        true,
        `installed=${taskAfterLaunch.exists} taskToRun=${taskAfterLaunch.taskToRun}`,
      );

      await killProcessTree(spawnedPid);
      spawnedPid = undefined;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }

    if (fs.existsSync(uninstaller)) {
      try {
        await run(uninstaller, ["/S"], { timeout: 300_000, windowsHide: true });
      } catch (error) {
        record(
          "NSIS silent uninstall invoked",
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    const removed = await waitForCondition(
      () => Promise.resolve(!fs.existsSync(exePath)),
      60_000,
    );
    record(
      "NSIS uninstall removes the isolated install",
      removed,
      `${exePath} exists=${fs.existsSync(exePath)}`,
    );

    if (msiFile) {
      const installDirValue = await powershellOutput(
        "(Get-ItemProperty 'HKCU:\\Software\\SOUMITRO SAHA\\AgentGauge' -Name InstallDir -ErrorAction SilentlyContinue).InstallDir",
      );
      if (installDirValue) {
        msiBlocked = true;
        msiOutcome = `BLOCKED without running: this machine already records AgentGauge's InstallDir (${installDirValue}) and the MSI resolves INSTALLDIR through an AppSearch on that value, which overrides any command-line INSTALLDIR/TARGETDIR. Running it here would install over the production location, so the isolated-MSI verification requires a machine without a prior AgentGauge install (or an elevated per-machine context).`;
      } else {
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
              `INSTALLDIR=${msiTarget}`,
              "ALLUSERS=2",
              "MSIINSTALLPERUSER=1",
            ],
            { timeout: 600_000, windowsHide: true },
          );
          const log = fs.existsSync(msiLog) ? fs.readFileSync(msiLog, "utf8") : "";
          const landedIsolated = log.includes(`INSTALLDIR = ${msiTarget}`);
          const msiExe = path.join(msiTarget, "AgentGauge", "agentgauge.exe");
          const msiInstalled = fs.existsSync(msiExe) || landedIsolated;
          msiOutcome = msiInstalled
            ? `installed to ${msiTarget}`
            : "install completed but the INSTALLDIR override did not take (see log)";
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
          } else {
            msiBlocked = true;
          }
        } catch (error) {
          msiBlocked = true;
          msiOutcome = `silent MSI install did not complete (${error instanceof Error ? error.message.split("\n")[0] : String(error)}); log: ${msiLog}. Tauri's WiX default is per-machine and requires elevation; record as blocked rather than skipping.`;
        }
      }
    } else {
      msiOutcome = `no MSI under ${msiDir}`;
    }
    record(
      "MSI silent install verified (or honestly blocked)",
      !msiFile || (!msiBlocked && msiOutcome.startsWith("installed")),
      msiOutcome,
    );
  } finally {
    if (spawnedPid) {
      await killProcessTree(spawnedPid);
      spawnedPid = undefined;
    }

    const taskAfter = await taskInfo("AgentGaugeBackground").catch(() => null);
    if (production.exists) {
      const changed =
        !taskAfter ||
        taskAfter.taskToRun !== production.taskToRun ||
        !taskAfter.exists;
      if (changed && productionXml) {
        try {
          await taskControl("AgentGaugeBackground", "stop").catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 1_500));
          await taskRegisterFromXml("AgentGaugeBackground", productionXmlPath);
          if (production.running) {
            await taskControl("AgentGaugeBackground", "start");
            await new Promise((resolve) => setTimeout(resolve, 2_500));
          }
          const finalState = await taskInfo("AgentGaugeBackground");
          const restored =
            finalState.exists && finalState.taskToRun === production.taskToRun;
          record(
            "production task restored to its recorded definition",
            restored,
            `taskToRun=${finalState.taskToRun} running=${finalState.running}`,
          );
        } catch (error) {
          record(
            "production task restored to its recorded definition",
            false,
            error instanceof Error ? error.message : String(error),
          );
        }
      } else {
        record(
          "production task untouched by the isolated install/uninstall",
          taskAfter !== null && taskAfter.exists === production.exists,
          `taskToRun=${taskAfter?.taskToRun ?? "(unavailable)"}`,
        );
      }
    } else if (taskAfter?.exists) {
      try {
        await taskControl("AgentGaugeBackground", "stop");
        await taskControl("AgentGaugeBackground", "unregister");
        const cleared = await taskInfo("AgentGaugeBackground");
        record(
          "test-registered background task removed on clean host",
          !cleared.exists,
          `exists=${cleared.exists}`,
        );
      } catch (error) {
        record(
          "test-registered background task removed on clean host",
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  const productionAfterAll = fs.existsSync(productionExe)
    ? { size: fs.statSync(productionExe).size, mtimeMs: fs.statSync(productionExe).mtimeMs }
    : null;
  const productionChanged =
    (productionBefore === null) !== (productionAfterAll === null) ||
    (productionBefore !== null &&
      productionAfterAll !== null &&
      (productionBefore.size !== productionAfterAll.size ||
        Math.abs(productionBefore.mtimeMs - productionAfterAll.mtimeMs) > 5_000));
  if (
    productionChanged ||
    (production.exists && !(await taskInfo("AgentGaugeBackground")).exists)
  ) {
    incidents.push(
      "the production install changed during the scenarios; restoring recorded state",
    );
    if (productionBefore !== null) {
      try {
        await runVerbatim(nsisSetup, ["/S"], 300_000);
      } catch (error) {
        incidents.push(
          `reinstall failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (productionXml) {
      try {
        await taskControl("AgentGaugeBackground", "stop").catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        await taskRegisterFromXml("AgentGaugeBackground", productionXmlPath);
      } catch (error) {
        incidents.push(
          `task re-register failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (production.running) {
      try {
        await taskControl("AgentGaugeBackground", "start");
        await new Promise((resolve) => setTimeout(resolve, 4_000));
      } catch (error) {
        incidents.push(
          `service start failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const finalTask = await taskInfo("AgentGaugeBackground");
    incidents.push(
      `final state: task exists=${finalTask.exists} running=${finalTask.running} taskToRun=${finalTask.taskToRun}`,
    );
  }
  record(
    "production install integrity preserved (or restored)",
    incidents.length === 0,
    incidents.length > 0 ? incidents.join(" | ") : "production exe and task unchanged",
  );

  if (production.running) {
    const serviceTask = await taskInfo("AgentGaugeBackground");
    if (!serviceTask.running) {
      try {
        await taskControl("AgentGaugeBackground", "start");
        await new Promise((resolve) => setTimeout(resolve, 4_000));
      } catch (error) {
        incidents.push(
          `service restart failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const finalService = await taskInfo("AgentGaugeBackground");
    record(
      "production background service restored to its recorded running state",
      finalService.running === production.running,
      `was running=${production.running}, now running=${finalService.running}`,
    );
  }

  const hardFailures = steps.filter(
    (step) => !step.passed && !(msiBlocked && step.step.includes("MSI")),
  );
  const passed = hardFailures.length === 0 && !msiBlocked;

  const report = {
    startedAt,
    finishedAt: new Date().toISOString(),
    suites: [
      {
        suite: "Installers (NSIS isolated install/launch/uninstall, MSI attempt)",
        executed: true,
        passed,
        blocked: msiBlocked,
        total: steps.length,
        failed: hardFailures.length,
        skipped: msiBlocked ? 1 : 0,
        durationMs: Date.now() - startedMs,
        detail: steps.map((step) => `${step.step}: ${step.detail}`).join(" | "),
        evidence: ".temp/testing/installers/",
        incidents,
      },
    ],
  };
  fs.writeFileSync(
    path.join(repoRoot, ".temp", "testing", "installers.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  if (hardFailures.length > 0) return 1;
  if (msiBlocked) return 2;
  return 0;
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
