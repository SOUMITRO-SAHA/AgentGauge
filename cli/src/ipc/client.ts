/**
 * The terminal client's transport: NDJSON envelopes over the local endpoint.
 *
 * Every frame is one line of JSON: `{"op":"call","id":n,"request":{…}}` in,
 * `{"op":"call","id":n,"response":{…}}` out — the same `AppRequest`/
 * `AppResponse` the renderer sends through Tauri's `invoke`, decoded with the
 * same Effect Schema from `~/lib/ipc`. A transport-level fault (undecodable
 * reply, closed socket, timeout) raises `IpcError`; a protocol-level refusal
 * arrives as a `failure` response and raises `AppFailure`, exactly like the
 * desktop's `request()`.
 */

import * as net from "node:net";

import * as Schema from "effect/Schema";

import {
  AppFailure,
  AppRequest,
  AppResponse,
  IpcError,
  type AppError,
} from "~/lib/ipc";

import type { Endpoint } from "./endpoint";

/** Protocol version this client expects the host to answer `hello` with. */
const EXPECTED_PROTOCOL_VERSION = 1;

/** Longest inbound line, in bytes — mirrored from the host's framing guard. */
const MAX_LINE_BYTES = 1024 * 1024;

/** How long `connect` waits for the handshake before giving up. */
const HANDSHAKE_TIMEOUT_MS = 5_000;

/** How long a protocol call may run before the client gives up on it. */
const DEFAULT_CALL_TIMEOUT_MS = 60_000;

/**
 * Trace switch for support and the E2E suite: set
 * `AGENTGAUGE_CLI_TRACE=1` and every transport step lands on stderr with a
 * millisecond stamp. Off by default; stderr never carries it in normal runs.
 */
function trace(message: string): void {
  if (process.env.AGENTGAUGE_CLI_TRACE === "1") {
    process.stderr.write(`[ipc ${Date.now() % 100000}] ${message}\n`);
  }
}

const decodeResponse = Schema.decodeUnknownPromise(AppResponse);

/** The wire envelope sent to the host. */
interface OutboundFrame {
  op: "call";
  id: number;
  request: AppRequest;
}

/** The wire envelope received from the host. */
interface InboundFrame {
  op: string;
  id?: number;
  response?: AppResponse;
  error?: { kind: string; message: string };
}

/** Options for building a client. */
export interface IpcClientOptions {
  /** Per-call timeout in milliseconds. */
  callTimeoutMs?: number;
  /** Called when the underlying connection drops after being established. */
  onDisconnect?: (cause: string) => void;
}

/**
 * One client on one host connection. Calls are pipelined by id; the host
 * answers in order per connection, but the client does not rely on that —
 * replies are routed by id.
 */
export class IpcClient {
  private socket: net.Socket | null = null;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (response: AppResponse) => void;
      reject: (error: AppError) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly callTimeoutMs: number;
  private readonly onDisconnect?: (cause: string) => void;

  constructor(options: IpcClientOptions = {}) {
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.onDisconnect = options.onDisconnect;
  }

  /** Whether the underlying socket is connected. */
  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  /** How many calls are waiting for a reply. */
  get inFlight(): number {
    return this.pending.size;
  }

  /** Connects and performs the version handshake. */
  async connect(endpoint: Endpoint): Promise<void> {
    trace(`open ${endpoint.kind}`);
    const socket = await this.open(endpoint);
    trace("socket open, attaching handlers");
    socket.on("data", (chunk) => this.ingest(chunk.toString()));
    socket.on("error", (error) => this.failAll(String(error)));
    socket.on("close", () => {
      if (this.socket === socket) {
        this.socket = null;
        this.failAll("The connection to the AgentGauge service closed.");
        this.onDisconnect?.("connection closed");
      }
    });
    this.socket = socket;

    trace("sending hello");
    const handshake = await this.rawCall({ type: "hello" });
    trace(`handshake answered ${handshake.type}`);
    if (handshake.type !== "protocol") {
      throw new IpcError({
        message: `The handshake answered \`${handshake.type}\` instead of \`protocol\`.`,
        command: "hello",
      });
    }
    if (handshake.version !== EXPECTED_PROTOCOL_VERSION) {
      throw new IpcError({
        message: `The AgentGauge service speaks protocol ${handshake.version}, but this client expects ${EXPECTED_PROTOCOL_VERSION}. Update the AgentGauge app so both sides match.`,
        command: "hello",
      });
    }
  }

