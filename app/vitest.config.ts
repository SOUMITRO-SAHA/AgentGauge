import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parsePositiveTimeout } from "./src/test/timeout.ts";

const srcDir = fileURLToPath(new URL("./src", import.meta.url));
const testTimeoutMs = parsePositiveTimeout(process.env.AGENTGAUGE_TEST_TIMEOUT_MS, 30_000);

// Unit and component tests only. Anything that needs the native window, a Rust
// process, or real IPC belongs in `bun run e2e`, which drives the real binary.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "~": path.resolve(srcDir) },
  },
  test: {
    environment: "jsdom",
    globals: true,
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    setupFiles: ["./src/test/setup.ts"],
    // Component renders on slower machines (notably Windows under load)
    // regularly exceed vitest's 5s defaults; 30s absorbs that without
    // letting a genuinely hung test burn minutes before failing.
    // Machines slower than that budget (verified: this repo's own Windows
    // test hardware cannot finish several component renders in 30s) can
    // raise it through AGENTGAUGE_TEST_TIMEOUT_MS without editing this
    // file; the default stays 30s for CI and every normal machine.
    testTimeout: testTimeoutMs,
    hookTimeout: testTimeoutMs,
  },
});