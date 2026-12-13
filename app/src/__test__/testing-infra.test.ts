/// <reference types="node" />

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { candidateDirForRun } from "../../e2e/visual/visual";
import {
  formatShortcutKeys,
  isQuotaGuardedRequest,
  isXPathSelector,
  resolveSelector,
} from "../../e2e/lib/desktop-session";
import { parseArgs } from "../../e2e/bin/agentgauge-desktop";
import {
  configuredSpecs,
  parseWdioSummary,
  specArtifactSlug,
} from "../../scripts/testing/e2e-chunked";
import {
  extractExitCode,
  parseCargoTestSummary,
} from "../../scripts/testing/windows";
import { parseLlvmCovSummary } from "../../scripts/testing/coverage";
import {
  escapeHtml,
  escapeMarkdownCell,
  parseJunitXml,
  parsePreflightReport,
  summarizeSuites,
} from "../../scripts/testing/report";
import { parsePositiveTimeout } from "../test/timeout";

const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);

describe("e2e-chunked summary parsing and spec discovery", () => {
  it("recognizes a passing wdio summary that omits the failed segment", () => {
    const output = [
      "[msedge 158.0.0.0 windows #0-0] 16 passing (32.8s)",
      "",
      "Spec Files:\t \x1b[32m1 passed\x1b[39m, 1 total (100% completed) in 00:00:50",
    ].join("\n");

    const parsed = parseWdioSummary(output, 0);
    expect(parsed.passed).toBe(true);
    expect(parsed.detail).toBe("1 passed, 0 failed");
  });

  it("recognizes a failing wdio summary", () => {
    const output = "Spec Files:\t 0 passed, \x1b[31m1 failed\x1b[39m, 1 total (100% completed) in 00:02:01";
    const parsed = parseWdioSummary(output, 1);
    expect(parsed.passed).toBe(false);
    expect(parsed.detail).toBe("0 passed, 1 failed");
  });

  it("fails when exit code is non-zero even if the summary reports zero failures", () => {
    const output = "Spec Files:\t 1 passed, 1 total (100% completed) in 00:00:50";
    const parsed = parseWdioSummary(output, 1);
    expect(parsed.passed).toBe(false);
  });

  it("assigns distinct artifact slugs to specs sharing a basename", () => {
    const processSlug = specArtifactSlug("e2e/specs/features/process/responsive.e2e.ts");
    const statsSlug = specArtifactSlug("e2e/specs/features/stats/responsive.e2e.ts");
    expect(processSlug).not.toBe(statsSlug);
    expect(processSlug).toContain("process");
    expect(statsSlug).toContain("stats");
  });

  it("uses the ordered wdio.conf.ts spec list and excludes audit and visual specs", () => {
    const specs = configuredSpecs();
    expect(specs[0]).toBe("e2e/specs/capabilities.e2e.ts");
    expect(specs.some((file) => file.endsWith("audit.e2e.ts"))).toBe(false);
    expect(specs.some((file) => file.endsWith("visual/screens.e2e.ts"))).toBe(false);
    expect(specs.length).toBeGreaterThanOrEqual(30);
  });
});

describe("windows orchestrator helpers", () => {
  it("parses and sums multi-target cargo test output including the ok prefix", () => {
    const stdout = [
      "running 524 tests",
      "test result: ok. 524 passed; 0 failed; 8 ignored; 0 measured; 0 filtered out; finished in 1.20s",
      "running 3 tests",
      "test result: ok. 3 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.05s",
    ].join("\n");

    expect(parseCargoTestSummary(stdout)).toEqual({
      matched: true,
      passed: 527,
      failed: 0,
      ignored: 9,
    });
  });

  it("parses failed cargo test targets", () => {
    const stdout =
      "test result: FAILED. 10 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.2s";
    expect(parseCargoTestSummary(stdout)).toEqual({
      matched: true,
      passed: 10,
      failed: 2,
      ignored: 0,
    });
  });

  it("reports unmatched when cargo test prints no summary", () => {
    expect(parseCargoTestSummary("compiling agentgauge...")).toEqual({
      matched: false,
      passed: 0,
      failed: 0,
      ignored: 0,
    });
  });

  it("preserves numeric exit codes such as blocked exit 2", () => {
    const blockedError = Object.assign(new Error("Command failed"), { code: 2 });
    expect(extractExitCode(blockedError)).toBe(2);
    expect(extractExitCode(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))).toBe(1);
    expect(extractExitCode(new Error("plain"))).toBe(1);
  });
});

