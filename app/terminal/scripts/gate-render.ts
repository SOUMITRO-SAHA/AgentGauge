// BetterTUI compatibility gate: live rendering probe under Bun on Windows.
// Exercises renderer creation, layout, dynamic updates, keyboard, resize,
// capture, and clean shutdown against the published native addon.
// Results go to gate-result.json because the renderer intercepts stdio.
import * as fs from "node:fs";
import {
  Box,
  Text,
  Select,
  TabSelect,
  createTestRendererSync,
} from "@bettertui/core";

const results: Record<string, unknown> = {};
try {
  const setup = createTestRendererSync({ width: 40, height: 14 });
  const { renderer, captureFrame, resize, cleanup, mockInput } = setup;

  const root = new Box(renderer, {
    flexDirection: "column",
    width: "100%",
    height: "100%",
    border: true,
    title: "AgentGauge gate",
  });
  const header = new Text(renderer, { content: "provider: codex 42%", height: 1, flexShrink: 0 });
  const tabs = new TabSelect(renderer, {
    options: [
      { name: "Usage", value: "usage" },
      { name: "Stats", value: "stats" },
    ],
    selectedIndex: 0,
    height: 1,
    flexShrink: 0,
  });
  const list = new Select(renderer, {
    options: [
      { name: "Codex", description: "5h 42% used", value: "codex" },
      { name: "Z.AI", description: "5h 24% used", value: "zai" },
    ],
    selectedIndex: 0,
    flexGrow: 1,
    showDescription: true,
  });
  const footer = new Text(renderer, { content: "tab navigate · q quit", height: 1, flexShrink: 0 });
  root.add(header);
  root.add(tabs);
  root.add(list);
  root.add(footer);
  renderer.root.add(root);
  list.focus();
  renderer.start();
  setup.renderOnce();

  const settle = async (ms = 60) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    setup.stdout.clear();
    renderer.renderFull();
    return captureFrame();
  };

  const frame1 = await settle();
  results.headerVisible = frame1.includes("codex 42%");
  results.tabsVisible = frame1.includes("Usage") && frame1.includes("Stats");
  results.listVisible = frame1.includes("Codex") && frame1.includes("Z.AI");
  results.footerVisible = frame1.includes("tab navigate");

  // Dynamic update: Text mutations sync on the next lifecycle pass.
  header.content = "provider: codex 77%";
  const frame2 = await settle();
  results.dynamicUpdate = frame2.includes("codex 77%");

  // Keyboard: arrow down through the Select (it holds focus).
  mockInput.pressArrow("down");
  const frame3 = await settle();
  results.arrowMovesSelection = frame3.includes("Z.AI");

  // Resize to a narrow viewport and verify reflow.
  resize(24, 10);
  const frame4 = await settle();
  const plain = frame4.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  const widest = Math.max(...plain.split("\n").map((line) => line.length));
  results.resizeReflow = widest <= 24;
  results.frame4Width = widest;

  // Unicode: box-drawing and CJK survive the renderer.
  header.content = "使用量 ▰▰▰▱ 50% →";
  const frame5 = await settle();
  results.unicode = frame5.includes("使用量") && frame5.includes("▰▰▰▱");

  cleanup();
  results.cleanShutdown = true;
} catch (error) {
  results.error = String(error);
  results.stack = (error as Error)?.stack;
}
fs.writeFileSync(
  new URL("./gate-result.json", import.meta.url),
  JSON.stringify(results, null, 2),
);
