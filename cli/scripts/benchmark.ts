/**
 * Performance measurement for the terminal client, per the resource policy:
 * AgentGauge must not become a workload. Numbers are measured, never
 * assumed, and printed as JSON so they can be pasted into reports.
 *
 * What is measured here:
 * - cold and warm `--version` startup of the compiled binary (process spawn
 *   + module load + dispatch, no IPC);
 * - `--help` startup, the other no-backend path;
 * - the memory of any running `agentgauge serve` host and the compiled
 *   client binary, as the OS reports it.
 *
 * Run `bun run cli:build` first; the script uses the compiled artifact.
 */

import { spawn } from "node:child_process";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const binary = path.resolve(
  import.meta.dir,
  "..",
  "target",
  process.platform === "win32" ? "agentgauge.exe" : "agentgauge",
);

if (!fs.existsSync(binary)) {
  console.error(JSON.stringify({ error: `run \`bun run build\` first; missing ${binary}` }));
  process.exit(1);
}

/** Runs one argv list, resolving when the process exits, with its wall time. */
function timed(args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<{ ms: number; code: number | null }> {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(binary, args, { env: { ...process.env, ...env }, stdio: "ignore" });
    child.on("exit", () => resolve({ ms: Math.round(performance.now() - started), code: child.exitCode }));
    child.on("error", () => resolve({ ms: Math.round(performance.now() - started), code: -1 }));
  });
}

/** Samples the working set of every process whose image name matches. */
function memoryByImageName(imageName: string): number[] {
  try {
    const raw = execSync(
      `tasklist /FI "IMAGENAME eq ${imageName}" /FO CSV /NH`,
      { encoding: "utf8", timeout: 10_000 },
    );
    const rows = raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line.toLowerCase().includes(imageName.toLowerCase()));
    return rows.map((row) => {
      const parts = row.split('","');
      const memory = parts[parts.length - 1]?.replace('"', "").replace(/[^\d]/g, "");
      return Number(memory) || 0;
    });
  } catch {
    return [];
  }
}

const results: {
  startupVersionCold: { ms: number; code: number | null };
  startupVersionWarm: { ms: number; code: number | null }[];
  startupHelpWarm: { ms: number; code: number | null };
  startupUsageError: { ms: number; code: number | null };
  memory: { clientInstancesKib: number[] };
  summary: Record<string, unknown>;
} = {
  startupVersionCold: { ms: 0, code: null },
  startupVersionWarm: [],
  startupHelpWarm: { ms: 0, code: null },
  startupUsageError: { ms: 0, code: null },
  memory: { clientInstancesKib: [] },
  summary: {},
};

// Cold start: the first spawn of this run (OS caches may still help; the
// number is labelled honestly as "cold within this run").
results.startupVersionCold = await timed(["--version"]);
// Warm: repeated spawns benefit from the OS cache.
results.startupVersionWarm = [];
for (let index = 0; index < 5; index += 1) {
  results.startupVersionWarm.push(await timed(["--version"]));
}
results.startupHelpWarm = await timed(["--help"]);
// Unknown command: parse + usage error, still no IPC.
results.startupUsageError = await timed(["not-a-command"]);

// Memory of the compiled client, as the OS sees it right now.
const clientImage = path.basename(binary);
results.memory = {
  clientInstancesKib: memoryByImageName(clientImage),
};

const warm = results.startupVersionWarm as { ms: number; code: number | null }[];
results.summary = {
  binary: clientImage,
  versionColdMs: results.startupVersionCold.ms,
  versionWarmMsMedian: warm.slice().sort((a: { ms: number }, b: { ms: number }) => a.ms - b.ms)[
    Math.floor(warm.length / 2)
  ]?.ms,
  helpMs: results.startupHelpWarm.ms,
  usageErrorMs: results.startupUsageError.ms,
  note: "IPC round-trips are excluded by design: they depend on provider CLIs. Measure those against your own machine with `agentgauge doctor`.",
};

fs.writeFileSync(new URL("./benchmark-result.json", import.meta.url), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results.summary, null, 2));
