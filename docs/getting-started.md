# Getting started with AgentGauge

This guide is for **people who want to run AgentGauge on their Mac** and for
**coding agents** (Cursor, Codex, Claude Code, OpenCode, and similar) that
set up software from a GitHub repository.

AgentGauge is **macOS-first**. macOS is the only platform exercised in this
repository today. Windows and Linux builds are not verified here.

## Quick choice

| Goal | Path |
| --- | --- |
| Use the app as fast as possible on macOS | [Install from a GitHub release](#install-from-github-releases-macos) |
| Avoid Gatekeeper prompts or verify every byte yourself | [Build and install from source](#build-and-install-from-source-macos) |
| Automate setup with an AI agent | [Agent setup playbook](#agent-setup-playbook) |

Repository (clone or give this URL to your agent):

`https://github.com/SOUMITRO-SAHA/AgentGauge`

## Install from GitHub releases (macOS)

Published builds are on
[GitHub Releases](https://github.com/SOUMITRO-SAHA/AgentGauge/releases).
Pick the latest **Latest** tag (for example `v0.3.0`).

### Download options

- **Universal DMG (recommended):**
  `https://github.com/SOUMITRO-SAHA/AgentGauge/releases/latest/download/AgentGauge-universal.dmg`
- **Installer script** (downloads the matching release, verifies SHA-256 and
  code seal, installs to `~/Applications`):

  ```sh
  curl -fsSL https://agentgauge.soumitrasaha.com/install.sh | sh
  ```

- **Homebrew Cask** (when the public tap is available):

  ```sh
  brew install --cask --appdir="$HOME/Applications" SOUMITRO-SAHA/agentgauge/agentgauge
  ```

Architecture-specific DMGs (Apple Silicon or Intel only) may also appear on
the release page. The universal DMG works on both.

### macOS security warning (expected, not a malware signal)

GitHub release builds are **ad-hoc signed** and **not notarized**. We have not
purchased an Apple Developer Program membership yet (Developer ID signing and
notarization are planned for a future release). Apple therefore shows a
Gatekeeper warning on first open — the app is not recognized as coming from an
identified developer.

That warning is about **Apple's publisher identity**, not about whether the
project is open source or whether you trust the maintainers. The releases are
built from this public repository; you can diff the source against the binary
by building locally instead.

**If you are comfortable proceeding:**

1. Open the DMG and drag **AgentGauge** to **Applications** (or let the
   install script place it in `~/Applications`).
2. On first launch, if macOS blocks the app:
   - **Control-click** `AgentGauge.app` → **Open** → confirm, **or**
   - **System Settings** → **Privacy & Security** → allow **AgentGauge**, **or**
   - When macOS offers **Open Anyway** for the blocked app, use that.
3. You may need to repeat approval after some updates until notarized builds
   ship.

**If you do not want to override Gatekeeper:** build and install from source
([below](#build-and-install-from-source-macos)). Your agent can do that from
this repository with no release download.

Do **not** use `--no-quarantine` with Homebrew to hide the warning; approve the
app honestly or build locally.

More distribution detail:
[`docs/updates/macos.md`](updates/macos.md).

### After install

- Installed location: `~/Applications/AgentGauge.app` (or the directory you
  chose).
- App data and widget snapshot:
  `~/Library/Application Support/AgentGauge/`.
- **Widget:** add **AgentGauge** from the macOS widget gallery (the app does not
  place the widget for you). Requires macOS 14+ and a build that embeds the
  WidgetKit extension (release DMGs include it).

## Build and install from source (macOS)

Building locally is the open-source path: same app as releases, produced on
your machine from the checked-out source.

### Prerequisites

Install on the Mac where AgentGauge will run:

1. [Bun](https://bun.sh/)
2. [Rust toolchain](https://www.rust-lang.org/tools/install)
3. [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for macOS
4. **Xcode 16+** (required for the WidgetKit extension)

Optional but typical for development: local installs of **Codex**, **OpenCode**,
and/or **Antigravity (`agy`)** if you want live usage data.

### One-command install (recommended for users and agents)

From a fresh clone:

```sh
git clone https://github.com/SOUMITRO-SAHA/AgentGauge.git
cd AgentGauge/app
bun install
bun run build:install
```

What `build:install` does:

1. Builds the release app and embeds the WidgetKit extension.
2. **Only after a successful build**, removes previous AgentGauge installs
   (app bundles, Homebrew Cask copy if present, user LaunchAgents). **Does
   not** delete `~/Library/Application Support/AgentGauge/`.
3. Installs to `~/Applications/AgentGauge.app`, verifies the code seal, launches
   the app, and refreshes placed widgets so macOS loads the new extension
   binary.

If the build fails, your existing install is left untouched.

The locally built app is also ad-hoc signed and not notarized, so macOS may ask
you to approve the **first launch** the same way as a release build. You are
running software you compiled yourself; the prompt is still Apple's identity
check, not a separate security model.

### Build without replacing an installed copy

```sh
cd app
bun install
bun run build:mac
```

Output:
`app/src-tauri/target/release/bundle/macos/AgentGauge.app`

Open that bundle manually, or run `bun run build:install` when you want the
standard install path.

### Refresh widgets after a manual copy

```sh
cd app
bun run widget:refresh
```

## Agent setup playbook

Give your coding agent **this repository** or paste the instructions below.
Agents should execute steps in order and report any blocker (missing Xcode,
failed build, user declined Gatekeeper approval).

### Metadata for agents

| Field | Value |
| --- | --- |
| Platform target | macOS (Apple Silicon or Intel) |
| Primary install command | `cd app && bun install && bun run build:install` |
| Release alternative | GitHub Releases DMG or `install.sh` (see above) |
| Data directory | `~/Library/Application Support/AgentGauge/` |
| Contributor/agent rules for code changes | [`AGENTS.md`](../AGENTS.md) at repo root |

### Agent procedure — local build (preferred when user distrusts releases)

1. Confirm the host is **macOS** (`uname -s` → `Darwin`).
2. Verify **Bun**, **rustc/cargo**, and **Xcode** are available; install
   missing prerequisites per links in
   [Prerequisites](#prerequisites).
3. Clone `https://github.com/SOUMITRO-SAHA/AgentGauge` (or use the user's
   existing clone).
4. Run:

   ```sh
   cd AgentGauge/app
   bun install
   bun run build:install
   ```

5. If macOS blocks launch, tell the user to **Control-click → Open** or use
   **Privacy & Security** / **Open Anyway** once (explain ad-hoc signing —
   [security warning section](#macos-security-warning-expected-not-a-malware-signal)).
6. Optionally confirm the process is running (`agentgauge` / AgentGauge in
   Activity Monitor) and remind the user to add the widget from the gallery.

### Agent procedure — GitHub release install

1. Confirm macOS.
2. Download the latest universal DMG from GitHub Releases **or** run the
   install script (non-interactive replace may require a TTY; prefer DMG drag
   or instruct the user to confirm replace when prompted).
3. Explain the expected Gatekeeper warning before first open.
4. After install, open `~/Applications/AgentGauge.app` with user approval if
   needed.

### What agents should not claim

- Do not state Windows or Linux are verified in this repository.
- Do not bypass Gatekeeper with quarantine hacks unless the user explicitly
  requests it and understands the tradeoff.
- Do not call `sendPing` or enable kickoff automation unless the user opts in
  (quota consumption).

## Development (contributors)

To hack on the UI or Rust backend without installing to `~/Applications`:

```sh
cd app
bun install
bun run tauri dev
```

See [CONTRIBUTING.md](../CONTRIBUTING.md) and [README.md](../README.md) for
tests, architecture, and pull request rules.

## Related docs

- [macOS updates and distribution](updates/macos.md)
- [Widget extension build notes](../app/src-tauri/widget/README.md)
- [Product scope](PRD.md)