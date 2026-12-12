/**
 * Finding and starting the Rust backend the terminal client speaks to.
 *
 * The terminal client is a TypeScript process; the business logic lives in
 * the existing `agentgauge` binary (the same one behind the desktop app).
 * Discovery order: an explicit override, the `PATH`, then the known install
 * locations per platform. When no host is listening, the client spawns
 * `agentgauge serve` as a detached process — detached because closing the
 * terminal client must never interrupt a service another client may be
 * about to use; the host idles itself out instead.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import type { Endpoint } from "./endpoint";

/** The env var that points a client at a specific backend binary. */
const BIN_OVERRIDE = "AGENTGAUGE_BIN";

/** What discovery produced. */
export interface BackendBinary {
  readonly path: string;
}

/** Why no backend could be found or started. */
export class BackendUnavailable extends Error {
  /** A client-side kind, so agents can distinguish it from provider errors. */
  readonly kind = "backendUnavailable";

  constructor(message: string) {
    super(message);
    this.name = "BackendUnavailable";
  }
}

/** The executable names the backend answers to, per platform. */
function binaryNames(): string[] {
  if (process.platform === "win32") {
    const pathext =
      process.env.PATHEXT?.split(";").filter(Boolean) ?? [".exe", ".cmd"];
    return pathext.map((ext) => `agentgauge${ext.toLowerCase()}`);
  }
  return ["agentgauge"];
}

/** The per-platform install locations the app's own bundlers use. */
function knownLocations(): string[] {
  const candidates: string[] = [];
  if (process.platform === "darwin") {
    candidates.push(
      "/Applications/AgentGauge.app/Contents/MacOS/agentgauge",
      path.join(
        process.env.HOME ?? "",
        "Applications/AgentGauge.app/Contents/MacOS/agentgauge",
      ),
    );
  }
  if (process.platform === "win32") {
    const localPrograms = path.join(
      process.env.LOCALAPPDATA ?? "",
      "Programs",
      "AgentGauge",
    );
    candidates.push(
      path.join(localPrograms, "agentgauge.exe"),
      path.join(process.env["ProgramFiles"] ?? "", "AgentGauge", "agentgauge.exe"),
      path.join(
        process.env["ProgramFiles(x86)"] ?? "",
        "AgentGauge",
        "agentgauge.exe",
      ),
    );
  }
  if (process.platform === "linux") {
    candidates.push(
      path.join(process.env.HOME ?? "", ".local/bin/agentgauge"),
      "/usr/local/bin/agentgauge",
    );
  }
  return candidates.filter((candidate) => candidate.length > 0);
}

/** Locates the backend binary, or explains what to install. */
export function discoverBackend(env: NodeJS.ProcessEnv = process.env): BackendBinary {
  const override = env[BIN_OVERRIDE];
  if (override && override.length > 0) {
    if (fs.existsSync(override)) {
      return { path: override };
    }
    throw new BackendUnavailable(
      `${BIN_OVERRIDE} points at "${override}", which does not exist.`,
    );
  }

  const names = new Set(binaryNames());
  const directories = (env.PATH ?? "")
    .split(process.platform === "win32" ? ";" : ":")
    .filter((directory) => directory.length > 0);
  for (const directory of directories) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (fs.existsSync(candidate)) {
        return { path: candidate };
      }
    }
  }
  for (const candidate of knownLocations()) {
    if (fs.existsSync(candidate)) {
      return { path: candidate };
    }
  }

  throw new BackendUnavailable(
    "No AgentGauge app was found. Install the desktop app (which provides the shared backend), or point AGENTGAUGE_BIN at its `agentgauge` executable.",
  );
}

/**
 * Spawns `agentgauge serve` detached from this process.
 *
 * Detached + stdio ignored: the host outlives the client that started it and
 * writes only to its own log file, so a closing terminal leaves nothing
 * flashing and nothing interrupted.
 */
export function spawnServeHost(
  backend: BackendBinary,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const child = spawn(backend.path, ["serve"], {
    detached: true,
    stdio: "ignore",
    env,
    ...(process.platform === "win32"
      ? { windowsHide: true }
      : {}),
  });
  child.unref();
}

/** Waits until `probe` reports the host is reachable, or times out. */
export async function waitForEndpoint(
  endpoint: Endpoint,
  probe: (endpoint: Endpoint) => Promise<boolean>,
  deadlineMs = 10_000,
): Promise<void> {
  const started = Date.now();
  let delayMs = 100;
  for (;;) {
    if (await probe(endpoint)) return;
    if (Date.now() - started >= deadlineMs) {
      throw new BackendUnavailable(
        "The AgentGauge service did not become reachable in time.",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    delayMs = Math.min(delayMs * 2, 500);
  }
}
