/**
 * Stages the native engine beside the compiled binary.
 *
 * `bun build --compile` bundles the TypeScript, but the Rust engine ships as
 * a platform-specific `.node` addon (`@bettertui/core-win32-x64` and
 * friends). The build marks that package `--external`, so the compiled
 * binary resolves it at runtime from `<binary dir>/node_modules/…` — this
 * script copies the installed platform package there, and the distribution
 * is the binary plus that one folder.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const triple = `${process.platform}-${process.arch}`;
const source = path.join(root, "node_modules", "@bettertui", `core-${triple}`);
const destination = path.join(root, "target", "node_modules", "@bettertui", `core-${triple}`);

if (!fs.existsSync(source)) {
  console.error(`post-build: the platform package is missing at ${source}; run bun install`);
  process.exit(1);
}

fs.rmSync(path.join(root, "target", "node_modules"), { recursive: true, force: true });
fs.mkdirSync(path.dirname(destination), { recursive: true });
fs.cpSync(source, destination, { recursive: true });

// The addon must exist, or the binary would only fail at first render.
const addon = fs.readdirSync(destination).find((file) => file.endsWith(".node"));
if (!addon) {
  console.error(`post-build: no .node addon inside ${destination}`);
  process.exit(1);
}

console.log(`post-build: staged @bettertui/core-${triple} (${addon})`);