describe("coverage llvm-cov JSON parser", () => {
  it("reads line and branch percentages from cargo-llvm-cov --json --summary-only", () => {
    const payload = JSON.stringify({
      data: [
        {
          totals: {
            lines: { count: 1000, covered: 714, percent: 71.4 },
            branches: { count: 0, covered: 0, percent: 0 },
          },
        },
      ],
    });
    const summary = parseLlvmCovSummary(payload);
    expect(summary.linesPct).toBe(71.4);
    expect(summary.branchesPct).toBeNull();
    expect(summary.detail).toContain("71.4%");
  });

  it("reports branch percentage when branch coverage is present", () => {
    const payload = JSON.stringify({
      data: [
        {
          totals: {
            lines: { count: 500, covered: 400, percent: 80.0 },
            branches: { count: 200, covered: 130, percent: 65.0 },
          },
        },
      ],
    });
    const summary = parseLlvmCovSummary(payload);
    expect(summary.linesPct).toBe(80);
    expect(summary.branchesPct).toBe(65);
  });
});

describe("report aggregation and escaping", () => {
  it("converts preflight.json into a SuiteResult reflecting pass/fail status", () => {
    const failing = parsePreflightReport({
      passed: false,
      checks: [
        { id: "bun", name: "Bun", required: true, status: "pass", detail: "1.4.4" },
        { id: "msvc", name: "MSVC", required: true, status: "fail", detail: "missing" },
        { id: "uia", name: "UIA", required: false, status: "skip", detail: "non-windows" },
      ],
    });
    expect(failing.passed).toBe(false);
    expect(failing.total).toBe(3);
    expect(failing.failed).toBe(1);
    expect(failing.skipped).toBe(1);
  });

  it("distinguishes blocked exit 2 from hard failure exit 1 and does not mask failures behind blocked", () => {
    const onlyBlocked = summarizeSuites(
      [
        {
          suite: "Installers",
          executed: true,
          passed: false,
          blocked: true,
          total: 13,
          failed: 0,
          skipped: 1,
          durationMs: 0,
          detail: "MSI blocked",
          evidence: null,
        },
      ],
      [],
    );
    expect(onlyBlocked.exitCode).toBe(2);
    expect(onlyBlocked.blockedCount).toBe(1);
    expect(onlyBlocked.failedCount).toBe(0);

    const blockedWithHardFailure = summarizeSuites(
      [
        {
          suite: "Installers",
          executed: true,
          passed: false,
          blocked: true,
          total: 13,
          failed: 1,
          skipped: 1,
          durationMs: 0,
          detail: "production task restore failed",
          evidence: null,
        },
      ],
      [],
    );
    expect(blockedWithHardFailure.exitCode).toBe(1);
    expect(blockedWithHardFailure.failedCount).toBe(1);
  });

  it("escapes pipes and newlines in Markdown cells and special characters in HTML", () => {
    expect(escapeMarkdownCell("step A: ok | step B:\nnext")).toBe("step A: ok \\| step B: next");
    expect(escapeHtml('<div attr="x">&</div>')).toBe("&lt;div attr=&quot;x&quot;&gt;&amp;&lt;/div&gt;");
  });

  it("parses JUnit XML testsuite totals", () => {
    const xml =
      '<testsuites><testsuite name="a" tests="5" failures="1" errors="0" skipped="1" time="4.25"/></testsuites>';
    expect(parseJunitXml(xml)).toEqual({
      total: 5,
      failed: 1,
      skipped: 1,
      durationMs: 4250,
    });
  });
});

