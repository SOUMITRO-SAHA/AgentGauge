/**
 * The `agentgauge` terminal entry point.
 *
 * Dispatch rule: an explicit non-interactive command always runs that
 * command; bare `agentgauge` with a terminal attached launches the
 * interactive application; bare `agentgauge` without a terminal prints help,
 * because a script calling `agentgauge` with no arguments and no TTY must
 * never find itself inside a full-screen program.
 *
 * Output discipline: command data goes to stdout, diagnostics to stderr, and
 * JSON mode keeps stdout parseable — an error in JSON mode is written to
 * stderr as one structured object, and stdout stays empty.
 */

import { format } from "node:util";

import { EXIT_CODES, CLI_VERSION, HELP_TEXT, parseArgs, render, runCommand } from "./cli";

/** True when stdout/stdin are attached to a terminal. */
function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY);
}

async function main(): Promise<number> {
  const invocation = parseArgs(process.argv.slice(2));

  // Global flags short-circuit everything, including the interactive launch:
  // `agentgauge --version` answers with a version whether or not a terminal
  // is attached.
  if (invocation.version) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return EXIT_CODES.ok;
  }
  if (invocation.help) {
    process.stdout.write(HELP_TEXT);
    return EXIT_CODES.ok;
  }

  // Interactive launch: bare invocation from a real terminal, or `tui`.
  if (invocation.command === "" || invocation.command === "tui") {
    if (isInteractive()) {
      const { runApp } = await import("./tui/app");
      const code = await runApp();
      process.stderr.write(`agentgauge: tui session ended (${code})\n`);
      return code;
    }
    if (invocation.command === "tui") {
      process.stderr.write("The interactive interface needs a terminal.\n");
      return EXIT_CODES.failure;
    }
    process.stdout.write(HELP_TEXT);
    return EXIT_CODES.ok;
  }

  const outcome = await runCommand(invocation);
  if (invocation.watch && outcome.watch && !invocation.json) {
    return await watchLoop(outcome);
  }
  const text = render(outcome, invocation.json);
  if (text.length > 0) process.stdout.write(text);
  if (outcome.exitCode !== EXIT_CODES.ok) {
    if (invocation.json && outcome.error) {
      process.stderr.write(`${JSON.stringify(outcome.error)}\n`);
    } else if (!invocation.json && outcome.text) {
      // render() already wrote the human message; nothing more to say.
    }
  }
  return outcome.exitCode;
}

/** Re-renders a watch command on its cadence until the user interrupts. */
async function watchLoop(outcome: {
  text?: string;
  watch?: { intervalMs: number; next: () => Promise<string> };
}): Promise<number> {
  const watcher = outcome.watch;
  if (!watcher) return EXIT_CODES.ok;
  process.stdout.write(outcome.text ?? "");
  let running = true;
  const interrupt = () => {
    running = false;
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  while (running) {
    await new Promise((resolve) => setTimeout(resolve, watcher.intervalMs));
    if (!running) break;
    process.stdout.write("\x1b[2J\x1b[H");
    try {
      process.stdout.write(await watcher.next());
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return EXIT_CODES.failure;
    }
  }
  return EXIT_CODES.ok;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(format("agentgauge: unexpected failure: %s\n", error));
    process.exitCode = EXIT_CODES.failure;
  });
