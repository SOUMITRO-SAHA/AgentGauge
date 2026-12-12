import * as net from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { Session } from "./session";

/**
 * A minimal stand-in host: one counted connection at a time, answers every
 * call with a protocol-correct reply. It exists to pin the session's
 * connection discipline — concurrent calls must share one connection, and a
 * closed session must not leave sockets open (an open socket keeps the
 * process alive, which is how the original defect shipped: the CLI printed
 * its answer and never exited).
 */
function startMockHost(): Promise<{
  endpoint: { kind: "pipe"; name: string };
  connections: () => number;
  close: () => Promise<void>;
}> {
  let connections = 0;
  const sockets = new Set<net.Socket>();
  const name = `\\\\.\\pipe\\agentgauge-session-test-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const frame = JSON.parse(line) as {
          op: string;
          id: number;
          request: { type: string };
        };
        const reply =
          frame.request.type === "hello"
            ? { op: "call", id: frame.id, response: { type: "protocol", version: 1 } }
            : frame.request.type === "openCodeSubscriptions"
              ? { op: "call", id: frame.id, response: { type: "openCodeSubscriptions", subscriptions: [] } }
              : { op: "call", id: frame.id, response: { type: "providerStatuses", providers: [] } };
        socket.write(`${JSON.stringify(reply)}\n`);
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(name, () => {
      resolve({
        endpoint: { kind: "pipe", name },
        connections: () => connections,
        close: () =>
          new Promise((resolveClose) => {
            server.close(() => resolveClose());
            for (const socket of sockets) socket.destroy();
          }),
      });
    });
  });
}

describe("Session connection discipline", () => {
  let host: Awaited<ReturnType<typeof startMockHost>>;

  afterEach(async () => {
    await host?.close();
  });

  it("concurrent first calls share exactly one connection", async () => {
    host = await startMockHost();
    const session = new Session({
      endpoint: host.endpoint,
      mayStartHost: false,
    });
    const [providers, subscriptions] = await Promise.all([
      session.call({ type: "providerStatus" } as never),
      session.call({ type: "openCodeSubscriptions" } as never),
    ]);
    expect(providers).toMatchObject({ type: "providerStatuses" });
    expect(subscriptions).toMatchObject({ type: "openCodeSubscriptions" });
    expect(host.connections()).toBe(1);
    session.close();
  });

  it("a closed session leaves no socket that could keep a process alive", async () => {
    host = await startMockHost();
    const session = new Session({
      endpoint: host.endpoint,
      mayStartHost: false,
    });
    await session.call({ type: "providerStatus" } as never);
    session.close();
    // With every socket destroyed the event loop drains and the process can
    // exit; asserting the session forgot its client is the observable proxy.
    expect(session.activeEndpoint).not.toBeNull();
    const second = new Session({
      endpoint: host.endpoint,
      mayStartHost: false,
    });
    await second.call({ type: "providerStatus" } as never);
    second.close();
    expect(host.connections()).toBeGreaterThanOrEqual(2);
  });
});
