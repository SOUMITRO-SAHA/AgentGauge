import { expect, $, browser } from "@wdio/globals";

import {
  boot,
  clickDisplayed,
  dispatchCalls,
  gotoView,
  liveSnapshot,
  clearSeededStores,
  subscription,
  type DispatchFixtures,
} from "../fixtures.js";

after(() => {
  clearSeededStores();
});

async function bootAutomationAntigravity(
  overrides: Partial<DispatchFixtures> = {},
): Promise<void> {
  await boot({
    visible: false,
    usage: liveSnapshot(),
    installed: true,
    version: "codex-cli 0.159.0",
    widgetEmbedded: true,
    widgetSupported: true,
    automationRunning: false,
    antigravityInstalled: true,
    subscriptions: [subscription()],
    ...overrides,
  });
  await gotoView("automation");
}

describe("automation (antigravity)", () => {
  it("shows a monitor-only Antigravity card while its CLI is detected", async () => {
    await bootAutomationAntigravity();

    const tab = $('[data-testid="automation-connection-tab-antigravity"]');
    await expect(tab).toExist();
    await expect(tab).toHaveText(expect.stringContaining("Antigravity"));
    await expect(tab).toHaveText(expect.stringContaining("Inactive"));

    await clickDisplayed('[data-testid="automation-connection-tab-antigravity"]');

    const panel = $('[data-testid="automation-panel-antigravity"]');
    await expect(panel).toExist();
    await expect(panel).toHaveText(
      expect.stringContaining("not supported for Antigravity"),
    );
    await expect(
      $('[data-testid="automation-status-antigravity"]'),
    ).toHaveText(expect.stringContaining("Stopped"));
    await expect(
      $('[data-testid="kickoff-model-antigravity"]'),
    ).not.toExist();

    await clickDisplayed('[data-testid="automation-toggle-antigravity"]');

    await browser.waitUntil(
      async () => {
        const calls = await dispatchCalls();
        return calls.some(
          (request) =>
            request.type === "startAutomation" &&
            request.kind === "antigravity",
        );
      },
      { timeout: 10_000, timeoutMsg: "startAutomation was never dispatched" },
    );
    const calls = await dispatchCalls();
    const kickoffWrites = calls.filter(
      (request) =>
        request.type === "setKickoffEnabled" &&
        request.kind === "antigravity",
    );
    expect(kickoffWrites).toHaveLength(0);
  });

  it("shows no Antigravity connection while its CLI is absent", async () => {
    await bootAutomationAntigravity({ antigravityInstalled: false });

    await expect(
      $('[data-testid="automation-panel-codex"]'),
    ).toExist();
    await expect(
      $('[data-testid="automation-connection-tab-antigravity"]'),
    ).not.toExist();
  });

  it("surfaces an Antigravity rollover with its own acknowledge", async () => {
    await bootAutomationAntigravity({
      automationRunningByKind: { antigravity: true },
      automationRolledOver: "antigravity",
    });

    await clickDisplayed('[data-testid="automation-connection-tab-antigravity"]');

    await expect(
      $('[data-testid="automation-rolled-over-antigravity"]'),
    ).toExist();
    await expect(
      $('[data-testid="automation-status-antigravity"]'),
    ).toHaveText(expect.stringContaining("Running"));

    await clickDisplayed(
      '[data-testid="automation-acknowledge-antigravity"]',
    );

    await browser.waitUntil(
      async () => {
        const calls = await dispatchCalls();
        return calls.some(
          (request) =>
            request.type === "acknowledgeRollover" &&
            request.kind === "antigravity",
        );
      },
      {
        timeout: 10_000,
        timeoutMsg: "acknowledgeRollover was never dispatched",
      },
    );
  });
});
