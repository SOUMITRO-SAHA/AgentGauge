/**
 * Visual-regression capture and comparison.
 *
 * Scenarios boot the real app with deterministic fixtures (fixed far-future
 * reset timestamps so relative labels cannot jitter between runs) and save a
 * window screenshot each. `compare` diffs a candidate capture against the
 * per-OS baseline with pixelmatch and reports a changed-pixel ratio; a run
 * is green when every scenario stays under the threshold. Baseline updates
 * are an explicit `--update-baseline` action, never an automatic one.
 *
 * Baselines live in `app/e2e/visual/__baselines__/<platform>/`, resolved from
 * this file so the runner's working directory never matters.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PNG } from "pngjs";

const visualDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(visualDir, "../../..");
export const baselineRoot = path.join(visualDir, "__baselines__");

export function baselineDirForPlatform(platform = process.platform): string {
  return path.join(baselineRoot, platform);
}

export function candidateDirForRun(runId: string): string {
  return path.join(repoRoot, ".temp", "testing", "visual", "diffs", runId);
}

export interface CompareResult {
  readonly scenario: string;
  readonly baselinePath: string;
  readonly candidatePath: string;
  readonly diffPath: string | null;
  readonly changedRatio: number;
  readonly withinThreshold: boolean;
  readonly reason: string | null;
}

/** PNG dimensions, parsed from the IHDR header (no full decode needed). */
function pngSize(file: string): { width: number; height: number } {
  const buffer = fs.readFileSync(file);
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function diffPngs(
  baselineFile: string,
  candidateFile: string,
  diffFile: string | null,
): number {
  const baseline = PNG.sync.read(fs.readFileSync(baselineFile));
  const candidate = PNG.sync.read(fs.readFileSync(candidateFile));
  const width = Math.min(baseline.width, candidate.width);
  const height = Math.min(baseline.height, candidate.height);
  const diff = new PNG({ width, height });
  const total = width * height;
  const changed = pixelmatchCount(
    baseline.data,
    candidate.data,
    diff.data,
    width,
    height,
  );
  if (diffFile) fs.writeFileSync(diffFile, PNG.sync.write(diff));
  return changed / total;
}

let pixelmatchCount: (
  a: Buffer,
  b: Buffer,
  c: Buffer,
  width: number,
  height: number,
) => number;

async function loadPixelmatch(): Promise<void> {
  if (!pixelmatchCount) {
    const module = await import("pixelmatch");
    const fn = (module as { default: unknown }).default;
    pixelmatchCount = fn as typeof pixelmatchCount;
  }
}

export const VISUAL_THRESHOLD = 0.01;

/**
 * Compares one candidate screenshot against its baseline.
 *
 * A missing baseline is a failure that names the command to create it —
 * never an automatic pass.
 */
export async function compareScenario(
  scenario: string,
  candidatePath: string,
  diffDir: string,
  threshold = VISUAL_THRESHOLD,
): Promise<CompareResult> {
  await loadPixelmatch();
  const baselinePath = path.join(
    baselineDirForPlatform(),
    `${scenario}.png`,
  );
  if (!fs.existsSync(baselinePath)) {
    return {
      scenario,
      baselinePath,
      candidatePath,
      diffPath: null,
      changedRatio: 1,
      withinThreshold: false,
      reason: `no baseline for ${scenario}; capture one with bun run test:visual --update-baseline`,
    };
  }
  const baselineSize = pngSize(baselinePath);
  const candidateSize = pngSize(candidatePath);
  if (
    baselineSize.width !== candidateSize.width ||
    baselineSize.height !== candidateSize.height
  ) {
    return {
      scenario,
      baselinePath,
      candidatePath,
      diffPath: null,
      changedRatio: 1,
      withinThreshold: false,
      reason: `size changed: baseline ${baselineSize.width}x${baselineSize.height}, candidate ${candidateSize.width}x${candidateSize.height}`,
    };
  }
  fs.mkdirSync(diffDir, { recursive: true });
  const diffPath = path.join(diffDir, `${scenario}-diff.png`);
  const changedRatio = diffPngs(baselinePath, candidatePath, diffPath);
  return {
    scenario,
    baselinePath,
    candidatePath,
    diffPath,
    changedRatio,
    withinThreshold: changedRatio <= threshold,
    reason: null,
  };
}
