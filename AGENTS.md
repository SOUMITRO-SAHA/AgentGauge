# Agent guidance

<critical_rules>

## Multi-agent task registry (mandatory)

> **Standalone mode:** If the user mentions "standalone mode" at the start of a
> session, skip everything in this section entirely and work without the task
> registry.

Multiple coding agents may work in this repo at the same time. All work is
coordinated through one registry at `.agents/tasks/` — no off-registry tasks.
All of `.agents/` is git-ignored and local to the clone; nothing under it is
ever committed to git, so registry state never travels with the repository.

### Every session, in order

1. Read `.agents/tasks/TODO.md` — the single entry point for all work.
2. Sweep: move any finished task folders from `.agents/tasks/planning/` to
   `.agents/tasks/completed/` and update `.agents/tasks/TODO.md` (remove from Active, append
   to Recently completed).
3. Claim before you code: append a row to the Active table using the next free
   `task_id`. Never stage or commit it.

### Task lifecycle

CLAIMED → RUNNING/BLOCKED → DONE/CANCELLED
.agents/tasks/TODO.md .agents/tasks/planning/<id>/ .agents/tasks/completed/<id>/

- `.agents/tasks/planning/<task_id>/` holds ONLY running (and blocked) tasks — exactly
  two files: `<task_id>.plan.md` (durable rationale) and `<task_id>.todo.md`
  (live checklist, updated as you work).
- On completion or cancellation, move the entire folder to
  `.agents/tasks/completed/<task_id>/` and update `.agents/tasks/TODO.md`. Never leave a
  finished task in `planning/`.
- Invariant: `ls .agents/tasks/planning` must exactly match the Active table in
  `.agents/tasks/TODO.md`.

### Key format

`<agent-id>-<YYYYMMDDTHHMMSSZ>-<task_id>` — e.g.
`codex-20260115T093000Z-auth-api`. `<agent-id>` is a short session handle,
datetime is UTC (`date -u +%Y%m%dT%H%M%SZ`), `<task_id>` is a short
kebab-case handle and is the folder name.

### Durable memory — `.agents/contexts/`

- Before starting: read `.agents/contexts/overview.md` (the task → context
  mapping table) and any context files mapped to your task.
- After finishing: write what was done, key decisions, patterns used, and file
  locations to `.agents/contexts/<task_name>.md`, and add the row to
  `overview.md`. This is the project's long-term memory — future agents resume
  from these files, not from chat history.
- Keep one authoritative file per subject; extend an existing file instead of
  creating a parallel one.

### Research tasks

If a task is primarily research (spike, investigation, literature review, library evaluation, etc.):

- Follow the normal task lifecycle (claim, plan, complete).
- Write a detailed findings document at
  `.agents/tasks/research/<research_task_name>.md`. Include: goal, sources consulted, key findings, options considered, recommendation, and any open questions.
- This file is local to the clone like everything else under `.agents/` — it
  is never staged or committed.
- The corresponding `planning/<task_id>/` folder should be moved to `completed/` as usual.

### Git rules

- Never stage, add, or commit anything under `.agents/` — the registry,
  contexts, references, and research findings are all local to the clone. The
  only tracked file there is `.agents/.gitignore`, which enforces this by
  ignoring everything else under `.agents/`.

</critical_rules>

## Project intent

This is an early-stage Tauri 2 desktop app and native-widget project named **AgentGauge**, for AI coding-harness usage and status. The primary platform goals are macOS, Windows, and Linux.

The app reads Codex through `codex app-server`, connected Z.AI, MiniMax, and Kimi coding-plan usage through OpenCode, and the Antigravity CLI (`agy`) through its own documented `/usage` command plus its local session record. Rollover detection covers every provider with readable reset times (Antigravity tracks the soonest of its quota-group windows), while opt-in kickoff sends remain Codex and connected-plan only — Antigravity's monitor never sends. The native widget is a macOS WidgetKit extension that switches among providers with readable 5-hour or weekly quotas — Antigravity renders per-family quota pools instead of a single account-wide pair — and macOS owns its placement. The app's executable is `agentgauge`; polling runs inside that desktop process and is not a separately installed service. Do not describe other harnesses as integrated unless the code actually implements them, and do not claim Linux verification — Linux has not been exercised. macOS and Windows (x86_64) have been exercised: builds, unit tests, targeted e2e specs, and bundled installers run on both; the full e2e suite has not been run on Windows. The widget remains macOS-only, and the Windows background service is a Task Scheduler ONLOGON task running the same binary headless.

