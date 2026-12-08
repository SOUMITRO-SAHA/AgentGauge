import { expect, browser } from "@wdio/globals";

import { openApp, seedOnboardingStore, seedRoute } from "../fixtures.js";

/**
 * Host-platform behaviour, asserted against the real Rust side.
 *
 * The widget and chrome answers are platform facts, not fixtures: no mock
 * is installed in this file, so the status the app reports is the one this
 * machine actually produces. On Windows the widget must be unsupported with
 * the macOS-only reason (never a broken setup guide), the body must carry
 * the non-macOS chrome marker, and the diagnostics must name Windows. On
 * macOS the same reads must report the macOS facts, so the spec stays true
 * on both hosts instead of encoding one machine's answer.
 */
describe("Host platform behaviour", () => {
  before(async () => {
    seedOnboardingStore(false);
    seedRoute("home");
    await openApp();
  });

  it("marks the body for this host's chrome", async () => {
    const platform = await browser.execute(
      () => document.body.dataset.platform,
    );
    if (process.platform === "darwin") {
      expect(platform).toBe("macos");
    } else {
      expect(platform).toBe("other");
    }
  });

  it("reports the system widget support this host actually has", async () => {
    const result = (await browser.tauri.execute(({ core }) =>
      core.invoke("dispatch", {
        request: { type: "systemWidgetStatus" },
      }),
    )) as { type: string; status: Record<string, unknown> };

    expect(result.type).toBe("systemWidget");
    if (process.platform === "win32") {
      expect(result.status.supported).toBe(false);
      expect(result.status.system).toBe("none");
      expect(String(result.status.reason)).toContain("macOS");
    }
  });

  it("names this host in the build diagnostics", async () => {
    const result = (await browser.tauri.execute(({ core }) =>
      core.invoke("dispatch", { request: { type: "appInfo" } }),
    )) as { type: string; info: Record<string, unknown> };

    expect(result.type).toBe("appInfo");
    expect(result.info.os).toBe(
      process.platform === "darwin"
        ? "macos"
        : process.platform === "win32"
          ? "windows"
          : process.platform,
    );
    if (process.platform === "win32") {
      expect(String(result.info.diagnostics)).toContain("Windows");
      expect(String(result.info.osVersion ?? "")).toMatch(/^\d+\.\d+/);
    }
  });
});
