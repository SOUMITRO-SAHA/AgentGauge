/**
 * Aggregates every suite's results into the final execution report.
 *
 * Reads what the other steps wrote under repo-root `.temp/testing/` and emits
 * `report.json`, `report.html`, and `report.md` next to them. Supports
 * `--profile quick` (cross-platform gate) and `--profile windows` (full
 * Windows gate; default on `win32`).
 *
 * Exit codes: 0 every expected suite passed; 1 any suite failed or any
 * expected suite is missing; 2 no hard failures or missing suites, but at
 * least one blocked suite remains.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);
const testingDir = path.join(repoRoot, ".temp", "testing");

export interface SuiteResult {
  readonly suite: string;
  readonly executed: boolean;
  readonly passed: boolean;
  readonly blocked?: boolean;
  readonly total: number;
  readonly failed: number;
  readonly skipped: number;
  readonly durationMs: number;
  readonly detail: string;
  readonly evidence: string | null;
  readonly incidents?: readonly string[];
}

interface SuiteFile {
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly suites?: readonly SuiteResult[];
}

interface PreflightFile {
  readonly passed?: boolean;
  readonly checks?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly required: boolean;
    readonly status: string;
    readonly detail: string;
  }>;
}

const PROFILE_FILES = {
  quick: ["preflight.json", "unit.json", "integration.json", "native.json"],
  windows: [
    "preflight.json",
    "unit.json",
    "integration.json",
    "native.json",
    "native-windows.json",
    "installers.json",
    "scheduler.json",
    "release-check.json",
    "visual.json",
  ],
} as const;

/** Escapes special characters for safe interpolation inside HTML elements. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Escapes pipes and line breaks so step details never split Markdown table cells. */
export function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n+/g, " ").replace(/\|/g, "\\|");
}

/** Converts `preflight.json` into a normalized `SuiteResult`. */
export function parsePreflightReport(raw: PreflightFile): SuiteResult {
  const checks = raw.checks ?? [];
  const failed = checks.filter((entry) => entry.status === "fail").length;
  const skipped = checks.filter((entry) => entry.status === "skip").length;
  const passed = raw.passed === true && failed === 0;
  return {
    suite: "environment preflight",
    executed: true,
    passed,
    total: checks.length,
    failed,
    skipped,
    durationMs: 0,
    detail: `${checks.filter((entry) => entry.status === "pass").length} passed, ${failed} failed, ${skipped} skipped`,
    evidence: ".temp/testing/preflight.json",
  };
}

/** Sums `<testsuite>` counters from one JUnit XML document. */
export function parseJunitXml(xml: string): {
  total: number;
  failed: number;
  skipped: number;
  durationMs: number;
} {
  const totals = { total: 0, failed: 0, skipped: 0, durationMs: 0 };
  for (const match of xml.matchAll(/<testsuite\b[^>]*>/g)) {
    const tag = match[0];
    const attr = (name: string) =>
      Number(
        /(\d+(?:\.\d+)?)/.exec(
          `${tag.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? ""}`,
        )?.[1] ?? 0,
      );
    totals.total += attr("tests");
    totals.failed += attr("failures") + attr("errors");
    totals.skipped += attr("skipped");
    totals.durationMs += attr("time") * 1000;
  }
  return totals;
}

/**
 * Classifies executed suites into passing, blocked, and failed counts and
 * determines the report exit code (`0` pass, `1` fail/missing, `2` blocked).
 */
export function summarizeSuites(
  suites: readonly SuiteResult[],
  missing: readonly string[],
): {
  readonly allPassed: boolean;
  readonly failedCount: number;
  readonly blockedCount: number;
  readonly exitCode: 0 | 1 | 2;
} {
  const failedSuites = suites.filter(
    (suite) =>
      suite.executed &&
      ((!suite.passed && !suite.blocked) || suite.failed > 0),
  );
  const blockedSuites = suites.filter(
    (suite) => suite.executed && suite.blocked === true && suite.failed === 0,
  );
  const failedCount = failedSuites.length;
  const blockedCount = blockedSuites.length;
  if (failedCount > 0 || missing.length > 0) {
    return { allPassed: false, failedCount, blockedCount, exitCode: 1 };
  }
  if (blockedCount > 0) {
    return { allPassed: false, failedCount, blockedCount, exitCode: 2 };
  }
  return { allPassed: true, failedCount, blockedCount, exitCode: 0 };
}

