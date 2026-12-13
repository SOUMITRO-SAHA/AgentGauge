/**
 * Programmatic desktop control for AgentGauge.
 *
 * This is the interface future coding agents use to build, launch, inspect,
 * drive and observe the real application without writing a wdio spec. It
 * spawns the compiled binary with its embedded WebDriver server enabled,
 * attaches a standalone WebDriverIO session to it, and exposes lifecycle,
 * discovery, interaction and observation capabilities over structured
 * values.
 *
 * The same class also drives release binaries: those have no embedded
 * WebDriver, so `attach` is unavailable there and observation falls back to
 * process facts, native UI Automation and file reads (see
 * `windows-native.ts`). Prefer debug binaries for interactive work.
 *
 * Quota safety: `dispatch` refuses requests that could consume provider
 * quota or arm background automation unless the session was constructed with
 * `allowQuotaWrites`. A fresh sandbox data directory is the default, so a
 * session never reads or writes the user's real profile.
 */

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { remote, type Browser } from "webdriverio";

const execFileAsync = promisify(execFile);
const appDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.dirname(appDir);

export const DEFAULT_E2E_BINARY = path.join(
  appDir,
  "src-tauri",
  "target",
  "debug",
  process.platform === "win32" ? "agentgauge.exe" : "agentgauge",
);

export const DEFAULT_DESKTOP_ROOT = path.join(repoRoot, ".temp", "testing", "desktop");

const EMBEDDED_PORT = 4445;
const START_TIMEOUT_MS = 90_000;
const READY_TIMEOUT_MS = 45_000;
const LOG_BUFFER_LINES = 2_000;

/**
 * Requests that could spend provider quota or change account-level
 * automation state. `dispatch` refuses them unless quota writes are
 * explicitly allowed for the session.
 */
const QUOTA_GUARDED_TYPES = new Set([
  "sendPing",
  "setKickoffEnabled",
  "setKickoffModel",
  "setKickoffEffort",
]);

/** Whether a `dispatch` request type can spend provider quota or arm automation. */
export function isQuotaGuardedRequest(type: string): boolean {
  return QUOTA_GUARDED_TYPES.has(type);
}

export interface DesktopLaunchOptions {
  /** Compiled binary to run. Defaults to the e2e debug binary. */
  readonly binaryPath?: string;
  /**
   * Sandbox data directory handed to the app via `AGENTGAUGE_DATA_DIR`.
   * Defaults to a fresh timestamped directory; `reuseDataDir` keeps the
   * previous session's directory instead (for restart-persistence specs).
   */
  readonly dataDir?: string;
  readonly reuseDataDir?: boolean;
  /** Embedded WebDriver port. Defaults to 4445 or `$TAURI_WEBDRIVER_PORT`. */
  readonly port?: number;
  /** Extra environment for the app process (`AGENTGAUGE_CODEX_PATH`, …). */
  readonly env?: Readonly<Record<string, string>>;
  /** Arguments passed to the binary. */
  readonly args?: readonly string[];
  /** Allow quota-guarded dispatch requests. Off by default. */
  readonly allowQuotaWrites?: boolean;
  readonly startTimeoutMs?: number;
}

export interface ElementInfo {
  readonly found: boolean;
  readonly tag: string | null;
  readonly testId: string | null;
  readonly role: string | null;
  readonly text: string | null;
  readonly displayed: boolean;
  readonly enabled: boolean;
  readonly rect: { x: number; y: number; width: number; height: number } | null;
  readonly attributes: Record<string, string>;
}

export interface TreeNode {
  readonly tag: string;
  readonly testId: string | null;
  readonly role: string | null;
  readonly name: string | null;
  readonly text: string | null;
  readonly displayed: boolean;
  readonly children: readonly TreeNode[];
}

export interface AppLog {
  readonly stream: "stdout" | "stderr" | "combined";
  readonly line: string;
}

export interface SessionState {
  readonly pid: number | null;
  readonly binaryPath: string;
  readonly port: number;
  readonly dataDir: string;
  readonly startedAt: string;
  readonly attached: boolean;
  readonly allowQuotaWrites?: boolean;
  readonly processLogPath?: string;
}

