import { afterEach, describe, expect, it } from "vitest";

import {
  appDataDir,
  classify,
  endpointCandidates,
  hostDataDir,
  isDevIpc,
} from "./endpoint";

const cleanEnv = (): NodeJS.ProcessEnv => ({
  HOME: "/home/tester",
  USERPROFILE: "C:\\Users\\tester",
});

describe("endpoint resolution", () => {
  afterEach(() => {
    delete process.env.AGENTGAUGE_IPC_ENDPOINT;
    delete process.env.AGENTGAUGE_IPC_DEV;
    delete process.env.AGENTGAUGE_DATA_DIR;
  });

  it("an explicit override wins over every default", () => {
    const candidates = endpointCandidates({
      AGENTGAUGE_IPC_ENDPOINT: "\\\\.\\pipe\\agentgauge-test",
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toEqual({
      kind: "pipe",
      name: "\\\\.\\pipe\\agentgauge-test",
    });
  });

  it("the default pipe name carries the dev suffix only in dev mode", () => {
    if (process.platform !== "win32") return;
    const release = endpointCandidates(cleanEnv());
    expect(release[0]).toEqual({ kind: "pipe", name: "\\\\.\\pipe\\agentgauge-ipc" });
    const dev = endpointCandidates({ ...cleanEnv(), AGENTGAUGE_IPC_DEV: "1" });
    expect(dev[0]).toEqual({ kind: "pipe", name: "\\\\.\\pipe\\agentgauge-ipc-dev" });
  });

  it("the default socket lives in the app data directory", () => {
    if (process.platform === "win32") return;
    const [candidate] = endpointCandidates(cleanEnv());
    expect(candidate.kind).toBe("socket");
    if (candidate.kind !== "socket") return;
    expect(candidate.path).toContain("agentgauge-ipc.sock");
    expect(candidate.path).toContain(appDataDir(cleanEnv()));
  });

  it("the data dir sandbox applies only in dev mode", () => {
    if (process.platform === "win32") return;
    const sandboxOnly = hostDataDir({
      AGENTGAUGE_DATA_DIR: "/tmp/sandbox",
      AGENTGAUGE_IPC_DEV: "1",
    });
    expect(sandboxOnly).toBe("/tmp/sandbox");
    const withoutDev = hostDataDir({
      AGENTGAUGE_DATA_DIR: "/tmp/sandbox",
    });
    expect(withoutDev).toBe(appDataDir({}));
  });

  it("dev mode is opt-in, not inferred from unrelated variables", () => {
    expect(isDevIpc({})).toBe(false);
    expect(isDevIpc({ AGENTGAUGE_IPC_DEV: "1" })).toBe(true);
    expect(isDevIpc({ AGENTGAUGE_IPC_DEV: "true" })).toBe(true);
    expect(isDevIpc({ AGENTGAUGE_IPC_DEV: "0" })).toBe(false);
  });

  it("an override string classifies by shape, matching the host", () => {
    if (process.platform === "win32") {
      expect(classify("\\\\.\\pipe\\agentgauge-x")).toEqual({
        kind: "pipe",
        name: "\\\\.\\pipe\\agentgauge-x",
      });
      expect(classify("C:\\temp\\agentgauge.sock")).toEqual({
        kind: "socket",
        path: "C:\\temp\\agentgauge.sock",
      });
    } else {
      expect(classify("/tmp/agentgauge.sock")).toEqual({
        kind: "socket",
        path: "/tmp/agentgauge.sock",
      });
    }
  });
});