function readJsonFile<T>(name: string): T | null {
  const file = path.join(testingDir, name);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function junitTotals(dir: string): {
  total: number;
  failed: number;
  skipped: number;
  durationMs: number;
} {
  const totals = { total: 0, failed: 0, skipped: 0, durationMs: 0 };
  if (!fs.existsSync(dir)) return totals;
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".xml")) continue;
    const one = parseJunitXml(fs.readFileSync(path.join(dir, file), "utf8"));
    totals.total += one.total;
    totals.failed += one.failed;
    totals.skipped += one.skipped;
    totals.durationMs += one.durationMs;
  }
  return totals;
}

function vitestTotals(file: string): {
  total: number;
  failed: number;
  skipped: number;
  durationMs: number;
} | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as {
      numTotalTests?: number;
      numFailedTests?: number;
      numSkippedTests?: number;
      durationMs?: number;
      testResults?: ReadonlyArray<{ startTime?: number; endTime?: number }>;
    };
    const resultDuration = (raw.testResults ?? []).reduce(
      (sum, entry) =>
        sum +
        (entry.startTime && entry.endTime && entry.endTime >= entry.startTime
          ? entry.endTime - entry.startTime
          : 0),
      0,
    );
    return {
      total: raw.numTotalTests ?? 0,
      failed: raw.numFailedTests ?? 0,
      skipped: raw.numSkippedTests ?? 0,
      durationMs: raw.durationMs ?? resultDuration,
    };
  } catch {
    return null;
  }
}

function resolveProfile(argv: readonly string[]): keyof typeof PROFILE_FILES {
  const idx = argv.indexOf("--profile");
  const requested = idx >= 0 ? argv[idx + 1] : undefined;
  if (requested === "quick" || requested === "windows") return requested;
  return process.platform === "win32" ? "windows" : "quick";
}

function suiteStatusLabel(suite: SuiteResult): "PASS" | "BLOCKED" | "FAIL" {
  if (suite.failed > 0 || (!suite.passed && !suite.blocked)) return "FAIL";
  if (suite.blocked) return "BLOCKED";
  return "PASS";
}

function suiteStatusClass(suite: SuiteResult): "pass" | "blocked" | "fail" {
  const label = suiteStatusLabel(suite);
  if (label === "PASS") return "pass";
  if (label === "BLOCKED") return "blocked";
  return "fail";
}