## End-user setup (macOS, not contribution)

When the user asks to **install or run** AgentGauge on their machine — not to
change this repository — follow [`docs/getting-started.md`](docs/getting-started.md).
The agent playbook there lists prerequisites, `bun run build:install`, GitHub
release install, and the expected ad-hoc-signing Gatekeeper prompt (no Apple
Developer Program membership yet). Do not use the task registry below for
one-off user setup unless the user is also requesting a tracked code change.

## A 5-hour window cannot be restarted by a prompt

`resetsAt` is computed by the Codex provider and is only ever read, never derived, anywhere in the upstream codebase. Sending a prompt **consumes** the current window rather than opening a fresh one. The app detects a rollover by comparing `resetsAt` across polls; it never manufactures one. Do not add or describe a "roll the window" action that implies otherwise.

`sendPing` spends the account's quota. Nothing may call it on a timer the user did not explicitly opt into.

## The widget is a system widget, not a window

Do not reintroduce a floating or always-on-top window for the widget. On macOS the
mechanism is a WidgetKit app extension in `app/src-tauri/widget/`, embedded at
`Contents/PlugIns/`, which the user places from the system widget gallery. Three
things make this fragile and each has bitten already — see
`app/src-tauri/widget/README.md` before changing any of it:

- It **must** be built from a real Xcode app-extension target. A SwiftPM executable
  wrapped in an `.appex` registers and then exits immediately on macOS 26+.
- `NSExtensionPrincipalClass` must not be set, and `CFBundlePackageType` must be
  `XPC!`. `build-widget.sh` enforces both.
- macOS has **no** `accessory*` widget families; they are iOS/watchOS only. Use
  `systemSmall` / `systemMedium` / `systemLarge`.

The app must never imply it installed or placed the widget. macOS owns placement,
but `WidgetCenter.getCurrentConfigurations` lets the host query configured widget
kinds. `SystemWidgetStatus` keeps that result separate from build facts and reports
unknown when the system query is unavailable; only a successful query with no
matching AgentGauge widget means it is not configured. Setup actions must lead to
the system's gallery instructions, not pretend to add the widget.

The widget and the app are separate processes. They share a versioned JSON
snapshot of provider-keyed 5-hour and weekly quotas under
`~/Library/Application Support/AgentGauge/`; provider selection is in a sibling
file. The previous `AI Sub Stats` folder is migration input only: copy files
forward atomically, retain the originals, and never write new data there unless
the migration itself fails. Debug files are separate from release files. The
widget schema never asks Swift to infer quota identity from a display label.

## Project structure and conventions

- `app/`: Tauri desktop application; keep all Tauri configuration and code here.
- `app/src/`: React and TypeScript client.
- `app/src/components/ui/`: shadcn/ui components.
- `app/src/lib/utils.ts`: shared `cn()` class-name utility.
- `app/src-tauri/`: Tauri configuration and Rust backend.
- `app/src-tauri/src/modules/`: Rust application modules, one per bounded capability (provider integrations, polling, settings, widget).
- `app/src-tauri/src/shared/`: Rust primitives shared by 2+ modules (domain types, error taxonomy, config, telemetry). Must not depend on `modules/`.
- `app/src-tauri/crates/`: new independent Rust library crates, one bounded concern each, consumed as path dependencies.
- Rust dependencies flow downward only: `lib.rs` (composition root) → `modules` → `shared` → `crates`. No cycles, no sideways imports between sibling modules.
- `website/`: the Astro landing page, deployed to Cloudflare Workers. Independent of the app — it never imports app code and must never be added to the app build. Its own commands, deploy, and content rules live in [`website/README.md`](website/README.md).
- Use the `~/` alias for imports from `app/src` (for example, `~/lib/utils`). Keep it aligned in `app/vite.config.ts`, `app/tsconfig.json`, and `app/components.json`.
- Styling uses Tailwind CSS 4 through `@tailwindcss/vite`; do not add a Tailwind 3 config unless the project is deliberately migrated.
- **shadcn-first, strictly.** If a component exists in the shadcn registry, it
  must be used — research it with the shadcn MCP and install it with the
  shadcn CLI; never hand-roll an equivalent. Custom components are the
  exception: only when the registry genuinely lacks the primitive, built on
  top of the vendored primitives and theme tokens, with the reason stated.
  The visual language is fixed, not per-screen taste: theme tokens from
  `app/src/index.css` only (no raw palette colours), 4px-grid spacing, macOS
  standard border radius from the `--radius` scale (`rounded-lg` panels,
  `rounded-md` controls, `rounded-xl` floating overlays), and the glossy
  macOS material — `glass` for chrome, the shared `PANEL` treatment for
  content. Full rules: [`ui.md`](.opencode/rules/ui.md).
