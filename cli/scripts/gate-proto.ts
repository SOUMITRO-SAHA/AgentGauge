// Introspect BetterTUI runtime prototypes: what setters/methods exist on
// Text/Select/TabSelect, and how frames advance after renderer.start().
import * as fs from "node:fs";
import { Box, Text, Select, createTestRendererSync } from "@bettertui/core";

const results: Record<string, unknown> = {};
try {
  const setup = createTestRendererSync({ width: 40, height: 12 });
  const { renderer, captureFrame, cleanup } = setup;

  const proto = (obj: object) => Object.getOwnPropertyNames(Object.getPrototypeOf(obj));
  const text = new Text(renderer, { content: "hello" });
  const select = new Select(renderer, {
    options: [{ name: "a", description: "d", value: 1 }],
  });
  results.textProto = proto(text);
  results.selectProto = proto(select);
  results.boxProto = proto(new Box(renderer, {}));
  results.textDescriptor = Object.getOwnPropertyDescriptor(text, "content")
    ? "own"
    : Object.getOwnPropertyDescriptor(Object.getPrototypeOf(text), "content")
      ? "prototype"
      : "none";

  const root = new Box(renderer, { flexDirection: "column", width: 40, height: 12 });
  // Deliberate: this is the reproduction for bettertui#23 — add() accepts
  // exactly one child, and the extra argument is dropped silently.
  root.add(text, select as unknown as number);
  renderer.root.add(root);
  select.focus();
  renderer.start();
  // Let the real frame loop tick several frames (default fps), then capture.
  await new Promise((resolve) => setTimeout(resolve, 250));
  const frame = captureFrame();
  results.frameAfterLoop = frame;
  results.selectVisible = frame.includes("a") && frame.includes("d");
  results.textVisible = frame.includes("hello");
  cleanup();
} catch (error) {
  results.error = String(error);
}
fs.writeFileSync(
  new URL("./gate-proto.json", import.meta.url),
  JSON.stringify(results, null, 2),
);
