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
 * - reads the exact ordered spec list from `e2e/wdio.conf.ts` so non-suite
 *   specs (`audit.e2e.ts`, `visual/screens.e2e.ts`) are never pulled in;
 * - runs every feature spec in its own wdio invocation with a freshly wiped
 *   sandbox and fresh app process;
 * - bounds each file with a hard timeout, awaits process-tree termination on
 *   expiry, and retries a timed-out file once before recording it failed;
 * - writes per-file logs and JUnit XML using path-derived slugs (preventing
 *   duplicate-basename collisions) and aggregates into `.temp/testing/native.json`.
 *
 * Exit code 1 when any file stays failing after its retry.
 */

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { E2E_SPEC_FILES } from "../../e2e/specs-list.js";

const run = promisify(execFile);
const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);

const FILE_TIMEOUT_MS = 25 * 60_000;
const ANSI_CSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

interface FileResult {
  readonly file: string;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly detail: string;
}

/** Returns the ordered e2e spec list declared in `e2e/specs-list.ts`, relative to `app/`. */
export function configuredSpecs(): readonly string[] {
  return E2E_SPEC_FILES.map((specPath) =>
    path.relative(appDir, path.resolve(appDir, specPath)).split(path.sep).join("/"),
  );
}

/** Derives a collision-free artifact filename slug from an app-relative spec path. */
export function specArtifactSlug(relativeFile: string): string {
  const normalized = relativeFile.split(path.sep).join("/");
  const trimmed = normalized
    .replace(/^e2e\/specs\//, "")
    .replace(/\.e2e\.ts$/, "");
  return trimmed.replace(/[^a-zA-Z0-9._-]+/g, "-");
}

/**
 * Parses wdio's `Spec Files:` summary line.
 *
 * `@wdio/cli` omits the `N failed,` segment whenever zero specs failed, so the
 * failed count is optional and defaults to `0`.
 */
export function parseWdioSummary(
  rawOutput: string,
  exitCode: number | null,
): { passed: boolean; detail: string } {
  const plain = rawOutput.replace(ANSI_CSI_PATTERN, "");
  const matches = [
    ...plain.matchAll(
      /Spec Files:\s*(\d+) passed(?:,\s*(\d+) retries)?(?:,\s*(\d+) failed)?(?:,\s*(\d+) skipped)?,\s*(\d+) total/g,
    ),
  ];
  const summary = matches[matches.length - 1];
  if (summary) {
    const passedCount = Number(summary[1]);
    const failedCount = Number(summary[3] ?? 0);
    return {
      passed: failedCount === 0 && passedCount > 0 && exitCode === 0,
      detail: `${passedCount} passed, ${failedCount} failed`,
    };
  }
  return {
    passed: false,
    detail: `exit ${exitCode}: ${plain.slice(-300).replace(/\s+/g, " ")}`,
  };
}

async function killTree(pid: number | undefined): Promise<void> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    await run("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      timeout: 15_000,
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      return;
    }
  }
}

function runFile(
  file: string,
  timeoutMs: number,
): Promise<{ passed: boolean; detail: string; durationMs: number }> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const slug = specArtifactSlug(file);
    const junitDir = path.join(repoRoot, ".temp", "testing", "junit");
    fs.rmSync(path.join(junitDir, "wdio.xml"), { force: true });

    const child = spawn(
      process.execPath,
      ["run", "wdio", "run", "./e2e/wdio.conf.ts", "--spec", `./${file.split(path.sep).join("/")}`],
      {
        cwd: appDir,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    let settled = false;
    const capture = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > 400_000) output = output.slice(-200_000);
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);

    const writeLog = (raw: string) => {
      const plain = raw.replace(ANSI_CSI_PATTERN, "");
      const logsDir = path.join(repoRoot, ".temp", "testing", "e2e-files");
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(path.join(logsDir, `${slug}.log`), plain);
    };

    const timer = setTimeout(async () => {
      if (settled) return;
      settled = true;
      writeLog(output);
      await killTree(child.pid);
      resolve({
        passed: false,
        detail: `timed out after ${Math.round(timeoutMs / 60_000)} min; last output: ${output
          .replace(ANSI_CSI_PATTERN, "")
          .slice(-300)
          .replace(/\s+/g, " ")}`,
        durationMs: Date.now() - startedAt,
      });
    }, timeoutMs);

    child.once("exit", (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      writeLog(output);
      const parsed = parseWdioSummary(output, code);
      resolve({
        passed: parsed.passed,
        detail: parsed.detail,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

async function main(): Promise<number> {
  const startedAt = new Date().toISOString();
  console.log("building the e2e binary once for the whole chunked run…");
  await run("bun", ["run", "e2e:build"], {
    cwd: appDir,
    timeout: 20 * 60_000,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });

  const files = configuredSpecs();
  console.log(`${files.length} spec files to run.`);
  const results: FileResult[] = [];
  const junitDir = path.join(repoRoot, ".temp", "testing", "junit");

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
    if (fs.existsSync(junitDir)) {
      const slug = specArtifactSlug(file);
      const target = path.join(junitDir, `wdio-${slug}.xml`);
      const latest = path.join(junitDir, "wdio.xml");
      if (fs.existsSync(latest)) fs.renameSync(latest, target);
    }
  }

  const failedFiles = results.filter((result) => !result.passed);
  const report = {
    startedAt,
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
          .map(
            (result) =>
              `${specArtifactSlug(result.file)}: ${result.passed ? "PASS" : "FAIL"} (${result.detail})`,
          )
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
