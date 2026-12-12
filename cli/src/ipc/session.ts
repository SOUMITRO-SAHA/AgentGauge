/**
 * One terminal session against the shared backend.
 *
 * The connection sequence is the product requirement, in order: try the
 * candidate endpoints first (a host the desktop app or another client
 * started is already there); if none answers and starting a host is
 * permitted, discover the backend binary, spawn `agentgauge serve`, and wait
 * for its endpoint; otherwise explain what is missing. A mid-session drop is
 * transparently reconnected once before being reported, so a host restart is
 * recoverable instead of fatal.
 */

import { IpcClient } from "./client";
import {
  discoverBackend,
  spawnServeHost,
  waitForEndpoint,
  BackendUnavailable,
} from "./backend";
import { endpointCandidates, type Endpoint } from "./endpoint";

/** Environment knobs a caller can pin for tests. */
export interface SessionOptions {
  env?: NodeJS.ProcessEnv;
  callTimeoutMs?: number;
  /** When false, a missing host is an error instead of something to start. */
  mayStartHost?: boolean;
  /** Overrides endpoint discovery wholesale (tests). */
  endpoint?: Endpoint;
}

/** How a session is currently connected. */
export type SessionStatus =
  | { readonly state: "connected"; readonly endpoint: Endpoint; readonly spawnedHost: boolean }
  | { readonly state: "unavailable"; readonly reason: string };

/** A connected session with one client per concern or one shared client. */
export class Session {
  private client: IpcClient | null = null;
  private endpoint: Endpoint | null = null;
  /** Every client this session ever opened, so close() closes them all. */
  private readonly clients = new Set<IpcClient>();
  /** Serialises connection attempts: concurrent first calls share one. */
  private connecting: Promise<IpcClient> | null = null;
  private readonly options: SessionOptions;

  constructor(options: SessionOptions = {}) {
    this.options = options;
  }

  /** The protocol call, typed at the call site by the caller. */
  async call<T extends import("~/lib/ipc").AppResponse>(
    request: import("~/lib/ipc").AppRequest,
  ): Promise<T> {
    const client = await this.ensureConnected();
    try {
      return await client.call<T>(request);
    } catch (error) {
      // One transparent reconnect: a host that stopped between two calls is
      // restarted (or re-found) rather than reported, because the mandate is
      // automatic recovery from recoverable failures. A second failure is
      // the real answer.
      await this.ensureConnected({ forceReconnect: true });
      const retryClient = this.client;
      if (!retryClient) throw error;
      return await retryClient.call<T>(request);
    }
  }

  /** Closes the connection (never the host — see the module doc). */
  close(): void {
    this.closed = true;
    for (const client of this.clients) {
      client.close();
    }
    this.clients.clear();
    this.client = null;
  }

  /** Whether close() has run; further connection attempts refuse. */
  private closed = false;

  /** The endpoint this session ended up on, once connected. */
  get activeEndpoint(): Endpoint | null {
    return this.endpoint;
  }

  /**
   * One connection per session, however many calls race at once.
   *
   * The single-flight matters twice over: concurrent first calls would
   * otherwise open two connections (two handshakes, and duplicate provider
   * reads the host would have to coalesce), and the untracked extra socket
   * would keep this process alive after its work was done — a CLI that
   * printed its answer but never exited.
   */
  private ensureConnected(
    { forceReconnect }: { forceReconnect?: boolean } = {},
  ): Promise<IpcClient> {
    if (this.closed) {
      return Promise.reject(new Error("The session is closed."));
    }
    if (this.client?.connected && !forceReconnect) {
      return Promise.resolve(this.client);
    }
    if (this.connecting && !forceReconnect) {
      return this.connecting;
    }
    this.connecting = this.connect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async connect(): Promise<IpcClient> {
    const env = this.options.env ?? process.env;
    const candidates = this.options.endpoint
      ? [this.options.endpoint]
      : endpointCandidates(env);

    // 1. An already-running host.
    for (const candidate of candidates) {
      const client = this.track(
        new IpcClient({ callTimeoutMs: this.options.callTimeoutMs }),
      );
      try {
        await client.connect(candidate);
        this.client = client;
        this.endpoint = candidate;
        return client;
      } catch {
        client.close();
        this.clients.delete(client);
      }
    }

    // 2. Start one, when permitted.
    if (this.options.mayStartHost !== false) {
      const backend = discoverBackend(env);
      const target = candidates[0];
      if (!target) {
        throw new BackendUnavailable("No IPC endpoint could be resolved.");
      }
      spawnServeHost(backend, env);
      await waitForEndpoint(target, async (candidate) => {
        const client = this.track(
          new IpcClient({ callTimeoutMs: this.options.callTimeoutMs }),
        );
        try {
          await client.connect(candidate);
          this.client = client;
          this.endpoint = candidate;
          return true;
        } catch {
          client.close();
          this.clients.delete(client);
          return false;
        }
      });
      if (this.client) {
        return this.client;
      }
    }

    throw new BackendUnavailable(
      "No AgentGauge service is running, and none could be started. Launch the AgentGauge app once, or run `agentgauge serve` in the background.",
    );
  }

  private track(client: IpcClient): IpcClient {
    this.clients.add(client);
    return client;
  }
}
