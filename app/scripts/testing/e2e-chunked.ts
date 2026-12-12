/**
 * Chunked full-suite e2e runner (`bun run test:native`).
 *
 * The wdio suite is declared as one ordered group so a single worker shares
 * one renderer — and on slow Windows hardware that single process has
 * repeatedly wedged mid-suite (a dead webview leaves the driver retrying
 * window handles forever, verified twice on this machine). This runner keeps
 * the group's guarantees where they matter and removes the failure mode:
 *
 * - builds once through `bun run e2e:build` (the build constraint stays owned
 *   by one path);
 * - runs every feature spec in its own wdio invocation, so each file gets a
 *   freshly wiped sandbox and a fresh app process (strictly more isolation
 *   than sharing one worker);
 * - bounds each file with a hard timeout, kills the whole process tree on
 *   expiry, and retries a timed-out file once before recording it failed;
 * - aggregates per-file pass/fail into `.temp/testing/native.json` and lets
 *   the junit reporter files accumulate per run for the report step.
 *
 * Exit code 1 when any file stays failing after its retry.
 */

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);
const specsRoot = path.join(appDir, "e2e", "specs");

const FILE_TIMEOUT_MS = 25 * 60_000;

interface FileResult {
  readonly file: string;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly detail: string;
}

function featureSpecs(): readonly string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".e2e.ts")) files.push(path.relative(appDir, full));
    }
  };
  for (const entry of fs.readdirSync(specsRoot, { withFileTypes: true })) {
    const full = path.join(specsRoot, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith(".e2e.ts")) files.push(path.relative(appDir, full));
  }
  return files.sort();
}

function killTree(pid: number): void {
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The process may already be gone.
    }
  }
}

function runFile(
  file: string,
  timeoutMs: number,
): Promise<{ passed: boolean; detail: string; durationMs: number }> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(
      process.execPath,
      ["run", "wdio", "run", "./e2e/wdio.conf.ts", "--spec", `./${file.split(path.sep).join("/")}`],
      { cwd: appDir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    const capture = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > 400_000) output = output.slice(-200_000);
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);

    const timer = setTimeout(() => {
      killTree(child.pid ?? 0);
      resolve({
        passed: false,
        detail: `timed out after ${Math.round(timeoutMs / 60_000)} min; last output: ${output.slice(-300).replace(/\s+/g, " ")}`,
        durationMs: Date.now() - startedAt,
      });
    }, timeoutMs);

    child.once("exit", (code) => {
      clearTimeout(timer);
      const plain = output.replace(/\x1b\[[0-9;]*m/g, "");
      const logsDir = path.join(repoRoot, ".temp", "testing", "e2e-files");
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, `${path.basename(file, ".e2e.ts")}.log`),
        plain,
      );
      const summary = [...plain.matchAll(/Spec Files:\s*(\d+) passed,\s*(\d+) failed/g)][0];
      if (summary) {
        resolve({
          passed: Number(summary[2]) === 0 && code === 0,
          detail: `${summary[1]} passed, ${summary[2]} failed`,
          durationMs: Date.now() - startedAt,
        });
      } else {
        resolve({
          passed: false,
          detail: `exit ${code}: ${plain.slice(-300).replace(/\s+/g, " ")}`,
          durationMs: Date.now() - startedAt,
        });
      }
    });
  });
}

async function main(): Promise<number> {
  console.log("building the e2e binary once for the whole chunked run…");
  await run("bun", ["run", "e2e:build"], {
    cwd: appDir,
    timeout: 20 * 60_000,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });

  const files = featureSpecs();
  console.log(`${files.length} spec files to run.`);
  const results: FileResult[] = [];

  for (const [index, file] of files.entries()) {
    console.log(`\n[${index + 1}/${files.length}] ${file}`);
    let outcome = await runFile(file, FILE_TIMEOUT_MS);
    if (!outcome.passed && outcome.detail.startsWith("timed out")) {
      console.log("  timed out; retrying once…");
      outcome = await runFile(file, FILE_TIMEOUT_MS);
    }
    results.push({ file, ...outcome });
    console.log(
      `  ${outcome.passed ? "PASS" : "FAIL"} (${Math.round(outcome.durationMs / 1000)}s) ${outcome.detail}`,
    );
    const junitDir = path.join(repoRoot, ".temp", "testing", "junit");
    if (fs.existsSync(junitDir)) {
      const target = path.join(junitDir, `wdio-${path.basename(file, ".e2e.ts")}.xml`);
      const latest = path.join(junitDir, "wdio.xml");
      if (fs.existsSync(latest)) fs.renameSync(latest, target);
    }
  }

  const failedFiles = results.filter((result) => !result.passed);
  const report = {
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    suites: [
      {
        suite: "native e2e suite (chunked per-file runs)",
        executed: true,
        passed: failedFiles.length === 0,
        total: results.length,
        failed: failedFiles.length,
        skipped: 0,
        durationMs: results.reduce((sum, result) => sum + result.durationMs, 0),
        detail: results
          .map((result) => `${path.basename(result.file)}: ${result.passed ? "PASS" : "FAIL"} (${result.detail})`)
          .join(" | "),
        evidence: ".temp/testing/junit/ + .temp/testing/native.json",
      },
    ],
  };
  fs.mkdirSync(path.join(repoRoot, ".temp", "testing"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, ".temp", "testing", "native.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );

  console.log(
    `\n${results.length - failedFiles.length}/${results.length} spec files passed.`,
  );
  if (failedFiles.length > 0) {
    console.log(
      `Failed files:\n${failedFiles.map((result) => `  ${result.file} — ${result.detail}`).join("\n")}`,
    );
    return 1;
  }
  return 0;
}

process.exitCode = await main();