- Follow the surrounding TypeScript/React and Rust style. Keep provider-specific code modular rather than coupling provider behavior into general UI components.
- Place Rust code in the tier that owns it: a single caller's helper stays private in its module, 2+ consumers' primitives go in `src/shared/`, and reusable or dependency-heavy logic becomes a crate under `app/src-tauri/crates/`. Full architecture rules: [`rust.md`](.opencode/rules/rust.md).
- Keep `app/bun.lock` and `app/src-tauri/Cargo.lock` in sync with dependency changes.

## Terminal client and CLI

The terminal client is a workspace crate, `app/src-tauri/crates/cli/`
(package `agentgauge-terminal-client`: args, formatting, CLI dispatch,
and the BetterTUI interactive app in `tui.rs`), built on the wire types in
`app/src-tauri/crates/core/` (package `agentgauge-core`: domain, protocol,
DTOs, and the `Backend` seam). The desktop binary dispatches its
subcommands itself (`agentgauge status`, `agentgauge tui`, `--help`,
`--version`) before Tauri starts; bare invocation still opens the GUI. On
Windows — where a `windows_subsystem = "windows"` process cannot own a
terminal — the same entry points ship as the console carrier binary
`agentgauge-cli` (`app/src-tauri/crates/cli/agentgauge-cli.rs`, an
app-package bin target). `agentgauge` therefore has three first-class
surfaces — desktop, TUI, CLI — over one core:

- **One capability implementation.** Both terminal surfaces run through
  the core crate's `Backend` trait, implemented in `lib.rs` by
  `commands::handle` against a headless `AppState` built from the same
  stores and `agentgauge.db`. There is no IPC daemon, no socket, and no
  second wire schema to drift: a new protocol capability reaches the
  terminal by adding a match arm, and the compiler checks it. Never
  re-implement a capability inside the terminal client, and never let
  `crates/core` or `crates/cli` depend on the app crate (the dependency
  arrow points app → cli → core only).
- **BetterTUI means the Rust engine.** The interactive app builds on the
  published `bettertui_engine` crate (pure Rust, statically linked); the
  crate ships no widget kit, so `tui.rs` builds thin text nodes on engine
  primitives. Do not reintroduce a JavaScript terminal client or a staged
  native addon.
- **Anything that spends quota stays behind explicit confirmation** in the
  TUI and out of the CLI's read paths. Rollover monitors may be toggled
  from the TUI behind confirmation (they send nothing); scheduled kickoff
  opt-ins stay on the desktop's Automation screen. The `sendPing` rule in
  this file applies unchanged.
- **Terminal testing follows the same bar as the desktop:** pure
  parsing/formatting logic ships with unit tests in the module, and
  end-to-end behaviour is asserted in the PTY suite
  (`cargo test --test terminal_pty -- --test-threads=1` in `app/src-tauri`),
  which drives the compiled `agentgauge-cli` binary through a real
  pseudo-terminal. Live keyboard walks (palette, confirms, resize) are
  verified with `hc` (`hc run` / `hc keys` / `hc read --lines 0`) against
  a sandbox `AGENTGAUGE_DATA_DIR`; ConPTY swallows Ctrl+P (0x11 is XON),
  so the palette itself is proven there and in unit tests, not in the PTY.
- JSON contract: `--json` mirrors the protocol shapes (including
  Antigravity `windows` and `quotaGroups`), stdout stays ANSI-free and
  parseable, errors are structured on stderr, exit codes are 0/1/2.

## Documentation and commits (strict)

Binding on every task, with no exceptions beyond those named here:

- **No inline comments by default** — not `//` in TypeScript/Rust, not `#` in
  config. Written only when genuinely critical: `// SAFETY:` blocks,
  non-obvious platform/vendor workarounds, security constraints, and ordering
  invariants the compiler cannot check. If code needs a comment, refactor the
  code first. Full rules: [`documentation.md`](.opencode/rules/documentation.md).
- **Exactly one documentation format per language — nothing else:** JSDoc
  (`/** … */`) for TypeScript/React, rustdoc (`///` and `//!`) for Rust. Any
  other doc style is removed on sight.
