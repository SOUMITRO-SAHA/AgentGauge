# AgentGauge Terminal Client

A first-class terminal experience for AgentGauge — the same Rust core, the same
protocol, the same stores as the desktop app, rendered with
[BetterTUI](https://bettertui.dev/) and scriptable through a non-interactive
CLI. It never opens a graphical window, and it works with the desktop closed.

```
┌──────────────────────────────────────────────────────┐
│ AgentGauge                        ● Service connected │
│ Usage   Stats   Processes   Automation   Settings    │
│ Codex · live                                         │
│  5-hour  ▰▰▰▰▱▱▱▱▱▱  42%  reset 2h 18m               │
│  weekly  ▰▰▰▰▰▰▰▱▱▱  68%  reset 3d 4h                │
│ 1-5 routes · Ctrl+P palette · r refresh · ? help · q  │
└──────────────────────────────────────────────────────┘
```

## The three interfaces

| Interface | Entry | Audience |
|---|---|---|
| Desktop app | `AgentGauge.app` / installer | Humans, graphically |
| Interactive terminal | `agentgauge` (TTY) or `agentgauge tui` | Humans, in a terminal |
| Non-interactive CLI | `agentgauge <command> [--json]` | Scripts and AI coding agents |

## Architecture

```text
terminal client (TypeScript, BetterTUI)      CLI (TypeScript)
        │            │                              │
        └── NDJSON envelopes over a local IPC endpoint
                     │
          agentgauge serve  (the existing Rust binary, headless)
                     │
        shared protocol (AppRequest / AppResponse)
                     │
        modules/** — providers, automation, kickoff, settings, onboarding
                     │
        agentgauge.db + stores — the one authoritative state
```

- **The protocol is shared, not ported.** The terminal decodes responses with
  the exact Effect Schema the desktop renderer uses (`app/src/lib/ipc.ts`);
  every capability is implemented once in `modules::commands::handle`.
- **The host (`agentgauge serve`) is the existing binary**, not a second
  implementation. It builds the same `AppState`, opens the same database, and
  answers every request the desktop can answer.
- **Ownership follows the existing rules.** When the OS-managed background
  service runs, the host is a pure read/write server. When it does not, the
  host takes the service claim and runs the same maintenance rounds, so
  automation and kickoff keep working with the GUI closed — and when the last
  terminal client leaves, the host idles out the same way closing the GUI
  would.
- **Concurrent clients are safe and deduplicated.** Identical in-flight reads
  are coalesced on the host, so a desktop refresh and a CLI refresh arriving
  together produce one provider read, not two.
- **Local only.** A Windows named pipe (DACL default: the creating user) or a
  Unix domain socket created `0600` inside the user's own data directory. No
  TCP listener exists anywhere in this stack.

## Installation

Requirements: the AgentGauge desktop app (it provides the `agentgauge` backend
binary), and either Bun or the compiled `agentgauge` terminal binary. The
client lives at the repository root in `cli/`, independent of the app build.

```sh
# From a repository checkout
cd cli
bun install
bun run dev status              # runs the CLI straight from source
bun run build                   # compiles a self-contained binary to cli/target/agentgauge
```

The compiled binary needs no Bun or Node on the machine. Put it on `PATH` and
`agentgauge` becomes the terminal experience. The desktop binary inside
`AgentGauge.app` (or the Windows install directory) keeps its own name in its
own location; when both are on `PATH`, the first entry wins, which the
`AGENTGAUGE_BIN` variable resolves explicitly.

## The interactive application

| Key | Action |
|---|---|
| `1`–`5` | Usage, Stats, Processes, Automation, Settings |
| `Ctrl+P` | Command palette (search every action) |
| `r` | Refresh provider readings |
| `Ctrl+T` | Toggle dark/light theme |
| `?` | Key reference |
| `Tab` / arrows | Move within the focused list |
| `q` or `Ctrl+C` | Quit — the service keeps running |

Quota-spending actions (kickoff opt-ins, the Codex ping) stay behind explicit
confirmations in their screens; the terminal adds nothing that sends a prompt
on a timer.

## The CLI

```sh
agentgauge status [--json]
agentgauge usage [--provider NAME] [--json] [--watch]
agentgauge providers list [--json]
agentgauge stats [--provider NAME] [--json]
agentgauge processes [--json]
agentgauge automation status [--json]
agentgauge service status [--json]
agentgauge doctor [--json]
agentgauge --help
agentgauge --version
```

Rules, in order of importance:

1. An explicit command never launches the interactive interface.
2. `--json` output is pure data on stdout — no ANSI escapes, no logs. Errors
   go to stderr as one structured object (`{"kind":…,"message":…}`).
3. Missing, unsupported, and stale readings stay distinct: `freshness`,
   `reason`, and `null` fields — never flattened into fake zeros.
4. Exit codes: `0` answered, `1` runtime failure, `2` usage error.

### JSON shapes

`usage --json`:

```json
{
  "snapshots": [
    {
      "provider": "codex",
      "freshness": "live",
      "reason": null,
      "fetchedAt": 1760000000000,
      "source": "app-server",
      "permission": "allowed",
      "plan": "pro",
      "fiveHour": { "usedPercent": 42.4, "remainingPercent": 57.6, "resetsAt": 1760008000 },
      "weekly": null
    }
  ]
}
```

`processes --json` carries the wire `processInsights` report verbatim;
`automation status --json` carries `{ monitors, kickoff }` verbatim. Field
names are the protocol's camelCase, stable across releases; a breaking change
bumps `PROTOCOL_VERSION`, which the handshake enforces.

### For AI coding agents

```sh
agentgauge usage --json          # quota windows with reset timestamps
agentgauge processes --json      # which agents are running, and their cost
agentgauge automation status --json
agentgauge doctor --json         # environment report for bug reports
```

Agents are first-class consumers: the JSON is the protocol, the fields are
documented above, and nothing in a read path spends quota.

## Environment

| Variable | Meaning |
|---|---|
| `AGENTGAUGE_BIN` | Path to the backend `agentgauge` executable. |
| `AGENTGAUGE_IPC_ENDPOINT` | Pin the local IPC endpoint (used by the automated tests). |
| `AGENTGAUGE_IPC_DEV` | Talk to a development (debug) backend; also enables the data-dir sandbox. |
| `AGENTGAUGE_DATA_DIR` | Development-only store sandbox, honoured alongside `AGENTGAUGE_IPC_DEV`. |
| `AGENTGAUGE_IPC_IDLE_SECS` | Host idle lifetime with no clients (default 900; `0` = stay up). |
| `AGENTGAUGE_CLI_TRACE` | `1` traces every transport step (connect, handshake, call, line) to stderr with millisecond stamps. |
| `AGENTGAUGE_TUI_BIN` | PTY-suite override for the compiled terminal binary's path. |

Two more diagnostics live in the tree: `app/src-tauri/examples/raw-probe.rs`
speaks one NDJSON call over the endpoint by hand (host-side vs client-side
bisection), and `cli/scripts/bun-pipe-probe.ts` does the same from Bun's
`node:net` (transport bisection).

## Development

```sh
cd cli
bun run check       # typecheck (terminal client + the shared protocol it imports)
bun run test        # vitest: parsing, formatting, store, BetterTUI rendering
bun run test:e2e    # real-binary terminal E2E over a PTY (see below)
bun run test:all    # check + unit + PTY E2E
bun run build       # compile the self-contained binary
bun run benchmark   # startup and memory measurements
```

The PTY E2E suite lives in `app/src-tauri/tests/terminal_pty.rs`: it drives the
**compiled terminal binary** through a real pseudo-terminal (ConPTY on
Windows, a POSIX pty on macOS), asserts on rendered frames, sends keys,
resizes, and verifies clean terminal restoration — the same standard the
desktop e2e suite holds the GUI to.

## Known limitations

- `@bettertui/react` is not published (npm 404); the vanilla `@bettertui/core`
  API is the supported path, matching the framework's own components-overview
  note. Verified gate results: `cli/scripts/`.
- Upstream findings are filed on `localfirstai/bettertui` (#23 `Box.add`
  argument dropping, #24 docs quick-start 404s, #25 Select's 40-column floor,
  #26 CJK width handling); workarounds live here until fixed upstream.
- The terminal binary is verified on Windows x86_64; macOS verification
  follows the same suite and is tracked on the issue if hardware is
  unavailable (see issue #34).
