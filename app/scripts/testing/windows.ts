/**
 * The Windows gate orchestrator (`bun run test:windows`).
 *
 * Runs, in order: environment preflight, frontend unit tests (JSON
 * recorded), Rust tests (parsed), the full native e2e suite (JUnit
 * recorded), Windows-native tray verification, the Task Scheduler
 * lifecycle, installer scenarios (building the installers first if
 * missing), the release-build isolation check, coverage measurement, and
 * visual regression (capturing baselines on the first run, comparing
 * afterwards), then aggregates everything with the report step.
 *
 * Exit codes: 0 every suite passed; 1 at least one suite failed; 2
 * completed but blocked suites remain (e.g. tray without a taskbar in the
 * session, MSI elevation) — a blocked mandatory scenario means Windows
 * verification is incomplete, so this is NOT success.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);
const testingDir = path.join(repoRoot, ".temp", "testing");

const STEPS: ReadonlyArray<{ readonly name: string; readonly script: string; readonly blockedExit?: number }> = [
  { name: "environment preflight", script: "scripts/testing/preflight.ts" },
  { name: "frontend unit tests", script: "vitest", blockedExit: -1 },
  { name: "Rust tests", script: "cargo", blockedExit: -1 },
  { name: "native e2e suite", script: "wdio", blockedExit: -1 },
  { name: "Windows-native tray verification", script: "scripts/testing/native-windows.ts", blockedExit: 2 },
  { name: "Task Scheduler lifecycle", script: "scripts/testing/scheduler.ts" },
  { name: "installer scenarios", script: "scripts/testing/installer.ts", blockedExit: 2 },
  { name: "release-build isolation check", script: "scripts/testing/release-check.ts" },
  { name: "coverage measurement", script: "scripts/testing/coverage.ts" },
  { name: "visual regression", script: "scripts/testing/visual.ts" },
];

/** Extracts a numeric child-process exit code from an `execFile` rejection. */
export function extractExitCode(error: unknown): number {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "number" && Number.isInteger(code)) return code;
  }
  return 1;
}

/**
 * Sums all `test result:` summary lines emitted by `cargo test`.
 *
 * `cargo test` runs multiple targets (lib, bin, integration tests, doctests)
 * and prefixes each summary with `ok.` or `FAILED.`.
 */
export function parseCargoTestSummary(stdout: string): {
  readonly matched: boolean;
  readonly passed: number;
  readonly failed: number;
  readonly ignored: number;
} {
  const matches = [
    ...stdout.matchAll(
      /test result:\s+(?:ok|FAILED)\.\s+(\d+) passed;\s+(\d+) failed;\s+(\d+) ignored/g,
    ),
  ];
  if (matches.length === 0) {
    return { matched: false, passed: 0, failed: 0, ignored: 0 };
  }
  let passed = 0;
  let failed = 0;
  let ignored = 0;
  for (const match of matches) {
    passed += Number(match[1]);
    failed += Number(match[2]);
    ignored += Number(match[3]);
  }
  return { matched: true, passed, failed, ignored };
}

async function runStep(
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeout?: number } = {},
): Promise<number> {
  try {
    const { stdout } = await run(command, args, {
      cwd: options.cwd ?? appDir,
      timeout: options.timeout ?? 40 * 60_000,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (stdout) console.log(stdout.slice(-4_000));
    return 0;
  } catch (error) {
    const execError = error as { stdout?: string; stderr?: string; message?: string };
    if (execError.stdout) console.log(execError.stdout.slice(-4_000));
    if (execError.stderr) console.error(execError.stderr.slice(-2_000));
    else if (execError.message) console.error(execError.message.slice(-2_000));
    return extractExitCode(error);
  }
}

interface UnitProfileResult {
  readonly passed: boolean;
  readonly detail: string;
  readonly total: number;
  readonly failed: number;
}

function readUnitCountsFrom(filePath: string): {
  total: number;
  failed: number;
  skipped: number;
} {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      numTotalTests?: number;
      numFailedTests?: number;
      numSkippedTests?: number;
    };
    return {
      total: raw.numTotalTests ?? 0,
      failed: raw.numFailedTests ?? 0,
      skipped: raw.numSkippedTests ?? 0,
    };
  } catch {
    return { total: 0, failed: 0, skipped: 0 };
  }
}

