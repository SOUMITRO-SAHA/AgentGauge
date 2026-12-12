import path from "node:path";
import { defineConfig } from "vitest/config";

// Terminal unit and rendering tests. Anything that needs the real backend or
// a real terminal belongs in `test:e2e` (cargo + portable-pty), which drives
// the compiled binary through a PTY.
export default defineConfig({
  resolve: {
    alias: {
      // The protocol schema is shared with the desktop client, never ported.
      "~": path.resolve(import.meta.dirname, "..", "app", "src"),
    },
  },
  test: {
    environment: "node",
    globals: true,
    include: ["src/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