function xpathLiteral(value: string): string {
  if (!value.includes('"')) return `"${value}"`;
  if (!value.includes("'")) return `'${value}'`;
  const parts = value.split('"').map((part) => `"${part}"`);
  return `concat(${parts.join(', \'"\', ')})`;
}

/** Resolves `testid:x` and `text:x` shorthand onto concrete CSS or XPath selectors. */
export function resolveSelector(selector: string): string {
  if (selector.startsWith("testid:")) {
    return `[data-testid="${selector.slice("testid:".length)}"]`;
  }
  if (selector.startsWith("text:")) {
    const literal = xpathLiteral(selector.slice("text:".length));
    return `//*[@data-testid and contains(., ${literal})]`;
  }
  return selector;
}

/** Whether a resolved selector uses XPath syntax rather than CSS. */
export function isXPathSelector(selector: string): boolean {
  const trimmed = selector.trim();
  return (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("(")
  );
}

/**
 * Splits key-chord syntax like `"Control+1"` into WebDriverIO's chord array.
 * Single keys (e.g. `"Escape"`, `"+"`) pass through untouched.
 */
export function formatShortcutKeys(shortcut: string): string | string[] {
  if (shortcut.length > 1 && shortcut.includes("+")) {
    const parts = shortcut.split("+").filter((part) => part.length > 0);
    if (parts.length > 1) return parts;
  }
  return shortcut;
}

/** Terminates a process (and its descendants on Windows) across platforms. */
export async function killProcessTree(pid: number | null | undefined): Promise<void> {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      timeout: 15_000,
    }).catch(() => undefined);
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      return;
    }
  }
}

type RemoteOptions = Parameters<typeof remote>[0];

function wryCapabilities(binaryPath: string): RemoteOptions["capabilities"] {
  return {
    browserName: "wry",
    "tauri:options": { application: binaryPath },
  } as unknown as RemoteOptions["capabilities"];
}

