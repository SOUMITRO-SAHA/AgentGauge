import { expect, it } from "bun:test";

import { DOWNLOADS_BASE_URL, downloadsAreAvailable, macDownloadsVisible, UNIVERSAL_DMG } from "./downloads";

it("uses the GitHub Releases latest-asset download base", () => {
  expect(DOWNLOADS_BASE_URL).toBe(
    "https://github.com/SOUMITRO-SAHA/AgentGauge/releases/latest/download",
  );
});

it("keeps release links hidden until published artifacts are available", () => {
  expect(downloadsAreAvailable(undefined)).toBe(false);
  expect(downloadsAreAvailable("false")).toBe(false);
  expect(downloadsAreAvailable("true")).toBe(true);
});

it("shows downloads when the universal DMG is in a verified release", () => {
  expect(macDownloadsVisible(undefined, undefined)).toBe(false);
  expect(macDownloadsVisible("false", ["AgentGauge.app.tar.gz"])).toBe(false);
  expect(macDownloadsVisible("false", [UNIVERSAL_DMG])).toBe(true);
  expect(macDownloadsVisible("true", undefined)).toBe(true);
});
