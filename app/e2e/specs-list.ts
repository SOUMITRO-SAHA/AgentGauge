import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Single ordered list of feature and self-test specs run by `wdio.conf.ts`
 * and `scripts/testing/e2e-chunked.ts`.
 *
 * `capabilities.e2e.ts` runs first as the harness self-test; `audit.e2e.ts`
 * and `visual/screens.e2e.ts` are intentionally excluded because they have
 * their own entry points.
 */
export const E2E_SPEC_FILES: readonly string[] = [
  path.join(here, "specs", "capabilities.e2e.ts"),
  path.join(here, "specs", "features", "onboarding-startup.e2e.ts"),
  path.join(here, "specs", "features", "onboarding.e2e.ts"),
  path.join(here, "specs", "features", "persistence.e2e.ts"),
  path.join(here, "specs", "features", "dashboard.e2e.ts"),
  path.join(here, "specs", "features", "cli-detection.e2e.ts"),
  path.join(here, "specs", "features", "usage-tabs.e2e.ts"),
  path.join(here, "specs", "features", "kickoff.e2e.ts"),
  path.join(here, "specs", "features", "automation.e2e.ts"),
  path.join(here, "specs", "features", "automation-antigravity.e2e.ts"),
  path.join(here, "specs", "features", "widget.e2e.ts"),
  path.join(here, "specs", "features", "widget-setup.e2e.ts"),
  path.join(here, "specs", "features", "settings.e2e.ts"),
  path.join(here, "specs", "features", "updates.e2e.ts"),
  path.join(here, "specs", "features", "styling.e2e.ts"),
  path.join(here, "specs", "features", "stats", "stats.e2e.ts"),
  path.join(here, "specs", "features", "stats", "volume-access-gate.e2e.ts"),
  path.join(here, "specs", "features", "stats", "all-plans.e2e.ts"),
  path.join(here, "specs", "features", "stats", "codex-loading.e2e.ts"),
  path.join(here, "specs", "features", "stats", "model-cost-display.e2e.ts"),
  path.join(here, "specs", "features", "stats", "model-mix-cache.e2e.ts"),
  path.join(here, "specs", "features", "stats", "heatmap.e2e.ts"),
  path.join(here, "specs", "features", "stats", "cost-trends.e2e.ts"),
  path.join(here, "specs", "features", "stats", "local-sessions.e2e.ts"),
  path.join(here, "specs", "features", "stats", "responsive.e2e.ts"),
  path.join(here, "specs", "features", "antigravity-stats.e2e.ts"),
  path.join(here, "specs", "features", "process", "process.e2e.ts"),
  path.join(here, "specs", "features", "process", "responsive.e2e.ts"),
  path.join(here, "specs", "features", "process", "cpu-ports.e2e.ts"),
  path.join(here, "specs", "features", "process", "storage-service.e2e.ts"),
  path.join(here, "specs", "features", "process", "freshness-error.e2e.ts"),
  path.join(here, "specs", "features", "navigation.e2e.ts"),
  path.join(here, "specs", "features", "sidebar-collapse.e2e.ts"),
  path.join(here, "specs", "features", "dev-test-screen.e2e.ts"),
  path.join(here, "specs", "features", "windows-platform.e2e.ts"),
  path.join(here, "specs", "onboarding-visual.e2e.ts"),
];

/** Ordered smoke subset run by `bun run test:smoke` (`--suite smoke`). */
export const SMOKE_SPEC_FILES: readonly string[] = [
  path.join(here, "specs", "capabilities.e2e.ts"),
  path.join(here, "specs", "features", "navigation.e2e.ts"),
  path.join(here, "specs", "features", "dashboard.e2e.ts"),
];
