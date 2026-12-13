/**
 * Environment preflight for the AgentGauge testing infrastructure.
 *
 * Verifies every tool the automated test pipeline needs, prints a structured
 * report, writes JSON to `.temp/testing/preflight.json`, and exits non-zero
 * when a required check fails. Run it before any test command:
 *
 *   bun run test:preflight
 *   bun run scripts/testing/preflight.ts --json
 *
 * The script is host-aware: Windows checks (MSVC, WebView2, UIA) are required
 * on `win32` and skipped elsewhere, so the same entry point works when the
 * macOS leg of this initiative runs it from its own worktree.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const appDir = path.dirname(
  path.dirname(path.dirname(fileURLToPath(import.meta.url))),
);
const repoRoot = path.dirname(appDir);
const isWindows = process.platform === "win32";

interface Check {
  readonly id: string;
  readonly name: string;
  readonly required: boolean;
  readonly status: "pass" | "fail" | "warn" | "skip";
  readonly detail: string;
}

interface PreflightReport {
  readonly host: {
    readonly platform: string;
    readonly arch: string;
    readonly release: string;
    readonly cpus: number;
    readonly freeDiskGb: number;
  };
  readonly passed: boolean;
  readonly checks: readonly Check[];
  readonly generatedAt: string;
}

async function check(
  id: string,
  name: string,
  required: boolean,
  probe: () => Promise<string>,
): Promise<Check> {
  try {
    const detail = await probe();
    return { id, name, required, status: "pass", detail };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { id, name, required, status: required ? "fail" : "warn", detail: message };
  }
}

async function windowsCheck(
  id: string,
  name: string,
  requiredOnWindows: boolean,
  probe: () => Promise<string>,
): Promise<Check> {
  if (!isWindows) {
    return {
      id,
      name,
      required: false,
      status: "skip",
      detail: `Windows-only check (host is ${process.platform})`,
    };
  }
  return check(id, name, requiredOnWindows, probe);
}

async function version(command: string, args: string[]): Promise<string> {
  const { stdout } = await run(command, args, { timeout: 30_000, windowsHide: true });
  return stdout.trim().split(/\r?\n/)[0] ?? "";
}

async function powershell(script: string): Promise<string> {
  const { stdout } = await run(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { timeout: 60_000, windowsHide: true },
  );
  return stdout.trim();
}

function firstLine(output: string): string {
  return output.split(/\r?\n/)[0]?.trim() ?? "";
}

function diskFreeGb(): Promise<number> {
  if (!isWindows) {
    const stats = fs.statfsSync(repoRoot);
    return Promise.resolve(Math.round((stats.bsize * stats.bavail) / 1024 ** 3));
  }
  const driveLetter = path.parse(repoRoot).root.replace(/[:\\]/g, "") || "C";
  return powershell(
    `[math]::Round((Get-PSDrive -Name ${driveLetter}).Free/1GB, 1)`,
  ).then(Number);
}

async function webView2Version(): Promise<string> {
  const out = await powershell(
    "(Get-ItemProperty 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' -ErrorAction Stop).pv",
  );
  if (!out) throw new Error("registry key has no pv value");
  return out;
}

async function msvcVersion(): Promise<string> {
  const vswhere = path.join(
    process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    "Microsoft Visual Studio",
    "Installer",
    "vswhere.exe",
  );
  if (!fs.existsSync(vswhere)) throw new Error("vswhere.exe not found");
  const out = await run(
    vswhere,
    [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationVersion",
    ],
    { timeout: 30_000, windowsHide: true },
  );
  const found = out.stdout.trim();
  if (!found) throw new Error("no VS instance with the C++ workload");
  return found;
}

async function uiaAvailable(): Promise<string> {
  const count = await powershell(
    "Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes; [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition).Count",
  );
  if (!count || count === "0") throw new Error("desktop root has no walkable children");
  return `UIA3 desktop root reachable (${count} top-level windows)`;
}

async function interactiveSession(): Promise<string> {
  const out = await powershell(
    "if (Get-Process -Name explorer -ErrorAction SilentlyContinue) { 'interactive desktop session' } else { 'no explorer process' }",
  );
  if (out.includes("no explorer")) throw new Error(out);
  return out;
}

async function pinnedToolchain(): Promise<string> {
  const file = path.join(appDir, "src-tauri", "rust-toolchain.toml");
  if (!fs.existsSync(file)) throw new Error("rust-toolchain.toml not found");
  const match = fs.readFileSync(file, "utf8").match(/channel\s*=\s*"([^"]+)"/);
  const channel = match?.[1];
  if (!channel) throw new Error("no channel pinned");
  const active = await run(
    "rustup",
    ["show", "active-toolchain"],
    { cwd: path.join(appDir, "src-tauri"), timeout: 30_000, windowsHide: true },
  );
  if (!active.stdout.includes(channel)) {
    throw new Error(`pin ${channel} not active from src-tauri: ${active.stdout.trim()}`);
  }
  return `pin ${channel} resolves from app/src-tauri`;
}

function displayInfo(): Promise<string> {
  return powershell(
    "Add-Type -AssemblyName System.Windows.Forms; $s=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; \"primary $($s.Width)x$($s.Height)\"",
  );
}

async function main(): Promise<number> {
  const checks: Check[] = [];

  checks.push(
    await check("platform", "Host platform", true, async () => {
      return `${process.platform}/${process.arch} (${os.release()})`;
    }),
  );
  checks.push(
    await check("bun", "Bun runtime", true, () => version("bun", ["--version"])),
  );
  checks.push(
    await check("node", "Node.js runtime", false, () => version("node", ["--version"])),
  );
  checks.push(
    await check("git", "Git", true, () => version("git", ["--version"])),
  );
  checks.push(
    await check("cargo", "Cargo", true, () => version("cargo", ["--version"])),
  );
  checks.push(
    await check("rustc", "Rust compiler", true, () => version("rustc", ["--version"])),
  );
  checks.push(
    await check("toolchain-pin", "Pinned Rust toolchain resolves", true, pinnedToolchain),
  );
  checks.push(
    await windowsCheck(
      "powershell",
      "Windows PowerShell",
      true,
      () => version("powershell", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"]),
    ),
  );
  checks.push(
    await windowsCheck("msvc", "MSVC C++ build tools", true, msvcVersion),
  );
  checks.push(
    await windowsCheck("webview2", "WebView2 Runtime", true, webView2Version),
  );
  checks.push(
    await windowsCheck("uia", "UI Automation (UIA3) types", true, uiaAvailable),
  );
  checks.push(
    await windowsCheck("session", "Interactive desktop session", false, interactiveSession),
  );
  checks.push(
    await windowsCheck("display", "Primary display", false, displayInfo),
  );
  checks.push(
    await check("disk", "Free disk space", true, async () => {
      const gb = await diskFreeGb();
      if (gb < 15) throw new Error(`only ${gb} GB free (need >= 15 GB for builds)`);
      return `${gb} GB free`;
    }),
  );

  const failed = checks.filter(
    (result) => result.status === "fail" || (result.required && result.status !== "pass"),
  );
  const report: PreflightReport = {
    host: {
      platform: process.platform,
      arch: process.arch,
      release: os.release(),
      cpus: os.cpus().length,
      freeDiskGb: await diskFreeGb().catch(() => -1),
    },
    passed: failed.length === 0,
    checks,
    generatedAt: new Date().toISOString(),
  };

  const outDir = path.join(repoRoot, ".temp", "testing");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "preflight.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
    return report.passed ? 0 : 1;
  }

  for (const result of checks) {
    const mark = result.status === "pass" ? "PASS" : result.status.toUpperCase();
    console.log(`${mark.padEnd(5)} ${result.name}: ${firstLine(result.detail)}`);
  }

  console.log(
    report.passed
      ? "\nPreflight passed. Report: .temp/testing/preflight.json"
      : "\nPreflight FAILED on required checks. Report: .temp/testing/preflight.json",
  );
  return report.passed ? 0 : 1;
}

function isMainModule(metaUrl: string): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  return path.resolve(fileURLToPath(metaUrl)) === path.resolve(invoked);
}

if (isMainModule(import.meta.url)) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