  /** Sends one protocol request and resolves with its typed response. */
  async call<T extends AppResponse>(request: AppRequest): Promise<T> {
    trace(`call ${request.type}`);
    const frame = await this.rawCall(request);
    trace(`call ${request.type} answered ${frame.type}`);
    if (frame.type === "failure") {
      const failure = frame as Extract<AppResponse, { type: "failure" }>;
      throw new AppFailure(failure.error);
    }
    return frame as T;
  }

  /** Closes the connection and rejects every in-flight call. */
  close(): void {
    const socket = this.socket;
    this.socket = null;
    this.failAll("The client closed the connection.");
    socket?.destroy();
  }

  private async open(endpoint: Endpoint): Promise<net.Socket> {
    const pathOrPipe = endpoint.kind === "pipe" ? endpoint.name : endpoint.path;
    return new Promise((resolve, reject) => {
      const socket = net.connect({ path: pathOrPipe });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(
          new IpcError({
            message: `Timed out connecting to ${pathOrPipe}.`,
            command: "connect",
          }),
        );
      }, HANDSHAKE_TIMEOUT_MS);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(
          new IpcError({
            message: `Could not reach the AgentGauge service at ${pathOrPipe}: ${String(error)}`,
            command: "connect",
          }),
        );
      });
    });
  }

  /** Sends a frame and resolves the matching inbound frame by id. */
  private rawCall(request: AppRequest): Promise<AppResponse> {
    const socket = this.socket;
    if (!socket) {
      return Promise.reject(
        new IpcError({
          message: "Not connected to the AgentGauge service.",
          command: request.type,
        }),
      );
    }
    const id = this.nextId++;
    const frame: OutboundFrame = { op: "call", id, request };
    return new Promise<AppResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new IpcError({
            message: `The ${request.type} call timed out.`,
            command: request.type,
          }),
        );
      }, this.callTimeoutMs);
      this.pending.set(id, {
        resolve: (response) => {
          resolve(response);
        },
        reject,
        timer,
      });
      trace(`write ${request.type} id=${id}`);
      socket.write(`${JSON.stringify(frame)}\n`);
    });
  }

  /** Splits the byte stream into lines and routes each to its caller. */
  private ingest(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) {
        if (this.buffer.length > MAX_LINE_BYTES) {
          this.failAll("The host sent an oversized frame.");
          this.close();
          return;
        }
        return;
      }
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length === 0) continue;
      trace(`line ${line.slice(0, 90)}`);
      let frame: InboundFrame;
      try {
        frame = JSON.parse(line) as InboundFrame;
      } catch {
        this.failAll("The host sent a frame that is not valid JSON.");
        this.close();
        return;
      }
      const waiting = frame.id !== undefined ? this.pending.get(frame.id) : undefined;
      if (!waiting || frame.id === undefined) continue;
      this.pending.delete(frame.id);
      clearTimeout(waiting.timer);
      if (frame.op === "error" && frame.error) {
        waiting.reject(new AppFailure(frame.error));
        continue;
      }
      if (frame.op !== "call" || frame.response === undefined) {
        waiting.reject(
          new IpcError({
            message: `The host replied with \`${frame.op}\` to a protocol call.`,
            command: "decode",
          }),
        );
        continue;
      }
      decodeResponse(frame.response)
        .then(waiting.resolve)
        .catch((cause: unknown) => {
          waiting.reject(
            new IpcError({
              message: `The host reply could not be decoded: ${String(cause)}`,
              command: "decode",
            }),
          );
        });
    }
  }

  private failAll(message: string): void {
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new IpcError({ message, command: "transport" }));
    }
    this.pending.clear();
  }
}
