/**
 * Coverage measurement (`bun run test:coverage`).
 *
 * Measures frontend line/branch coverage with V8 (Vitest) and Rust coverage
 * with cargo-llvm-cov when the tool is installed, and writes
 * `.temp/testing/coverage.json` summarizing both. The functional dimension —
 * which implemented features are covered by at least one executed test — is
 * tracked separately in `docs/testing/traceability.md` and is never inferred
 * from line percentages.
 *
 * On hardware too slow for the repo's default 30s test bounds, set
 * AGENTGAUGE_TEST_TIMEOUT_MS / AGENTGAUGE_TEST_ASYNC_TIMEOUT_MS to raise the
 * budget (assertions unchanged); the same variables are honoured here.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);

interface CoverageSummary {
  readonly tool: string;
  readonly linesPct: number | null;
  readonly branchesPct: number | null;
  readonly detail: string;
}

async function frontendCoverage(): Promise<CoverageSummary> {
  try {
    await run(
      "bun",
      ["run", "vitest", "run", "--coverage", "--coverage.reporter=json-summary"],
      { cwd: appDir, timeout: 45 * 60_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
    );
    const summaryFile = path.join(appDir, "coverage", "coverage-summary.json");
    if (!fs.existsSync(summaryFile)) {
      return { tool: "vitest v8", linesPct: null, branchesPct: null, detail: "summary not produced" };
    }
    const summary = JSON.parse(fs.readFileSync(summaryFile, "utf8")) as {
      total: {
        lines: { pct: number };
        branches: { pct: number };
      };
    };
    return {
      tool: "vitest v8",
      linesPct: summary.total.lines.pct,
      branchesPct: summary.total.branches.pct,
      detail: `lines ${summary.total.lines.pct}%, branches ${summary.total.branches.pct}%`,
    };
  } catch (error) {
    return {
      tool: "vitest v8",
      linesPct: null,
      branchesPct: null,
      detail: `failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
    };
  }
}

async function rustCoverage(): Promise<CoverageSummary> {
  try {
    const { stdout } = await run(
      "cargo",
      ["llvm-cov", "--features", "testkit", "--lib", "--summary-only"],
      { cwd: path.join(appDir, "src-tauri"), timeout: 45 * 60_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
    );
    const lineMatch = /([\d.]+)% coverage,? ([\d,]+)\/([\d,]+) lines? executed/.exec(stdout);
    const branchMatch = /([\d.]+)%\s*,?\s*([\d,]+)\/([\d,]+) branches? executed/.exec(stdout);
    return {
      tool: "cargo-llvm-cov",
      linesPct: lineMatch ? Number(lineMatch[1]) : null,
      branchesPct: branchMatch ? Number(branchMatch[1]) : null,
      detail: stdout.split(/\r?\n/).filter((line) => line.includes("%")).slice(-3).join(" | ") || "completed",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const missing = message.includes("no such command");
    return {
      tool: "cargo-llvm-cov",
      linesPct: null,
      branchesPct: null,
      detail: missing
        ? "cargo-llvm-cov not installed; install with `cargo install cargo-llvm-cov --locked`"
        : `failed: ${message.split("\n")[0]}`,
    };
  }
}

async function main(): Promise<number> {
  console.log("measuring frontend coverage (vitest v8)…");
  const frontend = await frontendCoverage();
  console.log(`frontend: ${frontend.detail}`);
  console.log("measuring Rust coverage (cargo-llvm-cov)…");
  const rust = await rustCoverage();
  console.log(`rust: ${rust.detail}`);

  const report = {
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    frontend,
    rust,
  };
  fs.mkdirSync(path.join(repoRoot, ".temp", "testing"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, ".temp", "testing", "coverage.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  return frontend.linesPct !== null ? 0 : 1;
}

process.exitCode = await main();