describe("desktop-session and CLI parsing", () => {
  it("does not let boolean flags swallow a following positional argument", () => {
    const parsed = parseArgs(["query", "--json", "testid:view-stats"]);
    expect(parsed.command).toBe("query");
    expect(parsed.flags.json).toBe(true);
    expect(parsed.positional).toEqual(["testid:view-stats"]);
  });

  it("collects repeated --env and --arg flags without overwriting earlier entries", () => {
    const parsed = parseArgs([
      "launch",
      "--reuse",
      "--env",
      "A=1",
      "--env",
      "B=2",
      "--arg",
      "--one",
      "--arg",
      "--two",
    ]);
    expect(parsed.flags.reuse).toBe(true);
    expect(parsed.flags.env).toEqual(["A=1", "B=2"]);
    expect(parsed.flags.arg).toEqual(["--one", "--two"]);
  });

  it("builds valid XPath for text: selectors including quotes and detects XPath vs CSS", () => {
    const plain = resolveSelector("text:Hello");
    expect(isXPathSelector(plain)).toBe(true);
    expect(plain).toBe('//*[@data-testid and contains(., "Hello")]');

    const doubleQuoted = resolveSelector('text:Say "hi"');
    expect(isXPathSelector(doubleQuoted)).toBe(true);
    expect(doubleQuoted).toBe("//*[@data-testid and contains(., 'Say \"hi\"')]");
    expect(doubleQuoted).not.toContain('\\"');

    const mixedQuoted = resolveSelector(`text:It's "hi"`);
    expect(isXPathSelector(mixedQuoted)).toBe(true);
    expect(mixedQuoted).toContain("concat(");
    expect(mixedQuoted).not.toContain('\\"');

    const css = resolveSelector("testid:nav-stats");
    expect(isXPathSelector(css)).toBe(false);
    expect(css).toBe('[data-testid="nav-stats"]');
  });

  it("splits chord shortcuts for WebDriverIO keys and guards quota-spending requests", () => {
    expect(formatShortcutKeys("Control+1")).toEqual(["Control", "1"]);
    expect(formatShortcutKeys("Escape")).toBe("Escape");
    expect(isQuotaGuardedRequest("sendPing")).toBe(true);
    expect(isQuotaGuardedRequest("setKickoffEnabled")).toBe(true);
    expect(isQuotaGuardedRequest("readUsage")).toBe(false);
  });
});

describe("visual diff paths and timeout parsing", () => {
  it("places visual diff output under repo-root .temp rather than tracked app/e2e", () => {
    const dir = candidateDirForRun("2026-12-12T00-00-00-000Z");
    const expectedRoot = path.join(repoRoot, ".temp", "testing", "visual");
    expect(dir.startsWith(expectedRoot)).toBe(true);
    expect(dir).not.toContain(path.join("app", "e2e"));
  });

  it("falls back to default timeout for empty, zero, negative, or non-numeric values", () => {
    expect(parsePositiveTimeout(undefined, 30_000)).toBe(30_000);
    expect(parsePositiveTimeout("", 30_000)).toBe(30_000);
    expect(parsePositiveTimeout("0", 30_000)).toBe(30_000);
    expect(parsePositiveTimeout("-10", 30_000)).toBe(30_000);
    expect(parsePositiveTimeout("invalid", 30_000)).toBe(30_000);
    expect(parsePositiveTimeout("120000", 30_000)).toBe(120_000);
  });

  it("does not invert the offscreen window filter in windows-native tray fallback", () => {
    const source = fs.readFileSync(
      path.join(appDir, "e2e", "lib", "windows-native.ts"),
      "utf8",
    );
    expect(source).not.toContain("if (-not $offscreen) { continue }");
    expect(source).toContain("if ($offscreen) { continue }");
  });
});
