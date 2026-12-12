import * as net from "node:net";
import * as fs from "node:fs";
const results: Record<string, unknown> = {};
const pipeName = "\\\\.\\pipe\\agentgauge-pipe-probe2";
const run = async (label: string, listenArgs: unknown[]) => {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on("data", (d) => socket.write("echo:" + d.toString().trim() + "\n"));
    });
    const timer = setTimeout(() => resolve(label + ":timeout"), 2500);
    server.on("error", (e) => { clearTimeout(timer); resolve(label + ":error " + String(e)); });
    const [firstArg] = listenArgs as [Record<string, string> | string];
    const listenCallback = () => {
      const client = net.connect({ path: pipeName });
      client.on("data", (d) => { clearTimeout(timer); server.close(); resolve(label + ":ok " + d.toString().trim()); });
      client.on("error", (e) => { clearTimeout(timer); resolve(label + ":client-error " + String(e)); });
      client.write("ping\n");
    };
    if (typeof firstArg === "string") server.listen(firstArg, listenCallback);
    else server.listen(firstArg, listenCallback);
  });
};
results.objectForm = await run("objectForm", [{ path: pipeName }]);
results.stringForm = await run("stringForm", [pipeName]);
fs.writeFileSync(new URL("./pipe-probe2.json", import.meta.url), JSON.stringify(results, null, 2));