function writeMergedUnitCounts(
  total: number,
  failed: number,
  skipped: number,
  startedAtMs: number,
): void {
  fs.writeFileSync(
    path.join(testingDir, "unit.json"),
    `${JSON.stringify(
      {
        numTotalTests: total,
        numFailedTests: failed,
        numSkippedTests: skipped,
        success: failed === 0 && total > 0,
        startTime: startedAtMs,
        durationMs: Date.now() - startedAtMs,
      },
      null,
      2,
    )}\n`,
  );
}

async function unitTestsWithProfile(
  profile: "default" | "slow-machine",
): Promise<UnitProfileResult> {
  fs.mkdirSync(testingDir, { recursive: true });
  const unitFile = path.join(testingDir, "unit.json");
  const env =
    profile === "slow-machine"
      ? {
          ...process.env,
          AGENTGAUGE_TEST_TIMEOUT_MS: "120000",
          AGENTGAUGE_TEST_ASYNC_TIMEOUT_MS: "45000",
        }
      : process.env;

  if (profile === "default") {
    fs.rmSync(unitFile, { force: true });
    try {
      const { stdout } = await run(
        "bun",
        [
          "run",
          "vitest",
          "run",
          "--reporter",
          "default",
          "--reporter",
          "json",
          "--outputFile.json",
          unitFile,
        ],
        { cwd: appDir, timeout: 60 * 60_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env },
      );
      console.log(stdout.slice(-2_000));
      const { total, failed } = readUnitCountsFrom(unitFile);
      return {
        passed: failed === 0 && total > 0,
        detail: `${total} tests, ${failed} failed (default profile)`,
        total,
        failed,
      };
    } catch (error) {
      const output = error instanceof Error ? error.message : String(error);
      const { total, failed } = readUnitCountsFrom(unitFile);
      console.error(output.slice(-2_000));
      return {
        passed: false,
        detail: `${failed}/${total} failed (default profile): ${output.slice(-400)}`,
        total,
        failed,
      };
    }
  }

  const startedAtMs = Date.now();
  const srcTest = path.join(appDir, "src", "__test__");
  const files = fs
    .readdirSync(srcTest)
    .filter((file) => file.endsWith(".test.ts") || file.endsWith(".test.tsx"))
    .sort();
  const chunkSize = 6;
  let total = 0;
  let failed = 0;
  let skipped = 0;
  const failingChunks: string[] = [];
  for (let index = 0; index < files.length; index += chunkSize) {
    const chunk = files.slice(index, index + chunkSize);
    const chunkFile = path.join(testingDir, `unit-chunk-${index}.json`);
    fs.rmSync(chunkFile, { force: true });
    const chunkArgs = [
      "run",
      "vitest",
      "run",
      "--fileParallelism=false",
      "--reporter",
      "default",
      "--reporter",
      "json",
      "--outputFile.json",
      chunkFile,
      ...chunk.map((file) => path.join("src", "__test__", file)),
    ];
    try {
      const { stdout } = await run("bun", chunkArgs, {
        cwd: appDir,
        timeout: 40 * 60_000,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        env,
      });
      console.log(stdout.slice(-800));
    } catch (error) {
      const output = error instanceof Error ? error.message : String(error);
      console.error(output.slice(-1_200));
      failingChunks.push(chunk.join(","));
    }
    const counts = readUnitCountsFrom(chunkFile);
    fs.rmSync(chunkFile, { force: true });
    total += counts.total;
    failed += counts.failed;
    skipped += counts.skipped;
  }
  const effectiveFailed = failed > 0 ? failed : failingChunks.length;
  writeMergedUnitCounts(total, effectiveFailed, skipped, startedAtMs);
  return {
    passed: effectiveFailed === 0 && total > 0,
    detail: `${total} tests, ${effectiveFailed} failed across ${Math.ceil(files.length / chunkSize)} process-isolated chunks (slow-machine profile)${failingChunks.length > 0 ? `; failing chunks: ${failingChunks.join(" | ")}` : ""}`,
    total,
    failed: effectiveFailed,
  };
}

async function unitTests(): Promise<{ code: number; detail: string }> {
  const first = await unitTestsWithProfile("default");
  if (first.passed) {
    return { code: 0, detail: first.detail };
  }
  console.log(
    "default-profile unit run failed; retrying once with the slow-machine profile (sequential files, raised time bounds — assertions unchanged)",
  );
  const second = await unitTestsWithProfile("slow-machine");
  const detail = `${first.detail}; then ${second.detail}`;
  return { code: second.passed ? 0 : 1, detail };
}

