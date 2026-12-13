<div align="center">
  <img src="app/public/brand_logo.png" alt="AgentGauge logo" width="128" />
</div>

# AgentGauge

[![GitHub Discussions](https://img.shields.io/github/discussions/SOUMITRO-SAHA/AgentGauge?logo=github)](https://github.com/SOUMITRO-SAHA/AgentGauge/discussions)

**AgentGauge is a local-first desktop companion for AI coding harnesses.** It brings together usage and reset information exposed by local harness interfaces, with opt-in kickoff automation scheduled from the latest reported reset—not a verified rollover.

The desktop app is displayed as **AgentGauge**. Its Rust process is named
`agentgauge`; the background poller currently runs inside the app process and
is not a separately installed system daemon. The app identifier is
`com.soumitrasaha.agentgauge`, and shared widget/kickoff data lives in
`~/Library/Application Support/AgentGauge/`. Existing files are migrated from
the previous product directory on first use.

AgentGauge uses local harness interfaces such as app-server, CLI, ACP, SDK, or RPC for status and connected-plan discovery. For OpenCode-connected coding plans, it also calls documented provider coding-plan endpoints using credentials retrieved from OpenCode's local store. It does not perform sign-in or manage provider credentials.

## Install and use on your Mac

**macOS is the primary platform, and Windows (x86_64) is also exercised:**
the app builds, tests, bundles (NSIS/MSI), and runs targeted end-to-end
specs on Windows (the full suite has not been run there yet). Linux is not
verified. There is no published Windows installer yet —
build Windows from source (below); the desktop widget and in-app updater remain
macOS-only (Windows gets a tray widget instead). After you clone or download this project, you can run AgentGauge
in two ways on macOS:

1. **GitHub release** — download the latest
   [release DMG](https://github.com/SOUMITRO-SAHA/AgentGauge/releases/latest)
   or run
   `curl -fsSL https://agentgauge.soumitrasaha.com/install.sh | sh`.
2. **Build from source** — one command builds, installs to
   `~/Applications/AgentGauge.app`, and launches:

   ```sh
   cd app
   bun install
   bun run build:install
   ```

Full steps, prerequisites (Bun, Rust, Xcode for the widget), and widget setup:
[`docs/getting-started.md`](docs/getting-started.md).

### macOS first-launch warning (releases and local builds)

Published and locally built macOS packages are **ad-hoc signed** and **not
notarized** because we do not yet have a paid **Apple Developer Program**
membership (Developer ID signing is planned later). macOS will ask for
permission or show an “unidentified developer” warning the first time you open
the app. That is expected: Apple is not vouching for the publisher, not
reporting that the project is malicious. You can **Open** / **Open Anyway** /
approve in **System Settings → Privacy & Security** and use the app normally.

If you would rather not trust a downloaded binary, build from this open-source
tree with `bun run build:install` and approve the same one-time prompt for the
app you built yourself.

### Hand this repo to your coding agent

You can give your agent this GitHub repository (or paste the link below) and
ask it to set up AgentGauge on your Mac. Point it at
[`docs/getting-started.md`](docs/getting-started.md); the **Agent setup
playbook** section lists exact commands, prerequisites, and Gatekeeper
wording so an agent can clone, build, and install without guessing.

`https://github.com/SOUMITRO-SAHA/AgentGauge`

> [!IMPORTANT]
> **Current implementation:** Codex usage is read through `codex app-server`; the app discovers OpenCode-connected coding plans and models through OpenCode's local CLI, then reads supported plan data from provider coding-plan endpoints. OpenCode supplies stored credentials and its local session database supplies the local Stats history for supported plans without provider token history. The Antigravity CLI (`agy`) is detected with `--version`; its quota windows are read through its own documented `agy -p /usage` command (an internal CLI command that consumes no quota) and its local session record supplies Stats session statistics. Opt-in kickoff is available per connection for Codex and supported connected plans; rollover monitors watch every provider's reported resets, including a monitor-only card for Antigravity that never sends (its checks read the internal `/usage` command and spend no quota). Model choices are limited to harness-exposed models present in the bundled price list; that list only orders choices and does not verify subscription access or predict quota impact. The schedule follows reported reset times without verifying rollover. Pi, Claude Code, Kilo Code, and multi-account support are not implemented. macOS and Windows are exercised; Linux is not.

## Product direction

The product has two pillars:

- **Subscription observability:** Show supported harnesses, reported usage windows and reset times, status, data freshness, and capability gaps without inventing missing information.
- **User-controlled kickoff automation:** An explicit per-connection opt-in sends one small `Hi` prompt using the selected model and effort. A future reported reset schedules it about a minute later; without one, the first attempt may be immediate. It consumes quota, does not verify rollover, and cannot cause, reset, or extend the provider's window.

### Integration priority

The implementation roadmap is:

1. **Codex** — current usage source and kickoff interface.
2. **OpenCode** — currently supplies connected plan/model discovery and stored credentials for supported coding plans; usage comes from the coding-plan providers, not OpenCode's own usage history.
3. **Pi** — third.
4. **Claude Code, Kilo Code, Kimi Code, and other compatible coding harnesses** — evaluated individually afterward.

An ACP connection or model catalog does not by itself provide subscription limits or prove that a model uses a particular subscription. Each harness capability must be verified independently. Multi-account support is deferred to the final roadmap phase. Local activity analytics are enabled by default without a separate consent prompt and remain distinct from provider-reported usage.

See the [Product Requirements Document](docs/PRD.md) for the full scope, capability requirements, safety rules, acceptance criteria, and roadmap.

## What works today

- Codex usage is read through the locally installed `codex app-server`; the app does not call OpenAI's provider API or ask for API credentials.
- Read-only CLI detection checks Codex, OpenCode, and Antigravity (`agy`) with `--version`, independently of usage support. It searches the inherited path, macOS launchd path, and common install locations; `AGENTGAUGE_CODEX_PATH`, `AGENTGAUGE_OPENCODE_PATH`, and `AGENTGAUGE_ANTIGRAVITY_PATH` can select absolute executable paths without sourcing shell startup files.
- The app displays the reported five-hour and weekly windows and freshness/status information.
- The app observes changes in the reported `resetsAt` value as the rollover signal.
- Usage tabs cover Codex, every connected coding plan (the OpenCode-connected Z.AI, MiniMax, and Kimi plans — Z.AI live-verified; MiniMax/Kimi decode from vendor-documented endpoints and degrade to explicit unavailable), and a detected Antigravity CLI, whose four quota windows come from its own documented `/usage` command.
- **Stats analytics:** Provider-reported token history is available for Codex and Z.AI. Local Codex rollout and OpenCode session records supply session statistics and model-over-time breakdowns where provider history is unavailable; a detected Antigravity CLI contributes its own quota windows (via the CLI's documented `/usage` command) and its local session record — sessions per day, with no token or cost figures, because Antigravity records no token counts locally. The Z.AI daily cost trajectory is an API-equivalent estimate based on the bundled price list, not a bill; unknown model prices and incomplete coverage remain explicit.
- **Scheduled kickoff (opt-in, macOS and Windows):** per connection, the user can choose a harness-exposed model that also appears in the bundled price list, then choose an effort while stopped. The initial model is the lowest-ranked listed price; enabling resets effort to that model's lowest supported level and locks configuration until stopped. Price ranking is not a subscription-quota estimate and does not guarantee plan access. A scheduled "Hi" follows the latest reported reset without verifying rollover; it spends quota and cannot start or reset a window. A resident headless service — a `launchd` LaunchAgent on macOS, an ONLOGON Task Scheduler task on Windows — runs the same binary while the app is closed; the schedule file lives beside the widget snapshot (`~/Library/Application Support/AgentGauge/` on macOS, `%APPDATA%\AgentGauge\` on Windows).
- A manually initiated `sendPing` capability exists and consumes quota.
- A read-only **Processes** screen shows the running processes, memory, and listening TCP ports of Codex, OpenCode, and Antigravity, plus each one's on-disk data footprint with a breakdown — Codex's session transcripts, archived transcripts, and SQLite databases (`state_5`, `thread_history`, goals, logs, memories, queue), OpenCode's session storage, logs, and `opencode.db`, and Antigravity's `~/.gemini` surfaces (CLI, IDE, ACP, IDE 2.0) with the shared root's non-Antigravity files in an everything-else bucket. Ports are shown when the platform can report them (macOS/Linux via `lsof`, Windows via `netstat`); a stdio server such as `codex app-server` is reported as listening on nothing, which is the true answer, and platforms without an inspector say so. Groups with nothing running and unreadable or not-yet-created data directories say so instead of showing a zero. The screen cannot stop, signal, or delete anything — the capability has no write.
- The macOS WidgetKit extension shows the selected provider's 5-hour and weekly quotas, with arrows to switch among providers that have a reading; Antigravity carries per-family quota pools with an in-widget picker instead of a single account-wide pair. The user adds it from the macOS widget gallery; WidgetCenter can report whether an AgentGauge widget is configured, but the app cannot install it or determine its placement location.

The widget requires **macOS 14+ and Xcode 16+**. Build the macOS app and embed the extension with `bun run build:mac` from `app/`. See [`app/src-tauri/widget/README.md`](app/src-tauri/widget/README.md) before changing the extension or its build process. Windows has no desktop widget; instead the app puts a tray icon in the notification area whose tooltip and menu show the latest reported readings (refreshed every minute while the app is open), with **Open AgentGauge** and **Quit AgentGauge** actions.

## macOS distribution

**Releases:** [GitHub Releases](https://github.com/SOUMITRO-SAHA/AgentGauge/releases)
ship a universal DMG, optional architecture-specific DMGs, a Tauri-signed
in-app updater archive, and manifests. Install via the DMG, the installer script
(`curl -fsSL https://agentgauge.soumitrasaha.com/install.sh | sh`), or the
public Homebrew tap when enabled on the site. Artifacts are served only from
this repository's release pages — no separate download CDN.

**Signing:** builds use ad-hoc Apple code signing, not Developer ID
notarization, until we enroll in the Apple Developer Program. Expect a
first-launch Gatekeeper prompt; see
[Install and use on your Mac](#install-and-use-on-your-mac) and
[`docs/getting-started.md`](docs/getting-started.md). In-app updates verify a
separate Tauri signature; that does not remove Apple's gate.

**Local builds:** `cd app && bun run build:install` produces the same style of
install under `~/Applications` without downloading a release.

Release mechanics, Homebrew, and costs:
[`docs/updates/macos.md`](docs/updates/macos.md).

Pi, Claude Code, Kilo Code, multi-account support, and analytics beyond those described above are **planned or under investigation**, not shipped integrations or features. Background scheduling runs on macOS (launchd) and Windows (Task Scheduler); it is unimplemented on Linux.

## Usage-window behavior

The provider controls its usage window and reported reset timestamp. A prompt cannot force, start, restart, or extend that window; it consumes quota in whichever window is active when the provider handles it. Kickoff schedules a prompt from the latest reported reset time, does not verify that rollover occurred, and does not guarantee that a new window has opened. It never sends without the user's explicit per-connection opt-in.

## Development setup

Install [Bun](https://bun.sh/), the [Rust toolchain](https://www.rust-lang.org/tools/install), and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your operating system. Run app commands from `app/`:

```sh
cd app
bun install
bun run tauri dev
```

Useful commands:

```sh
cd app
bun run dev            # Run the Vite client only
bun run start          # Start the native Tauri app
bun run build          # Type-check and build the client
bun run test           # Run unit and component tests
bun run e2e            # Build and test the real native app
bun run tauri build    # Build a native package for the current target
bun run build:mac      # Build the macOS app and WidgetKit extension
bun run build:win      # Build the Windows NSIS and MSI installers
bun run build:install  # Build, replace any installed copy, refresh the placed widget, and launch (macOS)
bun run widget:refresh # Restart the installed widget's extension so placed widgets render the installed binary (macOS)
bun run icons:generate # Regenerate desktop icons from public/logo.svg
```

### Build and install locally (macOS)

End-user steps and agent playbooks live in
[`docs/getting-started.md`](docs/getting-started.md). Summary:

```sh
cd app
bun install
bun run build:install
```

That builds the WidgetKit extension, removes prior AgentGauge app installs
(data under `~/Library/Application Support/AgentGauge/` is kept), installs to
`~/Applications/AgentGauge.app`, verifies the code seal, launches, and refreshes
placed widgets. A failed build never removes an existing install.
`bun run widget:refresh` repeats the widget refresh after manual bundle swaps.

### Build and install locally (Windows)

Prerequisites: Bun, the pinned Rust MSVC toolchain, and Visual Studio Build
Tools 2022 with the C++ workload. Run commands from a Developer PowerShell
for VS 2022 so `link.exe` is on PATH. Full steps:
[`docs/getting-started.md`](docs/getting-started.md).

```powershell
cd app
bun install
bun run build:win
```

That produces NSIS and MSI installers under
`app/src-tauri/target/release/bundle/`. The Windows build has no desktop
widget (macOS WidgetKit only) and does not check the macOS updater channel;
its background service is the `AgentGaugeBackground` ONLOGON scheduled task.
App data lives under `%APPDATA%\AgentGauge\` (shared files) and
`%APPDATA%\com.soumitrasaha.agentgauge\` (database and logs).

The icon generator copies only macOS, Windows, and Linux assets into
`app/src-tauri/icons/`. Tauri's CLI currently creates mobile files as part of
its generation command, so those are isolated in a temporary directory and
discarded; they are never copied into the app. Generated desktop icons use the
brand-ink background and near-white mark; the master SVG stays transparent. To
use another SVG or write the generated icons elsewhere,
pass the source and destination after `--`:
`bun run icons:generate -- path/to/logo.svg path/to/output`.

On Windows, run Rust commands from a **Developer PowerShell for VS 2022** (or after `vcvars64.bat`) so cargo finds the MSVC linker; Visual Studio Build Tools with the C++ workload provides it. See [`docs/getting-started.md`](docs/getting-started.md) for the Windows build.

Native dependencies and packaging are platform-specific. A successful build on one operating system does not verify other operating systems or Linux distributions. macOS and Windows (x86_64) are exercised; Linux is not.

## Testing

Contributions should be test-first: write the smallest focused test, confirm it fails for the intended reason, then implement the change. Any UI change needs an end-to-end spec that checks the rendered behavior, and the suite must actually be run:

```sh
cd app
bun run build
bun run test
bun run e2e
```

For Rust changes, also run:

```sh
cargo fmt --manifest-path app/src-tauri/Cargo.toml -- --check
cargo clippy --manifest-path app/src-tauri/Cargo.toml --all-targets -- -D warnings
cargo check --manifest-path app/src-tauri/Cargo.toml
```

The e2e suite drives the compiled app in its native webview and is verified on macOS and Windows. Read [CONTRIBUTING.md](CONTRIBUTING.md) for change-specific gates and PR expectations. The broader automated-testing infrastructure — environment preflight, the desktop-control interface for coding agents, Windows-native tray/Task-Scheduler/installer scenarios, visual regression, coverage, and the orchestration commands (`bun run test:preflight|unit|integration|native|smoke|visual|coverage|report|all|windows`) — is documented in [`docs/testing/README.md`](docs/testing/README.md), with the feature-to-test traceability matrix in [`docs/testing/traceability.md`](docs/testing/traceability.md).

## Architecture

The renderer and Rust backend communicate through a single tagged protocol: `AppRequest` and `AppResponse` behind one Tauri `dispatch` command. The renderer validates IPC payloads at the boundary. Rust modules own bounded capabilities; provider/harness-specific behavior stays modular.

```text
app/
  src/                  React and TypeScript client
    lib/ipc.ts          Single typed IPC boundary
    atoms/              Client state
    components/         App views and UI
  src-tauri/
    src/shared/         Shared domain types and protocol
    src/modules/        Backend capabilities and integrations
    widget/             macOS WidgetKit extension
docs/PRD.md             Product requirements and roadmap
```

Read [`AGENTS.md`](AGENTS.md) and the rules under [`.opencode/rules/`](.opencode/rules/) before making architectural or testing changes.

The marketing site lives in [`website/`](website/) and is a separate Astro project deployed to Cloudflare Workers. It is independent of the app: it never imports app code and is never part of the app build. Run its commands from `website/`:

```sh
cd website
bun install
bun run dev      # Local dev server on :4321
bun run build    # Production build into dist/
bun run deploy   # Build and deploy to Cloudflare with local Wrangler
```

The site publishes at `agentgauge.soumitrasaha.com`. Its copy follows the same honesty rules as this README: macOS is the only shipped platform, and a harness is listed as supported only once it has actually been read.

## Contributing

Bug reports, documentation improvements, tests, and focused implementation proposals are welcome. Questions, feature ideas, and setup help live in [Discussions](https://github.com/SOUMITRO-SAHA/AgentGauge/discussions) — start with the pinned welcome post for the community guidelines. Before starting substantial work, read the PRD and [contribution guidelines](CONTRIBUTING.md). They explain the harness-first integration boundary, test requirements, privacy expectations, and the project's license.

See [CONTRIBUTORS.md](CONTRIBUTORS.md) for contributor recognition.

## License

This repository uses a **custom license based on Apache License 2.0 with an additional restriction on commercial redistribution**. It is not the unmodified Apache-2.0 license and is not an OSI-approved open-source license. Review [`LICENSE`](LICENSE) before using, modifying, or redistributing the project. Third-party dependencies are governed by their respective licenses.
