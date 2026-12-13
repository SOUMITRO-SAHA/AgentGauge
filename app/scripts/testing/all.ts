/**
 * The cross-platform quick gate (`bun run test:all`).
 *
 * Preflight → frontend unit tests (JSON recorded) → Rust tests (parsed) →
 * full native e2e suite → report (`--profile quick`). Platform-specific
 * scenarios (tray, Task Scheduler, installers, release check, visual
 * baselines) belong to `test:windows` / the future macOS leg.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { parseCargoTestSummary } from "./windows.js";

const run = promisify(execFile);
const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);
const testingDir = path.join(repoRoot, ".temp", "testing");

async function runRustStage(): Promise<boolean> {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  fs.mkdirSync(testingDir, { recursive: true });
  try {
    const { stdout } = await run("cargo", ["test", "--features", "testkit"], {
      cwd: path.join(appDir, "src-tauri"),
      timeout: 45 * 60_000,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    console.log(stdout.slice(-2_500));
    const parsed = parseCargoTestSummary(stdout);
    const passed = parsed.matched && parsed.failed === 0;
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
              passed,
              total: parsed.passed + parsed.failed,
              failed: parsed.matched ? parsed.failed : 1,
              skipped: parsed.ignored,
              durationMs: Date.now() - startedMs,
              detail: parsed.matched
                ? `${parsed.passed} passed, ${parsed.failed} failed, ${parsed.ignored} ignored`
                : "cargo test output contained no recognizable summary line",
              evidence: "cargo test output",
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    return passed;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message.slice(-2_500));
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
              total: 0,
              failed: 1,
              skipped: 0,
              durationMs: Date.now() - startedMs,
              detail: message.slice(-2_000),
              evidence: "cargo test output",
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    return false;
  }
}

async function main(): Promise<number> {
  let failed = 0;
  fs.mkdirSync(testingDir, { recursive: true });
  const unitFile = path.join(testingDir, "unit.json");

  for (const [name, command, args] of [
    ["environment preflight", "bun", ["run", "scripts/testing/preflight.ts"]],
    [
      "frontend unit tests",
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
    ],
  ] as const) {
    console.log(`\n=== ${name} ===`);
    try {
      const { stdout } = await run(command, args, {
        cwd: appDir,
        timeout: 45 * 60_000,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
      });
      console.log(stdout.slice(-2_500));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(message.slice(-2_500));
      failed += 1;
    }
  }

  console.log("\n=== Rust tests ===");
  if (!(await runRustStage())) failed += 1;

  for (const [name, command, args] of [
    ["native e2e suite", "bun", ["run", "test:native"]],
    ["report", "bun", ["run", "scripts/testing/report.ts", "--profile", "quick"]],
  ] as const) {
    console.log(`\n=== ${name} ===`);
    try {
      const { stdout } = await run(command, args, {
        cwd: appDir,
        timeout: 45 * 60_000,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
      });
      console.log(stdout.slice(-2_500));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(message.slice(-2_500));
      failed += 1;
    }
  }

  if (failed > 0) {
    console.error(`\n${failed} stage(s) failed.`);
    return 1;
  }
  console.log("\nAll stages passed.");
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
