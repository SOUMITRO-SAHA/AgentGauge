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
import { fileURLToPath } from "node:url";

import {
  DEFAULT_DESKTOP_ROOT,
  DEFAULT_E2E_BINARY,
  DesktopSession,
  clearSessionState,
  killProcessTree,
  loadSessionState,
  saveSessionState,
  type SessionState,
} from "../lib/desktop-session.js";

export type FlagValue = string | boolean | readonly string[];

export interface Args {
  readonly command: string;
  readonly positional: readonly string[];
  readonly flags: Readonly<Record<string, FlagValue>>;
}

const BOOLEAN_FLAGS = new Set(["json", "reuse", "quota-writes", "backend"]);
const MULTI_FLAGS = new Set(["env", "arg"]);

/** Parses CLI arguments without letting boolean flags swallow positionals. */
export function parseArgs(argv: readonly string[]): Args {
  const [command, ...rest] = argv;
  if (!command) throw usage();
  const positional: string[] = [];
  const flags: Record<string, FlagValue> = {};
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index] ?? "";
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const name = token.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    const next = rest[index + 1];
    if (next !== undefined && (MULTI_FLAGS.has(name) || !next.startsWith("--"))) {
      if (MULTI_FLAGS.has(name)) {
        const existing = Array.isArray(flags[name]) ? [...(flags[name] as string[])] : [];
        existing.push(next);
        flags[name] = existing;
      } else {
        flags[name] = next;
      }
      index += 1;
    } else {
      flags[name] = true;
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

async function liveSession(flags: Readonly<Record<string, FlagValue>>): Promise<DesktopSession> {
  const state = loadSessionState();
  if (!state) {
    throw new Error("no live session; run `agentgauge-desktop launch` first");
  }
  return DesktopSession.attach(state.port, {
    binaryPath: state.binaryPath,
    dataDir: state.dataDir,
    pid: state.pid,
    processLogPath: state.processLogPath,
    allowQuotaWrites: flags["quota-writes"] === true || state.allowQuotaWrites === true,
  });
}

function persistState(session: DesktopSession, port: number): SessionState {
  const state = { ...session.state(), port };
  saveSessionState(state);
  return state;
}

function stringList(value: FlagValue | undefined): readonly string[] {
  if (value === undefined || typeof value === "boolean") return [];
  if (Array.isArray(value)) return value.map(String);
  return [String(value)];
}

function singleString(value: FlagValue | undefined): string | undefined {
  if (typeof value === "string") return value;
  return undefined;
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
      const binaryFlag = singleString(args.flags.binary);
      const portFlag = singleString(args.flags.port);
      const dataDirFlag = singleString(args.flags["data-dir"]);
      const timeoutFlag = singleString(args.flags["start-timeout"]);
      const session = await DesktopSession.launch({
        binaryPath: binaryFlag ?? DEFAULT_E2E_BINARY,
        port: portFlag ? Number(portFlag) : undefined,
        dataDir: dataDirFlag,
        reuseDataDir: args.flags.reuse === true,
        env,
        args: stringList(args.flags.arg),
        allowQuotaWrites: args.flags["quota-writes"] === true,
        startTimeoutMs: timeoutFlag ? Number(timeoutFlag) : undefined,
      });
      const state = persistState(session, session.state().port);
      emit("launched", state);
      await session.detach();
      return 0;
    }
    case "attach": {
      const previous = loadSessionState();
      const portFlag = singleString(args.flags.port);
      const port = portFlag ? Number(portFlag) : (previous?.port ?? 4445);
      const session = await DesktopSession.attach(port, {
        binaryPath: singleString(args.flags.binary) ?? previous?.binaryPath,
        dataDir: previous?.dataDir,
        pid: previous?.pid,
        processLogPath: previous?.processLogPath,
        allowQuotaWrites: args.flags["quota-writes"] === true || previous?.allowQuotaWrites === true,
      });
      const state = persistState(session, port);
      emit("attached", state);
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
        pid: state.pid,
        processLogPath: state.processLogPath,
      }).catch(() => null);
      if (session) {
        await session.close();
      } else {
        await killProcessTree(state.pid);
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
        pid: previous.pid,
        processLogPath: previous.processLogPath,
      }).catch(() => null);
      if (session) {
        await session.close();
      } else {
        await killProcessTree(previous.pid);
      }
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const relaunched = await DesktopSession.launch({
        binaryPath: previous.binaryPath,
        port: previous.port,
        dataDir: previous.dataDir,
        reuseDataDir: true,
        allowQuotaWrites: previous.allowQuotaWrites === true,
      });
      const state = persistState(relaunched, relaunched.state().port);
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
      const text = singleString(args.flags.text);
      if (!selector || text === undefined) throw usage();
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
      const amountFlag = singleString(args.flags.amount);
      const amount = amountFlag ? Number(amountFlag) : 400;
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
      const timeoutFlag = singleString(args.flags.timeout);
      const timeout = timeoutFlag ? Number(timeoutFlag) : 30_000;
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
      const depthFlag = singleString(args.flags.depth);
      const depth = depthFlag ? Number(depthFlag) : 12;
      emit("tree", await session.tree(depth));
      await session.detach();
      return 0;
    }
    case "shot": {
      const session = await liveSession(args.flags);
      const outFlag = singleString(args.flags.out);
      const out = outFlag
        ? path.resolve(outFlag)
        : path.join(DEFAULT_DESKTOP_ROOT, `shot-${Date.now()}.png`);
      const elementFlag = singleString(args.flags.element);
      const saved = elementFlag
        ? await session.elementScreenshot(elementFlag, out)
        : await session.screenshot(out);
      emit("screenshot", { path: out, bytes: saved.length });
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
        const tailFlag = singleString(args.flags.tail);
        const tail = tailFlag ? Number(tailFlag) : 40;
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
      const raw = singleString(args.flags.request);
      if (!raw) throw usage();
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

function isMainModule(metaUrl: string): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  return path.resolve(fileURLToPath(metaUrl)) === path.resolve(invoked);
}

if (isMainModule(import.meta.url)) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("usage:")) {
        console.error(message);
        process.exit(2);
      } else {
        console.error(`error: ${message}`);
        process.exit(1);
      }
    });
}
