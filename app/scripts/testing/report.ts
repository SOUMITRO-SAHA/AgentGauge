/**
 * Aggregates every suite's results into the final execution report.
 *
 * Reads what the other steps wrote under repo-root `.temp/testing/`:
 * `preflight.json`, `unit.json` (Vitest JSON reporter), `junit/*.xml`
 * (wdio JUnit reporter), `native-windows.json`, `installers.json`,
 * `scheduler.json`, `release-check.json`, `visual.json` — and emits
 * `report.json`, `report.html`, and `report.md` next to them.
 *
 * The exit code is non-zero when any recorded suite failed, or when a suite
 * that the run claims to have executed is missing — an incomplete run never
 * reports success.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);
const testingDir = path.join(repoRoot, ".temp", "testing");

interface SuiteResult {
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
}

interface RunRecord {
  readonly startedAt: string;
  readonly finishedAt: string;
}

interface SuiteFile {
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly suites?: readonly SuiteResult[];
}

const SUITE_FILES = [
  "preflight.json",
  "unit.json",
  "integration.json",
  "native.json",
  "native-windows.json",
  "installers.json",
  "scheduler.json",
  "release-check.json",
  "visual.json",
] as const;

function readSuiteFile(name: string): { record: SuiteFile; file: string } | null {
  const file = path.join(testingDir, name);
  if (!fs.existsSync(file)) return null;
  try {
    return { record: JSON.parse(fs.readFileSync(file, "utf8")) as SuiteFile, file };
  } catch {
    return null;
  }
}

function junitTotals(dir: string): { total: number; failed: number; skipped: number; durationMs: number } {
  const totals = { total: 0, failed: 0, skipped: 0, durationMs: 0 };
  if (!fs.existsSync(dir)) return totals;
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".xml")) continue;
    const xml = fs.readFileSync(path.join(dir, file), "utf8");
    for (const match of xml.matchAll(/<testsuite\b[^>]*>/g)) {
      const tag = match[0];
      const attr = (name: string) => Number(/(\d+(?:\.\d+)?)/.exec(`${tag.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? ""}`)?.[1] ?? 0);
      totals.total += attr("tests");
      totals.failed += attr("failures") + attr("errors");
      totals.skipped += attr("skipped");
      totals.durationMs += attr("time") * 1000;
    }
  }
  return totals;
}

function vitestTotals(file: string): { total: number; failed: number; skipped: number; durationMs: number } {
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as {
    numTotalTests?: number;
    numFailedTests?: number;
    numSkippedTests?: number;
    startTime?: number;
    success?: boolean;
  };
  return {
    total: raw.numTotalTests ?? 0,
    failed: raw.numFailedTests ?? 0,
    skipped: raw.numSkippedTests ?? 0,
    durationMs: raw.startTime ? Date.now() - raw.startTime : 0,
  };
}

async function main(): Promise<number> {
  const suites: SuiteResult[] = [];
  const missing: string[] = [];

  for (const name of SUITE_FILES) {
    const found = readSuiteFile(name);
    if (!found) {
      missing.push(name);
      continue;
    }
    for (const suite of found.record.suites ?? []) {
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

  const unitFile = path.join(testingDir, "unit.json");
  if (fs.existsSync(unitFile)) {
    const unit = vitestTotals(unitFile);
    suites.push({
      suite: "frontend unit/component (vitest)",
      executed: true,
      passed: unit.failed === 0,
      total: unit.total,
      failed: unit.failed,
      skipped: unit.skipped,
      durationMs: unit.durationMs,
      detail: `${unit.total - unit.failed - unit.skipped} passed, ${unit.failed} failed, ${unit.skipped} skipped`,
      evidence: ".temp/testing/unit.json",
    });
  }

  const cargoFile = path.join(testingDir, "integration.json");
  if (fs.existsSync(cargoFile)) {
    const record = JSON.parse(fs.readFileSync(cargoFile, "utf8")) as SuiteFile;
    for (const suite of record.suites ?? []) suites.push(suite);
  }

  const failed = suites.filter((suite) => suite.executed && !suite.passed);
  const claimedButMissing = missing.filter((file) => file !== "preflight.json");

  const allPassed = failed.length === 0 && claimedButMissing.length === 0;

  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>AgentGauge test report</title>
<style>
body{font-family:system-ui,sans-serif;margin:2rem;max-width:60rem}
h1{font-size:1.4rem}
table{border-collapse:collapse;width:100%}
th,td{border:1px solid #ccc;padding:.4rem .6rem;text-align:left;font-size:.9rem}
th{background:#f4f4f5}
.pass{color:#067647}.fail{color:#b42318}.na{color:#666}
</style></head><body>
<h1>AgentGauge test report</h1>
<p>Generated ${new Date().toISOString()} — ${suites.length} suites, ${failed.length} failing.</p>
<table><tr><th>Suite</th><th>Status</th><th>Total</th><th>Failed</th><th>Skipped</th><th>Detail</th><th>Evidence</th></tr>
${suites
  .map(
    (suite) =>
      `<tr><td>${suite.suite}</td><td class="${suite.passed ? "pass" : "fail"}">${suite.blocked ? "BLOCKED" : suite.passed ? "PASS" : "FAIL"}</td><td>${suite.total}</td><td>${suite.failed}</td><td>${suite.skipped}</td><td>${suite.detail}</td><td>${suite.evidence ?? ""}</td></tr>`,
  )
  .join("\n")}
</table>
${missing.length > 0 ? `<h2>Not recorded</h2><ul>${missing.map((file) => `<li class="na">${file}</li>`).join("")}</ul>` : ""}
</body></html>
`;

  const markdown = [
    "# AgentGauge test execution report",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    "| Suite | Status | Total | Failed | Skipped | Detail | Evidence |",
    "|---|---|---|---|---|---|---|",
    ...suites.map(
      (suite) =>
        `| ${suite.suite} | ${suite.blocked ? "BLOCKED" : suite.passed ? "PASS" : "FAIL"} | ${suite.total} | ${suite.failed} | ${suite.skipped} | ${suite.detail} | ${suite.evidence ?? ""} |`,
    ),
    "",
    missing.length > 0 ? `Suites not recorded this run: ${missing.join(", ")}` : "All claimed suites recorded.",
  ].join("\n");

  fs.writeFileSync(path.join(testingDir, "report.json"), `${JSON.stringify({ allPassed, suites, missing }, null, 2)}\n`);
  fs.writeFileSync(path.join(testingDir, "report.html"), html);
  fs.writeFileSync(path.join(testingDir, "report.md"), `${markdown}\n`);

  console.log(markdown);
  console.log(
    allPassed
      ? "\nAll recorded suites passed."
      : `\nFAILED: ${failed.length} failing suite(s), ${claimedButMissing.length} claimed suite(s) missing.`,
  );
  return allPassed ? 0 : 1;
}

process.exitCode = await main();
