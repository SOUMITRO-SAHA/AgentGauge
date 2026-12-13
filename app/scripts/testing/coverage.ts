/**
 * Coverage measurement (`bun run test:coverage`).
 *
 * Measures frontend line/branch coverage with V8 (Vitest, writing under
 * `.temp/testing/coverage/`) and Rust coverage with `cargo llvm-cov --json
 * --summary-only` when installed, and writes `.temp/testing/coverage.json`
 * summarizing both. The functional dimension — which implemented features are
 * covered by at least one executed test — is tracked separately in
 * `docs/testing/traceability.md` and is never inferred from line percentages.
 *
 * On hardware too slow for the repo's default 30s test bounds, set
 * AGENTGAUGE_TEST_TIMEOUT_MS / AGENTGAUGE_TEST_ASYNC_TIMEOUT_MS to raise the
 * budget (assertions unchanged); if unset and the default parallel pass fails,
 * this script retries once sequentially with raised bounds.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);
const coverageDir = path.join(repoRoot, ".temp", "testing", "coverage");

export interface CoverageSummary {
  readonly tool: string;
  readonly linesPct: number | null;
  readonly branchesPct: number | null;
  readonly detail: string;
}

/** Parses `cargo llvm-cov --json --summary-only` stdout into line/branch totals. */
export function parseLlvmCovSummary(stdout: string): CoverageSummary {
  const start = stdout.indexOf("{");
  if (start === -1) {
    return {
      tool: "cargo-llvm-cov",
      linesPct: null,
      branchesPct: null,
      detail: "no JSON summary in cargo-llvm-cov output",
    };
  }
  const parsed = JSON.parse(stdout.slice(start)) as {
    data?: ReadonlyArray<{
      totals?: {
        lines?: { count?: number; covered?: number; percent?: number };
        branches?: { count?: number; covered?: number; percent?: number };
      };
    }>;
  };
  const totals = parsed.data?.[0]?.totals;
  const lines = totals?.lines;
  const branches = totals?.branches;
  const linesPct =
    typeof lines?.percent === "number" ? Number(lines.percent.toFixed(2)) : null;
  const branchesPct =
    typeof branches?.count === "number" &&
    branches.count > 0 &&
    typeof branches.percent === "number"
      ? Number(branches.percent.toFixed(2))
      : null;
  const lineDetail =
    linesPct !== null
      ? `lines ${linesPct}% (${lines?.covered ?? 0}/${lines?.count ?? 0})`
      : "lines unavailable";
  const branchDetail =
    branchesPct !== null
      ? `branches ${branchesPct}% (${branches?.covered ?? 0}/${branches?.count ?? 0})`
      : "branches not instrumented on stable";
  return {
    tool: "cargo-llvm-cov",
    linesPct,
    branchesPct,
    detail: `${lineDetail}, ${branchDetail}`,
  };
}

async function runVitestCoverage(
  extraArgs: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<CoverageSummary> {
  fs.mkdirSync(coverageDir, { recursive: true });
  const summaryFile = path.join(coverageDir, "coverage-summary.json");
  fs.rmSync(summaryFile, { force: true });
  await run(
    "bun",
    [
      "run",
      "vitest",
      "run",
      "--coverage",
      "--coverage.reporter=json-summary",
      `--coverage.reportsDirectory=${coverageDir}`,
      ...extraArgs,
    ],
    {
      cwd: appDir,
      timeout: 45 * 60_000,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      env,
    },
  );
  if (!fs.existsSync(summaryFile)) {
    return {
      tool: "vitest v8",
      linesPct: null,
      branchesPct: null,
      detail: "summary not produced",
    };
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
}

async function frontendCoverage(): Promise<CoverageSummary> {
  try {
    return await runVitestCoverage([], process.env);
  } catch (firstError) {
    if (process.env.AGENTGAUGE_TEST_TIMEOUT_MS) {
      return {
        tool: "vitest v8",
        linesPct: null,
        branchesPct: null,
        detail: `failed: ${firstError instanceof Error ? firstError.message.split("\n")[0] : String(firstError)}`,
      };
    }
    try {
      return await runVitestCoverage(["--fileParallelism=false"], {
        ...process.env,
        AGENTGAUGE_TEST_TIMEOUT_MS: "120000",
        AGENTGAUGE_TEST_ASYNC_TIMEOUT_MS: "45000",
      });
    } catch (retryError) {
      return {
        tool: "vitest v8",
        linesPct: null,
        branchesPct: null,
        detail: `failed: ${retryError instanceof Error ? retryError.message.split("\n")[0] : String(retryError)}`,
      };
    }
  }
}

async function rustCoverage(): Promise<CoverageSummary> {
  try {
    const { stdout } = await run(
      "cargo",
      ["llvm-cov", "--features", "testkit", "--lib", "--json", "--summary-only"],
      {
        cwd: path.join(appDir, "src-tauri"),
        timeout: 45 * 60_000,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    return parseLlvmCovSummary(stdout);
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
  const startedAt = new Date().toISOString();
  console.log("measuring frontend coverage (vitest v8)…");
  const frontend = await frontendCoverage();
  console.log(`frontend: ${frontend.detail}`);
  console.log("measuring Rust coverage (cargo-llvm-cov)…");
  const rust = await rustCoverage();
  console.log(`rust: ${rust.detail}`);

  const report = {
    startedAt,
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