async function portIsResponding(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function driverStatusReady(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/status`, {
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { value?: { ready?: boolean } };
    return body?.value?.ready === true;
  } catch {
    return false;
  }
}

function readProcessLogTail(logPath: string | undefined, maxLines = LOG_BUFFER_LINES): AppLog[] {
  if (!logPath || !fs.existsSync(logPath)) return [];
  try {
    const lines = fs
      .readFileSync(logPath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
    return lines.slice(-maxLines).map((line) => ({ stream: "combined", line }));
  } catch {
    return [];
  }
}

export class DesktopSession {
  private constructor(
    private readonly browser: Browser,
    private child: ReturnType<typeof spawn> | null,
    private readonly options: Required<
      Pick<DesktopLaunchOptions, "binaryPath" | "port" | "allowQuotaWrites">
    > & {
      dataDir: string;
      readonly processLogPath: string;
      readonly extraEnv: Readonly<Record<string, string>>;
      readonly args: readonly string[];
      readonly pid: number | null;
    },
    private readonly attached: boolean = false,
  ) {}

  /** Spawns the app and attaches to its embedded WebDriver server. */
  static async launch(options: DesktopLaunchOptions = {}): Promise<DesktopSession> {
    const binaryPath = path.resolve(options.binaryPath ?? DEFAULT_E2E_BINARY);
    if (!fs.existsSync(binaryPath)) {
      throw new Error(
        `the binary does not exist: ${binaryPath}. Build it first (bun run e2e:build).`,
      );
    }
    const port = options.port ?? Number(process.env.TAURI_WEBDRIVER_PORT ?? EMBEDDED_PORT);
    if (await portIsResponding(port)) {
      throw new Error(
        `port ${port} is already in use; pass a different port or close the other session`,
      );
    }

    const previousDataDir = options.reuseDataDir ? loadSessionState()?.dataDir : undefined;
    const dataDir =
      options.dataDir ??
      (previousDataDir && fs.existsSync(previousDataDir)
        ? previousDataDir
        : path.join(DEFAULT_DESKTOP_ROOT, `run-${Date.now()}`));
    fs.mkdirSync(dataDir, { recursive: true });
    const processLogPath = path.join(dataDir, "process.log");
    const logFd = fs.openSync(processLogPath, "a");

    const extraEnv = {
      ...(options.env ?? {}),
      AGENTGAUGE_DATA_DIR: dataDir,
    };
    const args = options.args ?? [];
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(binaryPath, args, {
        env: {
          ...process.env,
          ...extraEnv,
          TAURI_WEBDRIVER_PORT: String(port),
          WDIO_EMBEDDED_SERVER: "true",
        },
        // Redirecting to a file descriptor survives CLI detachment so attached
        // invocations can still read process logs and Unix children never hit EPIPE.
        stdio: ["ignore", logFd, logFd],
        detached: true,
        windowsHide: true,
      });
      child.unref();
    } finally {
      fs.closeSync(logFd);
    }

    const startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
    const deadline = Date.now() + startTimeoutMs;
    let spawnFailure: Error | null = null;
    child.once("exit", (code) => {
      const tail = readProcessLogTail(processLogPath, 5)
        .map((entry) => entry.line)
        .join(" | ");
      spawnFailure = new Error(
        `the app exited before its WebDriver server became ready (code ${code}); log tail: ${tail}`,
      );
    });

    try {
      while (Date.now() < deadline) {
        if (spawnFailure) throw spawnFailure;
        if (await driverStatusReady(port)) break;
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      if (!(await driverStatusReady(port))) {
        throw new Error(
          `the embedded WebDriver server never became ready on port ${port} within ${startTimeoutMs}ms`,
        );
      }
      if (process.platform === "win32") {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }

      const browser = await remote({
        hostname: "127.0.0.1",
        port,
        capabilities: wryCapabilities(binaryPath),
        connectionRetryTimeout: 30_000,
        connectionRetryCount: 5,
      });

      const session = new DesktopSession(
        browser,
        child,
        {
          binaryPath,
          port,
          dataDir,
          processLogPath,
          allowQuotaWrites: options.allowQuotaWrites === true,
          extraEnv,
          args,
          pid: child.pid ?? null,
        },
      );
      await session.waitReady();
      return session;
    } catch (error) {
      await killProcessTree(child.pid);
      throw error;
    }
  }

  /** Attaches to an already-running embedded server on a port. */
  static async attach(
    port: number,
    options: {
      binaryPath?: string;
      dataDir?: string;
      allowQuotaWrites?: boolean;
      pid?: number | null;
      processLogPath?: string;
    } = {},
  ): Promise<DesktopSession> {
    if (!(await driverStatusReady(port))) {
      throw new Error(`no ready embedded WebDriver server on port ${port}`);
    }
    const dataDir = options.dataDir ?? DEFAULT_DESKTOP_ROOT;
    const processLogPath = options.processLogPath ?? path.join(dataDir, "process.log");
    const browser = await remote({
      hostname: "127.0.0.1",
      port,
      capabilities: wryCapabilities(options.binaryPath ?? "unknown"),
      connectionRetryTimeout: 30_000,
      connectionRetryCount: 5,
    });
    const session = new DesktopSession(
      browser,
      null,
      {
        binaryPath: options.binaryPath ?? "attached",
        port,
        dataDir,
        processLogPath,
        allowQuotaWrites: options.allowQuotaWrites === true,
        extraEnv: {},
        args: [],
        pid: options.pid ?? null,
      },
      true,
    );
    await session.waitReady();
    return session;
  }

  /** Waits until the app renders its shell or onboarding surface. */
  async waitReady(timeoutMs = READY_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.surfaceVisible()) return;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error(
      `the app did not render app-shell or onboarding within ${timeoutMs}ms. Log tail: ${this
        .logTail(8)
        .join(" | ")}`,
    );
  }

  private async surfaceVisible(): Promise<boolean> {
    return this.browser.execute(
      () =>
        ["app-shell", "onboarding"].some((testId) => {
          const element = document.querySelector(`[data-testid="${testId}"]`);
          if (!element) return false;
          const style = getComputedStyle(element);
          return style.display !== "none" && style.visibility !== "hidden";
        }),
    );
  }

  state(): SessionState {
    return {
      pid: this.child?.pid ?? this.options.pid,
      binaryPath: this.options.binaryPath,
      port: this.options.port,
      dataDir: this.options.dataDir,
      startedAt: new Date().toISOString(),
      attached: this.attached,
      allowQuotaWrites: this.options.allowQuotaWrites,
      processLogPath: this.options.processLogPath,
    };
  }

  /**
   * Ends this CLI invocation's WebDriver session without touching the app.
   *
   * The embedded server keeps running inside the app process, so later
   * invocations can re-attach through `attach`. This is what lets the CLI
   * spread launch, interaction and observation across separate calls.
   */
  async detach(): Promise<void> {
    try {
      await this.browser.deleteSession();
    } catch {
      return;
    }
  }

  /** Detaches and terminates the app process tree. */
  async close(): Promise<void> {
    await this.detach();
    const targetPid =
      this.child && this.child.exitCode === null ? this.child.pid : this.options.pid;
    await killProcessTree(targetPid);
  }

  logTail(lines = 40): readonly string[] {
    return readProcessLogTail(this.options.processLogPath, lines).map(
      (entry) => `${entry.stream}: ${entry.line}`,
    );
  }

  fullLogs(): readonly AppLog[] {
    return readProcessLogTail(this.options.processLogPath, LOG_BUFFER_LINES);
  }

  /** Reads the app's own rotated log files from the sandbox data dir. */
  backendLogs(): Record<string, string> {
    const logDir = path.join(this.options.dataDir, "logs");
    if (!fs.existsSync(logDir)) return {};
    const out: Record<string, string> = {};
    for (const file of fs.readdirSync(logDir)) {
      const full = path.join(logDir, file);
      if (fs.statSync(full).isFile()) {
        out[file] = fs.readFileSync(full, "utf8");
      }
    }
    return out;
  }

  async screenshot(filePath?: string): Promise<Buffer> {
    const target =
      filePath ?? path.join(DEFAULT_DESKTOP_ROOT, `screenshot-${Date.now()}.png`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const saved = await this.browser.saveScreenshot(target);
    return saved;
  }

  async elementScreenshot(selector: string, filePath?: string): Promise<Buffer> {
    const element = await this.waitFor(selector);
    const target =
      filePath ?? path.join(DEFAULT_DESKTOP_ROOT, `element-${Date.now()}.png`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    return element.saveScreenshot(target);
  }

  async windowRect(): Promise<{ x: number; y: number; width: number; height: number }> {
    return this.browser.getWindowRect();
  }

  async title(): Promise<string> {
    return this.browser.getTitle();
  }

  /**
   * Calls the app's single `dispatch` IPC command through the page.
   *
   * Quota-guarded request types are refused before they reach Rust unless
   * this session explicitly allows quota writes. This is the boundary that
   * keeps an agent-driven session from spending the user's subscription.
   */
  async dispatch(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const type = String(request.type ?? "");
    if (isQuotaGuardedRequest(type) && !this.options.allowQuotaWrites) {
      throw new Error(
        `dispatch("${type}") can consume provider quota or arm background automation; refused. Re-launch the session with allowQuotaWrites to permit it deliberately.`,
      );
    }
    return this.browser.execute(async (payload) => {
      const core = (
        window as unknown as {
          __TAURI__?: { core?: { invoke?: (c: string, a?: unknown) => Promise<unknown> } };
        }
      ).__TAURI__?.core;
      if (!core?.invoke) throw new Error("window.__TAURI__.core.invoke is unavailable");
      return (await core.invoke("dispatch", { request: payload })) as Record<
        string,
        unknown
      >;
    }, request);
  }

  async query(selector: string): Promise<ElementInfo> {
    const resolved = resolveSelector(selector);
    const useXPath = isXPathSelector(resolved);
    return this.browser.execute(
      (sel, xpath) => {
        const element = xpath
          ? (document.evaluate(
              sel,
              document,
              null,
              XPathResult.FIRST_ORDERED_NODE_TYPE,
              null,
            ).singleNodeValue as Element | null)
          : document.querySelector(sel);
        if (!element) {
          return {
            found: false,
            tag: null,
            testId: null,
            role: null,
            text: null,
            displayed: false,
            enabled: false,
            rect: null,
            attributes: {},
          };
        }
        const html = element as HTMLElement;
        const style = getComputedStyle(html);
        const rect = html.getBoundingClientRect();
        const attributes: Record<string, string> = {};
        for (const attribute of Array.from(html.attributes)) {
          attributes[attribute.name] = attribute.value;
        }
        return {
          found: true,
          tag: html.tagName.toLowerCase(),
          testId: html.getAttribute("data-testid"),
          role: html.getAttribute("role") ?? html.getAttribute("aria-role"),
          text: (html.textContent ?? "").trim().slice(0, 400),
          displayed:
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            rect.width > 0 &&
            rect.height > 0,
          enabled: !html.hasAttribute("disabled") && style.pointerEvents !== "none",
          rect: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          attributes,
        };
      },
      resolved,
      useXPath,
    );
  }

  async queryAll(
    selector: string,
    limit = 100,
  ): Promise<readonly ElementInfo[]> {
    const resolved = resolveSelector(selector);
    const useXPath = isXPathSelector(resolved);
    return this.browser.execute(
      (sel, xpath, max) => {
        const elements: Element[] = [];
        if (xpath) {
          const snapshot = document.evaluate(
            sel,
            document,
            null,
            XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
            null,
          );
          const count = Math.min(snapshot.snapshotLength, max);
          for (let index = 0; index < count; index += 1) {
            const node = snapshot.snapshotItem(index);
            if (node instanceof Element) elements.push(node);
          }
        } else {
          elements.push(...Array.from(document.querySelectorAll(sel)).slice(0, max));
        }
        return elements.map((element) => {
          const html = element as HTMLElement;
          const style = getComputedStyle(html);
          const rect = html.getBoundingClientRect();
          const attributes: Record<string, string> = {};
          for (const attribute of Array.from(html.attributes)) {
            attributes[attribute.name] = attribute.value;
          }
          return {
            found: true,
            tag: html.tagName.toLowerCase(),
            testId: html.getAttribute("data-testid"),
            role: html.getAttribute("role") ?? html.getAttribute("aria-role"),
            text: (html.textContent ?? "").trim().slice(0, 400),
            displayed:
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              rect.width > 0 &&
              rect.height > 0,
            enabled: !html.hasAttribute("disabled") && style.pointerEvents !== "none",
            rect: {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            },
            attributes,
          };
        });
      },
      resolved,
      useXPath,
      limit,
    );
  }

  /**
   * A compact accessibility-style snapshot of the visible tree.
   *
   * Walks the DOM page-side so one round trip returns the whole picture.
   * Hidden subtrees (the app keeps every view mounted) are pruned.
   */
  async tree(maxDepth = 12): Promise<TreeNode> {
    return this.browser.execute((depth) => {
      const prune = (element: Element, level: number): TreeNode | null => {
        const html = element as HTMLElement;
        const style = getComputedStyle(html);
        const rect = html.getBoundingClientRect();
        const displayed =
          style.display !== "none" && style.visibility !== "hidden" && rect.height >= 0;
        if (!displayed) return null;
        const ownText = Array.from(html.childNodes)
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.textContent?.trim() ?? "")
          .join(" ")
          .slice(0, 120);
        const children =
          level >= depth
            ? []
            : Array.from(element.children)
                .map((child) => prune(child, level + 1))
                .filter((node): node is TreeNode => node !== null);
        return {
          tag: html.tagName.toLowerCase(),
          testId: html.getAttribute("data-testid"),
          role: html.getAttribute("role") ?? html.getAttribute("aria-role"),
          name: html.getAttribute("aria-label") ?? html.getAttribute("title"),
          text: ownText.length > 0 ? ownText : null,
          displayed,
          children,
        };
      };
      const root = prune(document.body, 0);
      return (
        root ?? {
          tag: "body",
          testId: null,
          role: null,
          name: null,
          text: null,
          displayed: false,
          children: [],
        }
      );
    }, maxDepth);
  }

  /** Waits for a *displayed* element, mirroring the spec-harness behaviour. */
  async waitFor(
    selector: string,
    timeoutMs = 30_000,
  ): Promise<WebdriverIO.Element> {
    const resolved = resolveSelector(selector);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const matches = await this.browser.$$(resolved);
      for (const element of matches) {
        if (await element.isDisplayed().catch(() => false)) return element;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`nothing displayed for ${selector} within ${timeoutMs}ms`);
  }

  async waitForHidden(selector: string, timeoutMs = 30_000): Promise<void> {
    const resolved = resolveSelector(selector);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const matches = await this.browser.$$(resolved);
      let anyDisplayed = false;
      for (const element of matches) {
        if (await element.isDisplayed().catch(() => false)) {
          anyDisplayed = true;
          break;
        }
      }
      if (!anyDisplayed) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`${selector} still displayed after ${timeoutMs}ms`);
  }

  async click(selector: string, timeoutMs = 30_000): Promise<void> {
    const element = await this.waitFor(selector, timeoutMs);
    await element.click();
  }

  async doubleClick(selector: string, timeoutMs = 30_000): Promise<void> {
    const element = await this.waitFor(selector, timeoutMs);
    await element.doubleClick();
  }

  async rightClick(selector: string, timeoutMs = 30_000): Promise<void> {
    const element = await this.waitFor(selector, timeoutMs);
    await element.click({ button: "right" });
  }

  async setValue(selector: string, text: string, timeoutMs = 30_000): Promise<void> {
    const element = await this.waitFor(selector, timeoutMs);
    await element.setValue(text);
  }

  async clearText(selector: string, timeoutMs = 30_000): Promise<void> {
    const element = await this.waitFor(selector, timeoutMs);
    await element.clearValue();
  }

  async keys(text: string): Promise<void> {
    await this.browser.keys(text);
  }

  async press(shortcut: string): Promise<void> {
    await this.browser.keys(formatShortcutKeys(shortcut));
  }

  async selectOption(selector: string, value: string, timeoutMs = 30_000): Promise<void> {
    const element = await this.waitFor(selector, timeoutMs);
    await element.selectByAttribute("value", value);
  }

  async scroll(direction: "up" | "down", amountPx = 400): Promise<void> {
    await this.browser.execute(
      (dir, amount) => {
        window.scrollBy({ top: dir === "down" ? amount : -amount });
        return window.scrollY;
      },
      direction,
      amountPx,
    );
  }

  async setWindowSize(width: number, height: number): Promise<void> {
    await this.browser.setWindowSize(width, height);
  }

  async focus(selector: string, timeoutMs = 30_000): Promise<void> {
    const element = await this.waitFor(selector, timeoutMs);
    const resolved = resolveSelector(selector);
    const useXPath = isXPathSelector(resolved);
    await element.click().catch(async () => {
      await this.browser.execute(
        (sel, xpath) => {
          const found = xpath
            ? document.evaluate(
                sel,
                document,
                null,
                XPathResult.FIRST_ORDERED_NODE_TYPE,
                null,
              ).singleNodeValue
            : document.querySelector(sel);
          if (found instanceof HTMLElement) found.focus();
        },
        resolved,
        useXPath,
      );
    });
  }

  /** The visible text of an element (or null when it does not exist). */
  async text(selector: string): Promise<string | null> {
    const info = await this.query(selector);
    return info.found ? info.text : null;
  }
}

/** Where the CLI persists the live session's coordinates. */
export function sessionStateFile(): string {
  return path.join(DEFAULT_DESKTOP_ROOT, "session.json");
}

export function saveSessionState(state: SessionState): void {
  fs.mkdirSync(path.dirname(sessionStateFile()), { recursive: true });
  fs.writeFileSync(sessionStateFile(), `${JSON.stringify(state, null, 2)}\n`);
}

export function loadSessionState(): SessionState | null {
  const file = sessionStateFile();
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as SessionState;
  } catch {
    return null;
  }
}

export function clearSessionState(): void {
  fs.rmSync(sessionStateFile(), { force: true });
}

/** Default sandbox root, exported for orchestrators that clean it up. */
export function desktopRoot(): string {
  return DEFAULT_DESKTOP_ROOT;
}

export function osTempRoot(): string {
  return os.tmpdir();
}