async function main(): Promise<number> {
  const profile = resolveProfile(process.argv.slice(2));
  const expectedFiles = PROFILE_FILES[profile];
  const suites: SuiteResult[] = [];
  const missing: string[] = [];

  for (const name of expectedFiles) {
    if (name === "preflight.json") {
      const preflight = readJsonFile<PreflightFile>(name);
      if (!preflight) {
        missing.push(name);
      } else {
        suites.push(parsePreflightReport(preflight));
      }
      continue;
    }
    if (name === "unit.json") {
      const unitFile = path.join(testingDir, name);
      const unit = fs.existsSync(unitFile) ? vitestTotals(unitFile) : null;
      if (!unit) {
        missing.push(name);
      } else {
        suites.push({
          suite: "frontend unit/component (vitest)",
          executed: true,
          passed: unit.failed === 0 && unit.total > 0,
          total: unit.total,
          failed: unit.failed,
          skipped: unit.skipped,
          durationMs: unit.durationMs,
          detail: `${unit.total - unit.failed - unit.skipped} passed, ${unit.failed} failed, ${unit.skipped} skipped`,
          evidence: ".temp/testing/unit.json",
        });
      }
      continue;
    }
    const found = readJsonFile<SuiteFile>(name);
    if (!found) {
      missing.push(name);
      continue;
    }
    for (const suite of found.suites ?? []) {
      suites.push(suite);
    }
  }

  const junit = junitTotals(path.join(testingDir, "junit"));
  if (junit.total > 0) {
    suites.push({
      suite: "native e2e (wdio junit)",
      executed: true,
      passed: junit.failed === 0,
      total: junit.total,
      failed: junit.failed,
      skipped: junit.skipped,
      durationMs: Math.round(junit.durationMs),
      detail: `${junit.total - junit.failed - junit.skipped} passed, ${junit.failed} failed, ${junit.skipped} skipped`,
      evidence: ".temp/testing/junit/",
    });
  }

  const summary = summarizeSuites(suites, missing);

  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>AgentGauge test report</title>
<style>
body{font-family:system-ui,sans-serif;margin:2rem;max-width:60rem}
h1{font-size:1.4rem}
table{border-collapse:collapse;width:100%}
th,td{border:1px solid #ccc;padding:.4rem .6rem;text-align:left;font-size:.9rem}
th{background:#f4f4f5}
.pass{color:#067647}.blocked{color:#b54708}.fail{color:#b42318}.na{color:#666}
</style></head><body>
<h1>AgentGauge test report (${escapeHtml(profile)})</h1>
<p>Generated ${new Date().toISOString()} — ${suites.length} suites, ${summary.failedCount} failing, ${summary.blockedCount} blocked.</p>
<table><tr><th>Suite</th><th>Status</th><th>Total</th><th>Failed</th><th>Skipped</th><th>Detail</th><th>Evidence</th></tr>
${suites
  .map((suite) => {
    const incidents = suite.incidents?.length
      ? `<br/><em>incidents: ${escapeHtml(suite.incidents.join("; "))}</em>`
      : "";
    return `<tr><td>${escapeHtml(suite.suite)}</td><td class="${suiteStatusClass(suite)}">${suiteStatusLabel(suite)}</td><td>${suite.total}</td><td>${suite.failed}</td><td>${suite.skipped}</td><td>${escapeHtml(suite.detail)}${incidents}</td><td>${escapeHtml(suite.evidence ?? "")}</td></tr>`;
  })
  .join("\n")}
</table>
${missing.length > 0 ? `<h2>Not recorded</h2><ul>${missing.map((file) => `<li class="na">${escapeHtml(file)}</li>`).join("")}</ul>` : ""}
</body></html>
`;

  const markdown = [
    `# AgentGauge test execution report (${profile})`,
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    "| Suite | Status | Total | Failed | Skipped | Detail | Evidence |",
    "|---|---|---|---|---|---|---|",
    ...suites.map(
      (suite) =>
        `| ${escapeMarkdownCell(suite.suite)} | ${suiteStatusLabel(suite)} | ${suite.total} | ${suite.failed} | ${suite.skipped} | ${escapeMarkdownCell(suite.detail)} | ${escapeMarkdownCell(suite.evidence ?? "")} |`,
    ),
    "",
    missing.length > 0
      ? `Suites not recorded this run: ${missing.join(", ")}`
      : "All expected suites recorded.",
  ].join("\n");

  fs.mkdirSync(testingDir, { recursive: true });
  fs.writeFileSync(
    path.join(testingDir, "report.json"),
    `${JSON.stringify({ profile, ...summary, suites, missing }, null, 2)}\n`,
  );
  fs.writeFileSync(path.join(testingDir, "report.html"), html);
  fs.writeFileSync(path.join(testingDir, "report.md"), `${markdown}\n`);

  console.log(markdown);
  if (summary.exitCode === 0) {
    console.log("\nAll expected suites passed.");
  } else if (summary.exitCode === 2) {
    console.log(`\nBLOCKED: ${summary.blockedCount} blocked suite(s) remain (no hard failures).`);
  } else {
    console.log(
      `\nFAILED: ${summary.failedCount} failing suite(s), ${missing.length} expected suite(s) missing.`,
    );
  }
  return summary.exitCode;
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
