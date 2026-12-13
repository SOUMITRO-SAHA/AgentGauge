import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { E2E_DATA_DIR } from "./data-dir.js";

const here = path.dirname(fileURLToPath(import.meta.url));

const appBinaryPath = process.env.AGENTGAUGE_E2E_BINARY
  ? path.resolve(process.env.AGENTGAUGE_E2E_BINARY)
  : path.resolve(
      here,
      "..",
      "src-tauri",
      "target",
      "debug",
      process.platform === "win32" ? "agentgauge.exe" : "agentgauge",
    );

export const config: WebdriverIO.Config = {
  runner: "local",
  specs: [
    [path.join(here, "specs", "visual", "screens.e2e.ts")],
  ],
  maxInstances: 1,
  specFileRetries: 0,
  logLevel: "info",
  bail: 0,
  waitforTimeout: 10_000,
  connectionRetryTimeout: 120_000,
  framework: "mocha",
  reporters: ["spec"],

  onPrepare() {
    fs.rmSync(E2E_DATA_DIR, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
    fs.mkdirSync(E2E_DATA_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(E2E_DATA_DIR, "onboarding.json"),
      JSON.stringify({ step: "done", dismissed: true }),
    );
  },

  services: [
    [
      "@wdio/tauri-service",
      {
        appBinaryPath,
        driverProvider: "embedded",
        env: { AGENTGAUGE_DATA_DIR: E2E_DATA_DIR },
      },
    ],
  ],

  capabilities: [
    {
      browserName: "wry",
      "tauri:options": {
        application: appBinaryPath,
      },
    },
  ],

  mochaOpts: {
    ui: "bdd",
    timeout: 150_000,
  },
};
