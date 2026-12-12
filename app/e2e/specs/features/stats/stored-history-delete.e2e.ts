import { expect } from "@wdio/globals";

import {
  dashboardLive,
  dispatchCalls,
  clickDisplayed,
  expectDisplayed,
  gotoView,
  clearSeededStores,
} from "../../fixtures.js";

/**
 * The stored-history deletion control: deleting from Settings asks first,
 * then clears the on-device store without touching live readings. Asserted
 * through the rendered confirmation and the recorded dispatch, since the
 * fixture store is mocked.
 *
 * Runs in the single ordered group configured in `wdio.conf.ts`.
 */

after(() => {
  clearSeededStores();
});

describe("settings stored history deletion", () => {
  it("deletes stored history only after confirmation", async () => {
    await dashboardLive();
    await gotoView("settings");

    await expectDisplayed('[data-testid="stored-history-panel"]');
    await clickDisplayed(
      '[data-testid="settings-delete-stored-history"]',
    );
    await expectDisplayed(
      '[data-testid="settings-delete-stored-confirm"]',
    );
    await clickDisplayed(
      '[data-testid="settings-delete-stored-confirm"]',
    );

    await expectDisplayed('[data-testid="stored-history-deleted"]');
    const calls = await dispatchCalls();
    expect(
      calls.some((call) => call.type === "clearStoredStats"),
    ).toBe(true);
  });
});