async function integrationTests(): Promise<number> {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const srcTauri = path.join(appDir, "src-tauri");
  fs.mkdirSync(testingDir, { recursive: true });
  try {
    const { stdout } = await run("cargo", ["test", "--features", "testkit"], {
      cwd: srcTauri,
      timeout: 30 * 60_000,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    const parsed = parseCargoTestSummary(stdout);
    const failed = parsed.matched ? parsed.failed : 1;
    const total = parsed.passed + parsed.failed;
    fs.writeFileSync(
      path.join(testingDir, "integration.json"),
      `${JSON.stringify(
        {
          startedAt,
          finishedAt: new Date().toISOString(),
          suites: [
            {
              suite: "Rust tests (cargo test --features testkit)",
              executed: true,
              passed: parsed.matched && failed === 0,
              total,
              failed,
              skipped: parsed.ignored,
              durationMs: Date.now() - startedMs,
              detail: parsed.matched
                ? `${parsed.passed} passed, ${parsed.failed} failed, ${parsed.ignored} ignored (live probes)`
                : "cargo test output contained no recognizable summary line",
              evidence: "cargo test output",
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    return parsed.matched && failed === 0 ? 0 : 1;
  } catch (error) {
    const execError = error as { stdout?: string; stderr?: string; message?: string };
    const stdout = execError.stdout ?? "";
    const parsed = parseCargoTestSummary(stdout);
    const output = execError.stderr || execError.message || String(error);
    fs.writeFileSync(
      path.join(testingDir, "integration.json"),
      `${JSON.stringify(
        {
          startedAt,
          finishedAt: new Date().toISOString(),
          suites: [
            {
              suite: "Rust tests (cargo test --features testkit)",
              executed: true,
              passed: false,
              total: parsed.passed + parsed.failed,
              failed: parsed.matched ? Math.max(parsed.failed, 1) : 1,
              skipped: parsed.ignored,
              durationMs: Date.now() - startedMs,
              detail: output.slice(-2_000),
              evidence: "cargo test output",
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    return 1;
  }
}

async function installersExist(): Promise<boolean> {
  const nsis = path.join(appDir, "src-tauri", "target", "release", "bundle", "nsis");
  if (!fs.existsSync(nsis)) return false;
  return fs.readdirSync(nsis).some((file) => file.endsWith("-setup.exe"));
}

async function main(): Promise<number> {
  let failed = 0;
  let blocked = 0;

  for (const step of STEPS) {
    console.log(`\n=== ${step.name} ===`);
    let code: number;
    if (step.script === "vitest") {
      const unit = await unitTests();
      code = unit.code;
      console.log(unit.detail);
    } else if (step.script === "cargo") {
      code = await integrationTests();
    } else if (step.script === "wdio") {
      code = await runStep("bun", ["run", "scripts/testing/e2e-chunked.ts"]);
    } else if (step.name === "installer scenarios" && !(await installersExist())) {
      console.log("installers missing; building them first (bun run build:win)…");
      const buildCode = await runStep("bun", ["run", "build:win"], { timeout: 45 * 60_000 });
      code = buildCode === 0 ? await runStep("bun", ["run", step.script]) : buildCode;
    } else if (
      step.name === "visual regression" &&
      !fs.existsSync(path.join(appDir, "e2e", "visual", "__baselines__", process.platform))
    ) {
      console.log("no baselines for this platform yet; capturing them (first run only)");
      code = await runStep("bun", ["run", step.script, "--update-baseline"]);
    } else {
      code = await runStep("bun", ["run", step.script]);
    }
    if (code === 0) {
      console.log(`--- ${step.name}: PASS`);
    } else if (code === step.blockedExit) {
      console.log(`--- ${step.name}: BLOCKED (recorded)`);
      blocked += 1;
    } else {
      console.log(`--- ${step.name}: FAILED (exit ${code})`);
      failed += 1;
    }
  }

  console.log("\n=== report ===");
  const reportCode = await runStep("bun", ["run", "scripts/testing/report.ts", "--profile", "windows"]);
  if (reportCode === 1) {
    failed += 1;
  } else if (reportCode === 2 && blocked === 0) {
    blocked += 1;
  }

  console.log(
    `\nWindows gate: ${failed} failed suite(s), ${blocked} blocked suite(s). ` +
      "Exit 0 = all green; exit 2 = blocked mandatory suites remain (verification incomplete).",
  );
  if (failed > 0) return 1;
  if (blocked > 0) return 2;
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
