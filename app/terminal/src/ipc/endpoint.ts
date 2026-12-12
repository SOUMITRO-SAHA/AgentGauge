/**
 * Where the AgentGauge IPC host listens, resolved exactly as the Rust side
 * resolves it (`modules::ipc_host::Endpoint`), so a client and a host agree
 * on a meeting point without any discovery protocol.
 *
 * The two sides must stay in lockstep:
 * - a Windows named pipe `\\.\pipe\agentgauge-ipc`, suffixed `-dev` in
 *   development;
 * - a Unix domain socket `agentgauge-ipc[-dev].sock` inside the app data
 *   directory.
 *
 * A debug backend derives the suffix from its own build type, which the
 * client cannot see — so the suffix here comes from `AGENTGAUGE_IPC_DEV`,
 * the same switch that puts a debug binary into a sandboxed data dir. An
 * explicit `AGENTGAUGE_IPC_ENDPOINT` overrides everything, which is what the
 * automated tests use to pin a private endpoint.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** The app's bundle identifier — the directory the Rust stores live under. */
const BUNDLE_ID = "com.soumitrasaha.agentgauge";

/** Which shape an endpoint candidate takes. */
export type Endpoint =
  | { readonly kind: "pipe"; readonly name: string }
  | { readonly kind: "socket"; readonly path: string };

const DEV_FLAG = "AGENTGAUGE_IPC_DEV";
const OVERRIDE_FLAG = "AGENTGAUGE_IPC_ENDPOINT";

/** Whether the client should speak to a development (debug) backend. */
export function isDevIpc(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[DEV_FLAG] === "1" || env[DEV_FLAG] === "true";
}

/**
 * The app data directory the Rust side derives its paths from.
 *
 * Mirrors `shared::app_support`: `~/Library/Application Support` on macOS,
 * `%APPDATA%` (falling back to a path derived from `USERPROFILE`) on Windows,
 * the XDG data home on Linux.
 */
export function appDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", BUNDLE_ID);
  }
  if (process.platform === "win32") {
    const appData =
      env.APPDATA ||
      (env.USERPROFILE
        ? path.join(env.USERPROFILE, "AppData", "Roaming")
        : path.join(home, "AppData", "Roaming"));
    return path.join(appData, BUNDLE_ID);
  }
  const xdg = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return path.join(xdg, BUNDLE_ID);
}

/**
 * The data directory a development backend uses: the e2e sandbox when one is
 * pointed at, otherwise the real one. `AGENTGAUGE_DATA_DIR` is honoured here
 * only alongside `AGENTGAUGE_IPC_DEV`, mirroring the Rust side where the
 * sandbox switch exists in debug builds only.
 */
export function hostDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (isDevIpc(env)) {
    const sandbox = env.AGENTGAUGE_DATA_DIR;
    if (sandbox && sandbox.length > 0) return sandbox;
  }
  return appDataDir(env);
}

/** One candidate endpoint, in the order the client should try them. */
export function endpointCandidates(
  env: NodeJS.ProcessEnv = process.env,
): Endpoint[] {
  const override = env[OVERRIDE_FLAG];
  if (override && override.length > 0) {
    return [classify(override)];
  }
  const suffix = isDevIpc(env) ? "-dev" : "";
  if (process.platform === "win32") {
    return [{ kind: "pipe", name: `\\\\.\\pipe\\agentgauge-ipc${suffix}` }];
  }
  return [
    {
      kind: "socket",
      path: path.join(hostDataDir(env), `agentgauge-ipc${suffix}.sock`),
    },
  ];
}

/** Classifies an override string the same way the Rust host does. */
export function classify(raw: string): Endpoint {
  if (process.platform !== "win32") {
    return { kind: "socket", path: raw };
  }
  const looksLikeFsPath =
    (raw.length >= 3 && raw[1] === ":" && (raw[2] === "\\" || raw[2] === "/")) ||
    raw.startsWith("\\\\?\\");
  return looksLikeFsPath
    ? { kind: "socket", path: raw }
    : { kind: "pipe", name: raw };
}

/** Removes a stale socket file before anything binds or connects. */
export function prepareSocketPath(endpoint: Endpoint): void {
  if (endpoint.kind === "socket") {
    try {
      fs.unlinkSync(endpoint.path);
    } catch {
      // Absent is the normal case; unreadable is the host's problem.
    }
  }
}
