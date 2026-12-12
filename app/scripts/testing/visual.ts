/**
 * Visual-regression runner.
 *
 * Runs the visual wdio config (capturing candidate screenshots), then either
 * rebaselines (`--update-baseline`, copying candidates to the per-OS baseline
 * directory) or pixel-compares every candidate against its baseline and
 * writes `.temp/testing/visual.json`. A missing baseline is a failure that
 * names the rebaseline command; a size change is a failure; a changed-pixel
 * ratio above `VISUAL_THRESHOLD` is a failure with a diff image path.
 *
 *   bun run scripts/testing/visual.ts
 *   bun run scripts/testing/visual.ts --update-baseline
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  baselineDirForPlatform,
  candidateDirForRun,
  compareScenario,
  VISUAL_THRESHOLD,
  type CompareResult,
} from "../../e2e/visual/visual.js";

const run = promisify(execFile);
const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);

async function main(): Promise<number> {
  if (process.platform !== "win32" && process.platform !== "darwin") {
    console.error("visual baselines are maintained per OS; this host is not supported yet");
    return 2;
  }

  console.log("building the e2e binary and running the visual capture suite…");
  await run("bun", ["run", "e2e:build"], {
    cwd: appDir,
    timeout: 20 * 60_000,
    windowsHide: true,
  });
  await run("bun", ["run", "wdio", "run", "./e2e/wdio.visual.conf.ts"], {
    cwd: appDir,
    timeout: 20 * 60_000,
    windowsHide: true,
  });

  const candidatesDir = path.join(
    repoRoot,
    ".temp",
    "testing",
    "visual",
    "candidates",
    process.platform,
  );
  if (!fs.existsSync(candidatesDir)) {
    console.error(`no candidate captures were produced at ${candidatesDir}`);
    return 1;
  }
  const candidates = fs
    .readdirSync(candidatesDir)
    .filter((file) => file.endsWith(".png"))
    .sort();

  if (process.argv.includes("--update-baseline")) {
    const baselineDir = baselineDirForPlatform();
    fs.mkdirSync(baselineDir, { recursive: true });
    for (const file of candidates) {
      fs.copyFileSync(path.join(candidatesDir, file), path.join(baselineDir, file));
      console.log(`baseline updated: ${file}`);
    }
    console.log(
      `${candidates.length} baselines captured for ${process.platform}. Review them before committing.`,
    );
    return 0;
  }

  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const diffDir = candidateDirForRun(runId);
  fs.mkdirSync(diffDir, { recursive: true });

  const results: CompareResult[] = [];
  for (const file of candidates) {
    const scenario = file.replace(/\.png$/, "");
    const result = await compareScenario(
      scenario,
      path.join(candidatesDir, file),
      diffDir,
    );
    results.push(result);
    const status = result.withinThreshold ? "PASS" : "FAIL";
    console.log(
      `${status} ${scenario}: ${(result.changedRatio * 100).toFixed(3)}% changed${result.reason ? ` (${result.reason})` : ""}${result.diffPath ? ` diff=${result.diffPath}` : ""}`,
    );
  }

  const passed = results.every((result) => result.withinThreshold);
  const report = {
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    suites: [
      {
        suite: `visual regression (${process.platform}, threshold ${(VISUAL_THRESHOLD * 100).toFixed(1)}%)`,
        executed: true,
        passed,
        total: results.length,
        failed: results.filter((result) => !result.withinThreshold).length,
        skipped: 0,
        durationMs: 0,
        detail: results
          .map((result) => `${result.scenario}: ${(result.changedRatio * 100).toFixed(3)}%${result.reason ? ` (${result.reason})` : ""}`)
          .join(" | "),
        evidence: ".temp/testing/visual/",
      },
    ],
  };
  fs.writeFileSync(
    path.join(repoRoot, ".temp", "testing", "visual.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  return passed ? 0 : 1;
}

process.exitCode = await main();
