# AgentGauge testing infrastructure

The entry point for automated and agent-driven testing of the desktop app.
Read [AGENTS.md](../../AGENTS.md) and [.opencode/rules/testing.md](../../.opencode/rules/testing.md)
first — they define the binding test policy (test-first, one targeted e2e spec
per feature, no test may touch a real provider account).

Everything here is verifiable from a fresh clone; no manual clicking is
required for any workflow described below.

## Architecture

| Layer | Tool | Where |
|---|---|---|
| Unit + component (frontend) | Vitest + `@testing-library/react` + `@effect/vitest` | `app/src/__test__/` |
| Rust unit + integration | `cargo test` (`testkit` feature exposes protocol internals to `tests/`) | `app/src-tauri/src/**` (inline), `app/src-tauri/tests/` |
| Native desktop e2e | WebdriverIO + `@wdio/tauri-service` (embedded driver inside the app) | `app/e2e/specs/` |
| Desktop control (agent interface) | Standalone WebDriverIO session over the app's embedded WebDriver | `app/e2e/lib/desktop-session.ts`, `app/e2e/bin/agentgauge-desktop.ts` |
| Windows-native automation | PowerShell 5.1 + UI Automation (UIA3), schtasks/Register-ScheduledTask | `app/e2e/lib/windows-native.ts` |
| Orchestration + reporting | Bun scripts, JSON/JUnit/HTML/Markdown reports | `app/scripts/testing/` |
| Environment preflight | Host/tooling validation, JSON report | `app/scripts/testing/preflight.ts` |

The e2e suite drives the **real compiled binary** in its native window. The
binary is built with `bun run e2e:build` (frontend in `--mode e2e`, then
`cargo build --features custom-protocol`); the `custom-protocol` feature
embeds the frontend so no Vite server is needed at runtime. Never invoke
bare `wdio` or a bare `cargo build` — the script owns the build constraint.

## Commands (from `app/`)

| Command | What it does |
|---|---|
| `bun run test:preflight` | Validates the host environment (tools, MSVC, WebView2, UIA, disk). Writes `.temp/testing/preflight.json`; non-zero exit on required failures. |
| `bun run test:unit` | Frontend unit + component tests (Vitest). |
| `bun run test:integration` | Rust tests: `cargo test --features testkit` from `src-tauri` (pinned toolchain resolves from that directory). |
| `bun run test:native` | Full native e2e suite via the chunked per-file runner (`scripts/testing/e2e-chunked.ts`). Builds once, runs the ordered spec list in `e2e/specs-list.ts`. |
| `bun run test:smoke` | Fast e2e subset via `--suite smoke`: harness self-test + navigation + dashboard in one ordered worker. |
| `bun run test:visual` | Visual-regression runner (`scripts/testing/visual.ts`): captures candidates and compares against per-OS baselines (pass `--update-baseline` to refresh). |
| `bun run test:coverage` | Frontend coverage (V8, written under `.temp/testing/coverage/`) + Rust coverage (`cargo llvm-cov --json --summary-only` when available). |
| `bun run test:report` | Aggregates the last run's results into `.temp/testing/report.*` (JSON, HTML, Markdown). Supports `--profile quick` or `--profile windows`. |
| `bun run test:all` | Preflight → unit → integration → native e2e → report. |
| `bun run test:windows` | The full Windows gate: preflight, unit, integration, native e2e, Windows-native (tray + Task Scheduler), installers, visual, release-check, report. Two consecutive green runs satisfy the Windows completion gate. |

## Desktop control interface (for coding agents)

The CLI lets an agent operate the app across separate shell invocations
without writing a spec. Session coordinates persist in
`.temp/testing/desktop/session.json`.

```sh
cd app
bun run desktop launch                          # build first: bun run e2e:build
bun run desktop status --json
bun run desktop click testid:nav-stats
bun run desktop wait testid:view-stats
bun run desktop text testid:view-stats --json
bun run desktop tree --depth 8 --json           # accessibility-style snapshot
bun run desktop shot --out ../.temp/testing/desktop/stats.png
bun run desktop dispatch --request '{"type":"hello"}' --json
bun run desktop resize 500 720
bun run desktop close
```

Selector syntax: CSS as-is, `testid:<data-testid>`, `text:<substring>`.

Lifecycle and observation details:

- `launch` spawns the debug binary with a fresh sandbox data directory
  (`AGENTGAUGE_DATA_DIR`), waits for the embedded WebDriver server
  (`TAURI_WEBDRIVER_PORT`, default 4445), attaches, and waits for the app
  shell to render.
- `logs` shows the app process's captured stdout/stderr; `logs --backend`
  reads the app's rotated log files from the sandbox.
- `dispatch` calls the app's single IPC command through the page and
  **refuses quota-spending requests** (`sendPing`, kickoff writes) unless the
  session was launched with `--quota-writes`. Tests never spend quota.
- `restart` kills and relaunches the app reusing the same data directory
  (restart-persistence checks).
- Release binaries have no embedded WebDriver: drive them with the
  Windows-native helpers (`listAgentGaugeWindows`, `screenshotWindowByTitle`,
  `trayStatus`) and process facts instead.

## Windows-native automation

`app/e2e/lib/windows-native.ts` covers what the WebView cannot see:

