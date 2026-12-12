// Minimal Bun pipe-client probe: connect, send hello, print the reply.
// Bypasses the AgentGauge client entirely to isolate Bun's net behaviour.
import * as net from "node:net";

const endpoint = process.argv[2] ?? "\\\\.\\pipe\\agentgauge-raw-probe-test";
const started = Date.now();
const log = (message: string) =>
  console.error(`[${Date.now() - started}ms] ${message}`);

const socket = net.connect({ path: endpoint });
socket.on("connect", () => {
  log("connected");
  socket.write('{"op":"call","id":1,"request":{"type":"hello"}}\n');
  log("hello written");
});
socket.on("data", (chunk) => {
  log(`data: ${chunk.toString().trim().slice(0, 200)}`);
  socket.destroy();
  process.exit(0);
});
socket.on("error", (error) => {
  log(`error: ${String(error)}`);
  process.exit(1);
});
setTimeout(() => {
  log("TIMEOUT after 15s");
  process.exit(2);
}, 15_000);
