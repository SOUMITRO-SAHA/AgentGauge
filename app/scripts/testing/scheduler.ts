/**
 * Task Scheduler lifecycle scenario for a test-owned task.
 *
 * Mirrors the registration shape `modules/background/agent.rs` uses — ONLOGON
 * trigger for the current user, no execution-time limit, restart on failure —
 * under a uniquely named task (`AgentGaugeBackground-E2E-<run>`), drives
 * start/stop/unregister, and removes everything it created. The production
 * `AgentGaugeBackground` task is only ever read, never written.
 *
 * The action is a fixture `.cmd` that writes a heartbeat file, so a run is
 * proven by the file appearing — no AgentGauge binary and no provider is
 * involved. Writes `.temp/testing/scheduler.json` for the report step.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { taskInfo, taskControl } from "../../e2e/lib/windows-native.js";

const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);
const workDir = path.join(repoRoot, ".temp", "testing", "scheduler");

interface ScenarioStep {
  readonly step: string;
  readonly passed: boolean;
  readonly detail: string;
}

async function main(): Promise<number> {
  if (process.platform !== "win32") {
    console.error("the Task Scheduler scenario is Windows-only");
    return 2;
  }
  fs.mkdirSync(workDir, { recursive: true });

  const runId = Date.now();
  const taskName = `AgentGaugeBackground-E2E-${runId}`;
  const actionScript = path.join(workDir, `heartbeat-${runId}.cmd`);
  const heartbeat = path.join(workDir, `heartbeat-${runId}.txt`);
  if (fs.existsSync(heartbeat)) fs.rmSync(heartbeat);

  fs.writeFileSync(
    actionScript,
    `@echo off\r\necho beat %DATE% %TIME% > "${heartbeat}"\r\n`,
  );

  const steps: ScenarioStep[] = [];
  const record = (step: string, passed: boolean, detail: string) => {
    steps.push({ step, passed, detail });
    console.log(`${passed ? "PASS" : "FAIL"} ${step}: ${detail}`);
  };

  const productionBefore = await taskInfo("AgentGaugeBackground");

  const registerScript = path.join(workDir, `register-${runId}.ps1`);
  fs.writeFileSync(
    registerScript,
    `
$action = New-ScheduledTaskAction -Execute '${actionScript.replace(/'/g, "''")}'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName '${taskName.replace(/'/g, "''")}' -Action $action -Trigger $trigger -Settings $settings | Out-Null
Write-Output 'registered'
`,
  );
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  try {
    await run("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", registerScript], { timeout: 60_000, windowsHide: true });
    record("register ONLOGON task (Register-ScheduledTask, unelevated)", true, taskName);
  } catch (error) {
    record("register ONLOGON task", false, error instanceof Error ? error.message : String(error));
  }

  let info = await taskInfo(taskName);
  record(
    "task is registered with an ONLOGON trigger",
    info.exists && info.logonTrigger,
    `exists=${info.exists} logonTrigger=${info.logonTrigger} state=${info.state}`,
  );
  record(
    "task action points at the fixture heartbeat script",
    info.taskToRun.includes(actionScript),
    info.taskToRun,
  );

  await taskControl(taskName, "start");
  let heartbeatAppeared = false;
  for (let waited = 0; waited < 15_000; waited += 500) {
    if (fs.existsSync(heartbeat)) {
      heartbeatAppeared = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  record("manual Start-ScheduledTask runs the action", heartbeatAppeared, heartbeatAppeared ? fs.readFileSync(heartbeat, "utf8").trim() : "no heartbeat within 15s");

  await taskControl(taskName, "unregister");
  info = await taskInfo(taskName);
  record("unregister removes the test-owned task", !info.exists, `exists=${info.exists}`);

  const productionAfter = await taskInfo("AgentGaugeBackground");
  record(
    "production AgentGaugeBackground task untouched",
    productionBefore.exists === productionAfter.exists &&
      productionBefore.taskToRun === productionAfter.taskToRun,
    `before="${productionBefore.taskToRun}" after="${productionAfter.taskToRun}"`,
  );

  const report = {
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    suites: [
      {
        suite: "Task Scheduler lifecycle (test-owned task)",
        executed: true,
        passed: steps.every((step) => step.passed),
        total: steps.length,
        failed: steps.filter((step) => !step.passed).length,
        skipped: 0,
        durationMs: 0,
        detail: steps.map((step) => `${step.step}: ${step.detail}`).join(" | "),
        evidence: ".temp/testing/scheduler/",
      },
    ],
  };
  fs.writeFileSync(
    path.join(repoRoot, ".temp", "testing", "scheduler.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );

  for (const file of fs.readdirSync(workDir)) {
    if (file.includes(String(runId))) fs.rmSync(path.join(workDir, file), { force: true });
  }

  return report.suites[0]?.passed ? 0 : 1;
}

process.exitCode = await main();
