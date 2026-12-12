/**
 * The cross-platform quick gate (`bun run test:all`).
 *
 * Preflight → frontend unit tests → Rust tests → full native e2e suite →
 * report. The platform-specific scenarios (tray, Task Scheduler, installers,
 * release check, visual baselines) belong to `test:windows` / the future
 * macOS leg.
 */

import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);

async function main(): Promise<number> {
  let failed = 0;

  for (const [name, command, args] of [
    ["environment preflight", "bun", ["run", "scripts/testing/preflight.ts"]],
    ["frontend unit tests", "bun", ["run", "test:unit"]],
    ["Rust tests", "cargo", ["test", "--features", "testkit"]],
    ["native e2e suite", "bun", ["run", "test:native"]],
    ["report", "bun", ["run", "scripts/testing/report.ts"]],
  ] as const) {
    console.log(`\n=== ${name} ===`);
    try {
      const { stdout } = await run(command, args, {
        cwd: name === "Rust tests" ? path.join(appDir, "src-tauri") : appDir,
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

  void repoRoot;
  if (failed > 0) {
    console.error(`\n${failed} stage(s) failed.`);
    return 1;
  }
  console.log("\nAll stages passed.");
  return 0;
}

process.exitCode = await main();
