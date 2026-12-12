import { describe, expect, it, vi } from "vitest";

import { Box, createTestRendererSync, type CliRenderer } from "@bettertui/core";

import { providerRow, freshnessMark } from "./widgets";

const setupRenderer = (width = 60, height = 20) =>
  createTestRendererSync({ width, height });

const fixtureLine = {
  label: "Codex",
  detail: "live",
  freshness: "live" as const,
  reason: null,
  fiveHour: { usedPercent: 42 },
  fiveHourReset: "2h 18m",
  weekly: { usedPercent: 68 },
  weeklyReset: "3d 4h",
};

const renderOnce = async (renderer: CliRenderer) => {
  // Text content syncs on the next frame-loop lifecycle pass.
  await new Promise((resolve) => setTimeout(resolve, 60));
  renderer.renderFull();
  await new Promise((resolve) => setTimeout(resolve, 10));
};

describe("providerRow", () => {
  it("renders the provider name, both windows, and their countdowns", async () => {
    const setup = setupRenderer();
    const { renderer, stdout, cleanup } = setup;
    const root = new Box(renderer, { width: "100%", height: "100%" });
    const row = providerRow(renderer, fixtureLine);
    root.add(row);
    renderer.root.add(root);
    renderer.start();
    await renderOnce(renderer);

    const plain = stdout.getOutput();
    expect(plain).toContain("Codex");
    expect(plain).toContain("live");
    expect(plain).toContain("42%");
    expect(plain).toContain("68%");
    expect(plain).toContain("2h 18m");
    expect(plain).toContain("3d 4h");
    cleanup();
  });

  it("an unavailable provider explains itself instead of drawing bars", async () => {
    const setup = setupRenderer();
    const { renderer, stdout, cleanup } = setup;
    const root = new Box(renderer, { width: "100%", height: "100%" });
    root.add(
      providerRow(renderer, {
        label: "Antigravity",
        freshness: "unavailable",
        reason: "the agy CLI is not installed",
      }),
    );
    renderer.root.add(root);
    renderer.start();
    await renderOnce(renderer);

    const plain = stdout.getOutput();
    expect(plain).toContain("Antigravity");
    expect(plain).toContain("unavailable");
    expect(plain).toContain("the agy CLI is not installed");
    expect(plain).not.toContain("▰");
    cleanup();
  });

  it("a layout survives resizing to a wide terminal", async () => {
    const setup = setupRenderer(40, 12);
    const { renderer, stdout, resize, cleanup } = setup;
    const root = new Box(renderer, { width: "100%", height: "100%" });
    root.add(providerRow(renderer, fixtureLine));
    renderer.root.add(root);
    renderer.start();
    await renderOnce(renderer);
    stdout.clear();
    resize(80, 12);
    await renderOnce(renderer);
    const plain = stdout.getOutput();
    expect(plain).toContain("Codex");
    expect(plain).toContain("42%");
    cleanup();
  });
});

describe("freshnessMark", () => {
  it("every freshness has a word, so colour is never the only channel", () => {
    for (const freshness of ["live", "cached", "stale", "unavailable"] as const) {
      const mark = freshnessMark(freshness);
      expect(mark.word.length).toBeGreaterThan(0);
    }
    expect(freshnessMark("live").word).toBe("live");
    expect(freshnessMark("unavailable").kind).toBe("error");
  });
});

describe("dynamic updates", () => {
  it("a changed percentage reaches the next frame", async () => {
    const setup = setupRenderer();
    const { renderer, stdout, cleanup } = setup;
    const root = new Box(renderer, { width: "100%", height: "100%" });
    const row = providerRow(renderer, fixtureLine);
    root.add(row);
    renderer.root.add(root);
    renderer.start();
    await renderOnce(renderer);
    stdout.clear();

    const updated = { ...fixtureLine, fiveHour: { usedPercent: 77 } };
    const replacement = providerRow(renderer, updated);
    root.remove(row);
    row.destroyRecursively();
    root.add(replacement);
    await renderOnce(renderer);

    expect(stdout.getOutput()).toContain("77%");
    cleanup();
  });

  it("destroying a row detaches it from the frame loop", async () => {
    const setup = setupRenderer();
    const { renderer, cleanup } = setup;
    const root = new Box(renderer, { width: "100%", height: "100%" });
    const row = providerRow(renderer, fixtureLine);
    root.add(row);
    renderer.root.add(root);
    renderer.start();
    await renderOnce(renderer);
    const spy = vi.fn();
    row.on("destroyed", spy);
    root.remove(row);
    row.destroyRecursively();
    expect(spy).toHaveBeenCalled();
    cleanup();
  });
});
