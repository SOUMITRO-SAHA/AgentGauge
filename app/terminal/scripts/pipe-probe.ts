// Probe: does Bun's node:net connect to a Windows named pipe server?
import * as net from "node:net";
import * as fs from "node:fs";

const results: Record<string, unknown> = {};
const pipeName = "\\\\.\\pipe\\agentgauge-pipe-probe";

try {
  const server = net.createServer((socket) => {
    socket.on("data", (data) => {
      socket.write(`echo:${data.toString().trim()}\n`);
    });
  });
  const listening = await new Promise((resolve) => {
    server.listen(pipeName, () => resolve(true));
    server.on("error", (error) => resolve(false));
  });
  results.serverListens = listening;

  if (listening) {
    const reply = await new Promise((resolve, reject) => {
      const client = net.connect({ path: pipeName });
      let buffered = "";
      client.on("data", (chunk) => {
        buffered += chunk.toString();
        if (buffered.includes("\n")) resolve(buffered.trim());
      });
      client.on("error", reject);
      client.write("ping\n");
      setTimeout(() => reject(new Error("timeout")), 3000);
    });
    results.roundTrip = reply;
    server.close();
  }
} catch (error) {
  results.error = String(error);
}
fs.writeFileSync(
  new URL("./pipe-probe.json", import.meta.url),
  JSON.stringify(results, null, 2),
);