- **Commit messages follow the standard commit convention:**
  `type(scope): subject` (`feat`, `fix`, `docs`, `refactor`, `test`, `chore`,
  …), imperative mood, body explains why, no generated attribution footers.

## Branch, issue, and pull request workflow

- **Branch names** use `type/<issue-number>-<short-kebab-description>` (for example, `feat/142-widget-refresh-race`). Use the same `type` values as commits. Keep the description short and specific.
- **Commits** follow the standard commit convention in [Documentation and commits](#documentation-and-commits-strict): `type(scope): subject`, imperative mood, body explains why, no generated attribution footers.
- **Issues before work.** Every change should be tied to a valid issue. Before starting work, comment on the issue to claim it (for example, `Claiming this issue.`).
- **Stale claims.** If an issue was claimed more than 1 week ago and no PR has been opened, comment asking for a status update and whether you can take the task. Do not start work until the claimant confirms you may take it. If you receive no reply, wait 5 days after your status request, then comment that you are claiming the issue and begin work.
- **Pull requests.** Every PR must link a valid issue. Keep the PR scoped, describe the problem and approach, list validation run, and call out any user-visible, permission, network, subprocess, or quota-consuming changes.

## Development and verification

Use Bun for JavaScript package operations:

```sh
cd app
bun install
bun run build
bun run tauri dev
```

For native Rust changes, also run relevant Rust checks, such as:

```sh
cargo fmt --manifest-path app/src-tauri/Cargo.toml -- --check
cargo check --manifest-path app/src-tauri/Cargo.toml
```

Builds and runtime behavior are platform-specific. Validate changes on macOS, Windows, and Linux as applicable; do not infer support for all Linux distributions from a build on just one distribution.

## Testing policy

Two rules are binding on every change, with no exceptions for small or low-risk edits.

**Prefer TDD for everything.** Start from the smallest focused test that states the desired behaviour or reproduces the defect. Confirm it fails for the intended reason, then make it pass with the smallest production change, then refactor while it stays green. This applies to UI work, IPC commands, provider modules, and pure helpers alike — not only to "testable" logic.

**A UI change requires e2e coverage.** Any change to what the user sees or does — layout, copy, state rendering, navigation, interaction, or data display — ships with an e2e spec in `app/e2e/specs/features/` asserting the rendered result, not merely that it compiles. Asserting that the change type-checks is not coverage. A UI change without a passing e2e run is unfinished, and the run must actually have been executed. Per task, run only the e2e spec(s) tied to that task's change — the full suite is not required.

**One feature, one targeted spec.** Every spec file boots the real binary, so spec count is e2e cost — keep each spec scoped to exactly the feature it covers, and keep it small: a small feature gets a small spec. Never grow an existing spec into a shared dumping ground or assert one feature inside another feature's spec; a new concern gets its own file. When a surface accumulates several specs, group them in a sub-folder under `features/` and register the files under their new paths in the ordered group in `wdio.conf.ts`.

```sh
cd app
bun run e2e --spec ./e2e/specs/features/dashboard.e2e.ts
```

`bun run e2e` builds the frontend and the binary and then drives the real compiled app through its native webview, so it covers both the renderer and the Rust side. Use it rather than bare `wdio` or a bare `cargo build` — `--spec` filtering included. Reserve a full-suite run for changes that cut across the suite (boot, fixtures, harness). If a surface genuinely cannot be automated (for example the native widget, which is outside the webview), document the exact manual verification and the reason in your summary rather than silently omitting it.

Gates by change type, and the harness mechanics — build constraint, mocking, screenshots, troubleshooting — are in [`testing.md`](.opencode/rules/testing.md) and the `tauri-e2e-testing` skill.

## Provider data and security

- Use documented, authorized provider interfaces and respect provider terms and rate limits.
- Clearly distinguish live, cached, stale, and unavailable data; expose provenance and update time where appropriate.
- Handle provider failures and missing permissions without presenting fabricated values as real status or usage.
- Never commit API keys, session tokens, personal account data, or local environment files. Do not log secrets.
- Prefer secure OS credential storage for future secrets; do not store credentials in frontend source, plain-text config, or the repository.
- Keep automation explicit, understandable, and under the user's control; avoid surprising or destructive account actions.

## Repository hygiene

- Preserve the root and `app/src-tauri` ignore rules; do not add build output, dependency directories, generated Tauri schemas, or local secrets to commits.
- Avoid unrelated changes and do not overwrite existing user work.
- Update the README when project setup, supported behavior, or platform requirements materially change.