- Tray icon discovery in the taskbar and the notification overflow pane
  (UIA3 `Shell_TrayWnd` / `NotifyIconOverflowWindow` walk, matching by name),
  left-click invoke, context-menu dump with screenshot, and menu-item invoke.
- Native window listing for the app process and window screenshots
  (Graphics.CopyFromScreen over the UIA bounding rectangle).
- Task Scheduler operations (`Get-ScheduledTask`, `Export-ScheduledTask`,
  `Register-ScheduledTask`, start/stop/unregister) for test-owned tasks.

All scripts are generated `.ps1` files invoked with `powershell -File` (no
inline `-Command` quoting), parsing JSON from stdout.

## Installer and background-service scenarios

`bun run test:windows` runs, in order:

1. Record production state (installed app version/location,
   `AgentGaugeBackground` task XML, service running state) so anything the
   test disturbs can be restored.
2. NSIS silent install to an **isolated directory** (`/S /D=...`) — never the
   production location — verify exit code, files and version.
3. Launch the installed release exe with a sandboxed `APPDATA` so no real
   user data is read; verify window render via UIA + screenshot.
4. Silent uninstall of the isolated install; verify removal.
5. Restore production service state if the installer/GUI interrupted it.
6. MSI: build verified; silent install attempted — if elevation is denied,
   the outcome is recorded as a blocker (never silently skipped).

The release build ignores `AGENTGAUGE_DATA_DIR` by design (production storage
is not environment-redirectable), so `APPDATA` redirection is the sanctioned
isolation mechanism for release launches.

## Visual regression

`bun run test:visual` boots fixture-driven screens and compares screenshots
against per-OS baselines in `app/e2e/visual/__baselines__/win32/` (macOS
reserves `darwin/`). Baseline changes require explicit review — a silent
baseline refresh is a hidden regression.

## Test isolation rules

- All e2e and desktop-control runs use the `%TEMP%` sandbox data directory;
  the real user profile is never read or written.
- Provider responses are faked at the page-side `dispatch` mock boundary
  (`window.__wdio_mocks__`, installed by `installDispatch` in
  `app/e2e/specs/fixtures.ts`); a real provider CLI is never asked for usage
  in a test.
- Quota-spending IPC (`sendPing`, kickoff enablement) is refused by the
  desktop-control quota guard and never installed on a timer by any test.
- Scheduled-task scenarios use uniquely named test-owned tasks
  (`AgentGaugeBackground-E2E-*`) and remove them afterwards; the production
  task is only ever read (plus backup/restore around installer scenarios).
- Release builds must not expose test interfaces: wdio plugins are compiled
  only into debug builds (`#[cfg(debug_assertions)]`), and `test:windows`
  verifies a release binary has no listener on the WebDriver port.

## Writing tests

- Frontend: colocate under `app/src/__test__/`, follow the existing
  Effect/RTL patterns. `bun run test` is the gate.
- Rust: inline `#[cfg(test)]` modules next to the code; integration tests in
  `app/src-tauri/tests/` need the `testkit` feature.
- e2e: one file per feature under `app/e2e/specs/features/`, registered in
  the single ordered group in `wdio.conf.ts` (a glob would run files as
  racing parallel instances). Read the `tauri-e2e-testing` skill before
  extending the suite. Run only your task's spec:
  `bun run e2e --spec ./e2e/specs/features/<your-feature>.e2e.ts`.
- Windows-native scenarios: extend `windows-native.ts` and the orchestrators
  in `app/scripts/testing/`; assert rendered/observed state, never
  "the command exited 0".

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `port 4445 is already in use` on launch | A previous session still runs | `bun run desktop close`, or pass `--port` |
| `the embedded WebDriver server never became ready` | Binary is a release build (no wdio plugin) or crashed | Rebuild with `bun run e2e:build`; check `logs` |
| Element lookups time out but a screenshot shows the app | The comma-selector trap: several elements share the selector; first match is hidden | Poll each selector separately (`waitFor` does this) |
| WebView2 "no-op" navigation between boots | Same-URL `browser.url()` doesn't remount on Windows | Reload the document (`setTimeout(() => location.reload())`) |
| MSVC `link.exe` not found | Plain PowerShell without the VS environment | Use Developer PowerShell for VS 2022 |
| Slow-machine e2e flakes (timeout cascades) | Parallel load on modest hardware | Rerun the single spec in isolation; classify, don't mask |

## Known limitations

- The full e2e suite is Windows-verified by this initiative; macOS runs are
  the macOS blocker's job ([issue #33](https://github.com/SOUMITRO-SAHA/AgentGauge/issues/33)).
- The macOS WidgetKit extension is outside every webview and cannot be
  exercised from Windows.
- MSI silent install may require elevation; failures are recorded as
  blockers with the installer transcript.
- Windows visual baselines are captured at 1536x864 with this machine's font
  rendering; other displays need their own baselines.

## macOS handoff

The macOS agent continues the same branch and draft PR from its own worktree
(never a second implementation PR). Required there: baseline commands, full
e2e suite, DMG install verification, WidgetKit verification, accessibility
permissions for native UI automation, `darwin/` visual baselines, and the
remaining acceptance criteria in [issue #32](https://github.com/SOUMITRO-SAHA/AgentGauge/issues/32)
and [issue #33](https://github.com/SOUMITRO-SAHA/AgentGauge/issues/33).
