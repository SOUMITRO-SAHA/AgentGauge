/**
 * The AgentGauge desktop-control CLI.
 *
 * Lets a coding agent launch, inspect, drive and observe the real app from
 * separate shell invocations: `launch` persists session coordinates under
 * `.temp/testing/desktop/session.json` and every later command re-attaches to
 * the running instance through its embedded WebDriver port.
 *
 * Every command prints human-readable lines and, with `--json`, one
 * structured JSON document on stdout. Exit codes: 0 success, 1 failure,
 * 2 usage error.
 *
 *   bun run desktop launch
 *   bun run desktop click testid:nav-stats
 *   bun run desktop tree --json
 *   bun run desktop shot --out .temp/testing/desktop/home.png
 *   bun run desktop dispatch --request '{"type":"hello"}' --json
 *   bun run desktop close
 */

import path from "node:path";

import {
  DEFAULT_E2E_BINARY,
  DesktopSession,
  loadSessionState,
  clearSessionState,
  saveSessionState,
  type SessionState,
} from "../lib/desktop-session.js";

interface Args {
  readonly command: string;
  readonly positional: readonly string[];
  readonly flags: Readonly<Record<string, string | boolean>>;
}

function parseArgs(argv: readonly string[]): Args {
  const [command, ...rest] = argv;
  if (!command) throw usage();
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index] ?? "";
    if (token.startsWith("--")) {
      const name = token.slice(2);
      const next = rest[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[name] = next;
        index += 1;
      } else {
        flags[name] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { command, positional, flags };
}

function usage(): Error {
  return new Error(
    [
      "usage: agentgauge-desktop <command> [options]",
      "",
      "lifecycle:",
      "  launch   [--binary <p>] [--port <n>] [--data-dir <d>] [--reuse]",
      "           [--env <K=V>]... [--arg <a>]... [--quota-writes]",
      "  attach   [--port <n>]",
      "  close | status | restart",
      "",
      "interaction:",
      "  click|dblclick|rightclick|focus|clear <selector>",
      "  type <selector> --text <t>     select <selector> <value>",
      "  keys <combo>                   scroll up|down [--amount <px>]",
      "  resize <width> <height>        wait <selector> [--timeout <ms>]",
      "",
      "observation:",
      "  query|queryAll|text <selector> tree [--depth <n>]",
      "  shot [--out <file>] [--element <selector>]",
      "  rect | title | logs [--backend] [--tail <n>]",
      "  dispatch --request <json>",
      "",
      "selectors: CSS, testid:<data-testid>, text:<substring>",
    ].join("\n"),
  );
}

async function liveSession(flags: Readonly<Record<string, string | boolean>>): Promise<DesktopSession> {
  const state = loadSessionState();
  if (!state) {
    throw new Error("no live session; run `agentgauge-desktop launch` first");
  }
  return DesktopSession.attach(state.port, {
    binaryPath: state.binaryPath,
    dataDir: state.dataDir,
    allowQuotaWrites: flags["quota-writes"] === true,
  });
}

async function persistState(session: DesktopSession, port: number): Promise<SessionState> {
  const state = session.state();
  saveSessionState({ ...state, port });
  return state;
}

function stringList(value: string | boolean | undefined): readonly string[] {
  if (value === undefined || value === true || value === false) return [];
  return [String(value)];
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const asJson = args.flags.json === true;
  const emit = (label: string, value: unknown) => {
    if (asJson) {
      console.log(JSON.stringify(value, null, 2));
    } else {
      console.log(`${label}: ${JSON.stringify(value)}`);
    }
  };

  switch (args.command) {
    case "launch": {
      const env: Record<string, string> = {};
      for (const pair of stringList(args.flags.env)) {
        const separator = pair.indexOf("=");
        if (separator <= 0) throw new Error(`--env expects K=V, got ${pair}`);
        env[pair.slice(0, separator)] = pair.slice(separator + 1);
      }
      const session = await DesktopSession.launch({
        binaryPath: args.flags.binary ? String(args.flags.binary) : DEFAULT_E2E_BINARY,
        port: args.flags.port ? Number(args.flags.port) : undefined,
        dataDir: args.flags["data-dir"] ? String(args.flags["data-dir"]) : undefined,
        reuseDataDir: args.flags.reuse === true,
        env,
        args: stringList(args.flags.arg),
        allowQuotaWrites: args.flags["quota-writes"] === true,
        startTimeoutMs: args.flags["start-timeout"]
          ? Number(args.flags["start-timeout"])
          : undefined,
      });
      const state = await persistState(session, session.state().port);
      emit("launched", state);
      await session.detach();
      return 0;
    }
    case "attach": {
      const port = args.flags.port ? Number(args.flags.port) : (loadSessionState()?.port ?? 4445);
      const session = await DesktopSession.attach(port, {
        binaryPath: args.flags.binary ? String(args.flags.binary) : undefined,
      });
      emit("attached", session.state());
      await session.detach();
      return 0;
    }
    case "close": {
      const state = loadSessionState();
      if (!state) {
        console.log("no live session");
        return 0;
      }
      const session = await DesktopSession.attach(state.port, {
        binaryPath: state.binaryPath,
        dataDir: state.dataDir,
      }).catch(() => null);
      await session?.close();
      if (state.pid && process.platform === "win32") {
        const { spawn } = await import("node:child_process");
        spawn("taskkill", ["/PID", String(state.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
      }
      clearSessionState();
      console.log(`closed session (pid ${state.pid ?? "unknown"})`);
      return 0;
    }
    case "status": {
      const state = loadSessionState();
      if (!state) {
        console.log("no live session");
        return 0;
      }
      const alive = await fetch(`http://127.0.0.1:${state.port}/status`, {
        signal: AbortSignal.timeout(2_000),
      })
        .then((response) => response.ok)
        .catch(() => false);
      emit("status", { ...state, driverReady: alive });
      return alive ? 0 : 1;
    }
    case "restart": {
      const previous = loadSessionState();
      if (!previous) throw new Error("no live session to restart");
      const session = await DesktopSession.attach(previous.port, {
        binaryPath: previous.binaryPath,
        dataDir: previous.dataDir,
      }).catch(() => null);
      await session?.close();
      if (previous.pid && process.platform === "win32") {
        const { spawn } = await import("node:child_process");
        spawn("taskkill", ["/PID", String(previous.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const relaunched = await DesktopSession.launch({
        binaryPath: previous.binaryPath,
        port: previous.port,
        dataDir: previous.dataDir,
        reuseDataDir: true,
      });
      const state = await persistState(relaunched, relaunched.state().port);
      emit("restarted", state);
      await relaunched.detach();
      return 0;
    }
    case "click":
    case "dblclick":
    case "rightclick":
    case "focus":
    case "clear": {
      const session = await liveSession(args.flags);
      const selector = args.positional[0];
      if (!selector) throw usage();
      if (args.command === "click") await session.click(selector);
      if (args.command === "dblclick") await session.doubleClick(selector);
      if (args.command === "rightclick") await session.rightClick(selector);
      if (args.command === "focus") await session.focus(selector);
      if (args.command === "clear") await session.clearText(selector);
      console.log(`${args.command} ${selector} ok`);
      await session.detach();
      return 0;
    }
    case "type": {
      const session = await liveSession(args.flags);
      const selector = args.positional[0];
      const text = String(args.flags.text ?? "");
      if (!selector || args.flags.text === undefined) throw usage();
      await session.setValue(selector, text);
      console.log(`type ${selector} ok`);
      await session.detach();
      return 0;
    }
    case "select": {
      const session = await liveSession(args.flags);
      const [selector, value] = args.positional;
      if (!selector || !value) throw usage();
      await session.selectOption(selector, value);
      console.log(`select ${selector} = ${value} ok`);
      await session.detach();
      return 0;
    }
    case "keys": {
      const session = await liveSession(args.flags);
      const combo = args.positional[0];
      if (!combo) throw usage();
      await session.press(combo);
      console.log(`keys ${combo} ok`);
      await session.detach();
      return 0;
    }
    case "scroll": {
      const session = await liveSession(args.flags);
      const direction = args.positional[0] === "up" ? "up" : "down";
      const amount = args.flags.amount ? Number(args.flags.amount) : 400;
      await session.scroll(direction, amount);
      console.log(`scrolled ${direction} ${amount}px`);
      await session.detach();
      return 0;
    }
    case "resize": {
      const session = await liveSession(args.flags);
      const [width, height] = args.positional.map(Number);
      if (!width || !height) throw usage();
      await session.setWindowSize(width, height);
      emit("resized", { width, height, rect: await session.windowRect() });
      await session.detach();
      return 0;
    }
    case "wait": {
      const session = await liveSession(args.flags);
      const selector = args.positional[0];
      if (!selector) throw usage();
      const timeout = args.flags.timeout ? Number(args.flags.timeout) : 30_000;
      await session.waitFor(selector, timeout);
      console.log(`${selector} is displayed`);
      await session.detach();
      return 0;
    }
    case "query":
    case "queryAll":
    case "text": {
      const session = await liveSession(args.flags);
      const selector = args.positional[0];
      if (!selector) throw usage();
      if (args.command === "query") emit(selector, await session.query(selector));
      if (args.command === "queryAll") emit(selector, await session.queryAll(selector));
      if (args.command === "text") emit(selector, await session.text(selector));
      await session.detach();
      return 0;
    }
    case "tree": {
      const session = await liveSession(args.flags);
      const depth = args.flags.depth ? Number(args.flags.depth) : 12;
      emit("tree", await session.tree(depth));
      await session.detach();
      return 0;
    }
    case "shot": {
      const session = await liveSession(args.flags);
      const out = path.resolve(
        args.flags.out
          ? String(args.flags.out)
          : path.join(".temp", "testing", "desktop", `shot-${Date.now()}.png`),
      );
      const saved = args.flags.element
        ? await session.elementScreenshot(String(args.flags.element), out)
        : await session.screenshot(out);
      emit("screenshot", { path: path.resolve(out), bytes: saved.length });
      await session.detach();
      return 0;
    }
    case "rect": {
      const session = await liveSession(args.flags);
      emit("rect", await session.windowRect());
      await session.detach();
      return 0;
    }
    case "title": {
      const session = await liveSession(args.flags);
      emit("title", await session.title());
      await session.detach();
      return 0;
    }
    case "logs": {
      const session = await liveSession(args.flags);
      if (args.flags.backend) {
        const logs = session.backendLogs();
        if (asJson) {
          console.log(JSON.stringify(logs, null, 2));
        } else {
          for (const [file, content] of Object.entries(logs)) {
            console.log(`--- ${file} ---`);
            console.log(content.slice(-4_000));
          }
        }
      } else {
        const tail = args.flags.tail ? Number(args.flags.tail) : 40;
        const lines = session.logTail(tail);
        if (asJson) {
          console.log(JSON.stringify(session.fullLogs().slice(-tail), null, 2));
        } else {
          for (const line of lines) console.log(line);
        }
      }
      await session.detach();
      return 0;
    }
    case "dispatch": {
      const session = await liveSession(args.flags);
      const raw = args.flags.request;
      if (!raw || typeof raw !== "string") throw usage();
      const request = JSON.parse(raw) as Record<string, unknown>;
      const response = await session.dispatch(request);
      emit("response", response);
      await session.detach();
      return 0;
    }
    default:
      throw usage();
  }
}

try {
  const code = await main();
  process.exit(code);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("usage:")) {
    console.error(message);
    process.exit(2);
  } else {
    console.error(`error: ${message}`);
    process.exit(1);
  }
}
