// Isolated Unicode probe: does Text render CJK + box-drawing?
import * as fs from "node:fs";
import { Box, Text, createTestRendererSync, stripAnsiSequences } from "@bettertui/core";

const results: Record<string, unknown> = {};
try {
  const setup = createTestRendererSync({ width: 40, height: 6 });
  const { renderer, stdout, cleanup } = setup;
  const root = new Box(renderer, { width: "100%", height: "100%" });
  const line = new Text(renderer, {
    content: "使用量 ▰▰▰▱ 50% → ┌─┐│",
    height: 1,
    flexShrink: 0,
  });
  root.add(line);
  renderer.root.add(root);
  renderer.start();
  renderer.renderFull();
  await new Promise((resolve) => setTimeout(resolve, 80));
  const out = stdout.getOutput();
  results.rawContainsCjk = out.includes("使用量");
  const plain = stripAnsiSequences(out);
  results.plain = plain;
  results.plainContainsCjk = plain.includes("使用量");
  results.plainContainsBars = plain.includes("▰▰▰▱");
  cleanup();
} catch (error) {
  results.error = String(error);
}
fs.writeFileSync(
  new URL("./gate-unicode.json", import.meta.url),
  JSON.stringify(results, null, 2),
);
