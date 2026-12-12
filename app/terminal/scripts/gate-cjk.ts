// Codepoint-level probe: what does the engine actually emit for CJK?
import * as fs from "node:fs";
import { Box, Text, createTestRendererSync, stripAnsiSequences } from "@bettertui/core";

const results: Record<string, unknown> = {};
try {
  const setup = createTestRendererSync({ width: 44, height: 6 });
  const { renderer, stdout, cleanup } = setup;
  const root = new Box(renderer, { width: "100%", height: "100%" });
  const line = new Text(renderer, {
    content: "ABC 使用量 XYZ ▰▰▰▱ ┌─┐",
    height: 1,
    flexShrink: 0,
  });
  root.add(line);
  renderer.root.add(root);
  renderer.start();
  renderer.renderFull();
  await new Promise((resolve) => setTimeout(resolve, 80));
  const plain = stripAnsiSequences(stdout.getOutput());
  const asciiOnly = plain.replace(/[^\x20-\x7E]/g, "");
  results.asciiRun = asciiOnly.trim().slice(0, 60);
  results.hasABC = plain.includes("ABC");
  results.hasXYZ = plain.includes("XYZ");
  results.hasBoxDrawing = plain.includes("┌");
  results.cjkCodepoints = [...plain]
    .filter((ch) => ch.codePointAt(0)! > 0x2fff)
    .map((ch) => ch.codePointAt(0)!.toString(16));
  cleanup();
} catch (error) {
  results.error = String(error);
}
fs.writeFileSync(
  new URL("./gate-cjk.json", import.meta.url),
  JSON.stringify(results, null, 2),
);
