// BetterTUI compatibility gate probe: introspect the real exports of the
// published @bettertui/core package at runtime.
import * as core from "@bettertui/core";

const names = Object.keys(core).sort();
console.log("EXPORT COUNT:", names.length);
console.log(names.join("\n"));
console.log("VERSION:", typeof core.getVersion === "function" ? core.getVersion() : "n/a");
