import { expect, browser, $ } from "@wdio/globals";

import {
  dispatchCalls,
  statsWithStoredZaiHistory,
  clickDisplayed,
  expectDisplayed,
  clearSeededStores,
} from "../../fixtures.js";

/**
 * Stored history: the Stats tab renders its stored range from the database,
 * named by dates not by a live series sliced in the renderer. A range the
 * store cannot fill says which side is missing instead of posing as empty
 * days, and preset/custom choices re-ask the database — asserted through the
 * recorded `readStoredStats` calls, since the fixture answers the same
 * report to every range by design.
 *
 * Runs in the single ordered group configured in `wdio.conf.ts`.
 */

after(() => {
  clearSeededStores();
});

function dayKey(offsetDays: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

function storedReport() {
  const nulls = {
    requests: null,
    promptTokens: null,
    cachedTokens: null,
    outputTokens: null,
    sessions: null,
  };
  return {
    provider: "zai",
    source: "account",
    from: dayKey(-29),
    to: dayKey(0),
    totals: {
      tokens: 333000000,
      requests: null,
      sessions: null,
      peakDailyTokens: 222000000,
      promptTokens: null,
      cachedTokens: null,
    },
    days: [
      { day: dayKey(-9), tokens: 111000000, ...nulls },
      { day: dayKey(-1), tokens: 222000000, ...nulls },
    ],
    modelDays: [],
    models: [{ modelId: "glm-5.3", tokens: 222000000, requests: null }],
    coverage: {
      provider: "zai",
      source: "account",
      lastFetchedAt: 1791561935000,
      firstDay: dayKey(-9),
      lastDay: dayKey(-1),
      backfillCursor: null,
      headlineTokens: null,
      headlineRequests: null,
      windowDays: 30,
      windowPromptTokens: null,
      windowCachedTokens: null,
      windowHitRate: null,
    },
  };
}

function localKey(date: Date): string {
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

async function openStoredPanel(): Promise<void> {
  await statsWithStoredZaiHistory(storedReport());
  await clickDisplayed('[data-testid="stats-tab-zai"]');
  await expectDisplayed('[data-testid="stats-stored-history"]');
}

describe("stats stored history", () => {
  it("renders the stored range and names the sides storage cannot fill", async () => {
    await openStoredPanel();

    await expectDisplayed('[data-testid="stats-stored-history"]');
    await expectDisplayed('[data-testid="stats-stored-chart"]');
    await expectDisplayed('[data-testid="stats-stored-model-glm-5.3"]');

    const values = await browser.execute(() => {
      const read = (id: string) =>
        document
          .querySelector(`[data-testid="${id}"]`)
          ?.textContent?.replace(/\s+/g, " ") ?? "";
      return {
        tokens: read("stats-stored-tokens"),
        requests: read("stats-stored-requests"),
        coverage: read("stats-stored-coverage"),
      };
    });
    expect(values.tokens.replace(/\D/g, "")).toBe("333000000");
    expect(values.requests).toBe("Not reported");
    expect(values.coverage).toContain("nothing stored before");
    expect(values.coverage).toContain(dayKey(-9));
    expect(values.coverage).toContain("nothing stored after");
    expect(values.coverage).toContain(dayKey(-1));

    const asked = (await dispatchCalls()).filter(
      (call) => call.type === "readStoredStats",
    );
    expect(
      asked.some(
        (call) =>
          call.provider === "zai" &&
          call.source === "account" &&
          call.from === dayKey(-29) &&
          call.to === dayKey(0),
      ),
    ).toBe(true);
  });

  it("re-asks the database when the preset changes", async () => {
    await openStoredPanel();
    await clickDisplayed('[data-testid="stats-stored-preset-7d"]');

    await browser.waitUntil(
      async () =>
        (await dispatchCalls()).some(
          (call) =>
            call.type === "readStoredStats" &&
            call.from === dayKey(-6) &&
            call.to === dayKey(0),
        ),
      {
        timeout: 10000,
        timeoutMsg: "the 7d preset never re-asked for its range",
      },
    );
  });

  it("applies a custom calendar range", async () => {
    await openStoredPanel();
    const storedBefore = (await dispatchCalls()).filter(
      (call) => call.type === "readStoredStats",
    ).length;

    await clickDisplayed('[data-testid="stats-stored-preset-custom"]');
    await expectDisplayed('[data-testid="stats-stored-calendar"]');

    const now = new Date();
    const todayNum = now.getDate();
    if (todayNum < 3) {
      const previous = await $(
        '[data-testid="stats-stored-calendar"] [aria-label*="revious"]',
      );
      await previous.click();
    }
    const firstDay = todayNum < 3 ? 10 : todayNum - 2;
    const secondDay = todayNum < 3 ? 12 : todayNum;
    const expectedFrom = localKey(
      todayNum < 3
        ? new Date(now.getFullYear(), now.getMonth() - 1, firstDay)
        : new Date(now.getFullYear(), now.getMonth(), firstDay),
    );
    const expectedTo = localKey(
      todayNum < 3
        ? new Date(now.getFullYear(), now.getMonth() - 1, secondDay)
        : new Date(now.getFullYear(), now.getMonth(), secondDay),
    );

    const clickDayKey = async (key: string) => {
      const button = await $(
        `[data-testid="stats-stored-calendar"] [data-day="${key}"] button`,
      );
      await button.click();
    };

    await clickDayKey(expectedFrom);
    await clickDayKey(expectedTo);

    await browser.waitUntil(
      async () => {
        const calls = (await dispatchCalls()).filter(
          (call) => call.type === "readStoredStats",
        );
        const applied = calls[calls.length - 1];
        return (
          calls.length > storedBefore &&
          applied?.from === expectedFrom &&
          applied?.to === expectedTo
        );
      },
      {
        timeout: 10000,
        timeoutMsg: "the custom range never reached the database",
      },
    );
  });

  it("applies a single-day custom range on the second click of the same day", async () => {
    await openStoredPanel();
    await clickDisplayed('[data-testid="stats-stored-preset-custom"]');
    await expectDisplayed('[data-testid="stats-stored-calendar"]');

    const todayKey = localKey(new Date());
    const clickDayKey = async (key: string) => {
      const button = await $(
        `[data-testid="stats-stored-calendar"] [data-day="${key}"] button`,
      );
      await button.click();
    };
    await clickDayKey(todayKey);
    await clickDayKey(todayKey);

    await browser.waitUntil(
      async () => {
        const calls = (await dispatchCalls()).filter(
          (call) => call.type === "readStoredStats",
        );
        const applied = calls[calls.length - 1];
        return applied?.from === todayKey && applied?.to === todayKey;
      },
      {
        timeout: 10000,
        timeoutMsg: "the single-day range never reached the database",
      },
    );
  });
});
