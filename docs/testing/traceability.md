# Feature-to-test traceability matrix

Every implemented feature, the tests that cover it, and the actual execution
status. Statuses: `Pending` (not yet executed), `Passed`, `Failed`, `Blocked`,
`Not Implemented` (roadmap feature with no implementation — outside the
denominator), `Not Applicable` (implemented, but the host cannot exercise it).

Rules:

- An unexecuted test is never `Passed`. Statuses below are updated only from
  recorded runs on this machine.
- `e2e` = the native WebdriverIO suite driving the compiled binary.
  `unit` = Vitest. `rust` = cargo test. `uia` = Windows UI Automation
  (`app/e2e/lib/windows-native.ts`). `inst` = installer scenario
  (`scripts/testing/installer.ts`). `sched` = Task Scheduler scenario.
- Evidence lives under repo-root `.temp/` (git-ignored) and in the issue #32
  thread; the matrix names the artifact.

Windows host: Windows 11 x86_64 (build 26300), MSVC, WebView2 158, Bun 1.4.4,
Rust 1.99.1 (pin 1.97.1 resolves), display 1536x864.

## 1. Application shell and navigation

| ID | Feature | Source | Platforms | Layer | Test identifiers | Status | Evidence |
|---|---|---|---|---|---|---|---|
| SHELL-1 | App shell mounts with sidebar + views | `src/components/shell/app-shell.tsx` | all | e2e | `navigation.e2e.ts`, `dashboard.e2e.ts` | Pending | full-suite run |
| SHELL-2 | Route persistence across relaunch | `app-shell.tsx`, `modules/settings` | all | e2e + rust | `persistence.e2e.ts`; settings store tests | Pending | full-suite run |
| NAV-1 | Sidebar navigation to every view | `shell/navigation.tsx` | all | e2e | `navigation.e2e.ts` | Pending | full-suite run |
| NAV-2 | Narrow-width tab-bar layout (<768px) | `layoutForWidth()` | all | e2e | `navigation.e2e.ts`, `responsive` specs | Pending | full-suite run |
| NAV-3 | Sidebar collapse/expand trigger | `sidebar-trigger`, `nav-expand` | all | e2e | `sidebar-collapse.e2e.ts` | Pending | full-suite run |
| NAV-4 | Keyboard shortcuts ⌘1..⌘5 (⌘6 dev/e2e) | `routeForShortcut()` | all | unit + e2e | `navigation.test.ts`; `dev-test-screen.e2e.ts` | Pending | full-suite run |
| NAV-5 | Dev/e2e-only Test screen gated by build mode | `lib/dev-test-screen.ts` | all | e2e | `dev-test-screen.e2e.ts` | Pending | full-suite run |
| NAV-6 | Last-route clamp for stale values | `isRoute()` | all | unit + e2e | `navigation.test.ts`; `persistence.e2e.ts` | Pending | full-suite run |

## 2. Startup and onboarding

| ID | Feature | Source | Platforms | Layer | Test identifiers | Status | Evidence |
|---|---|---|---|---|---|---|---|
| ONB-1 | First-launch gate shows the flow | `onboarding-flow.tsx`, `modules/onboarding` | all | e2e + rust | `onboarding.e2e.ts`, `onboarding-startup.e2e.ts`; onboarding store tests | Pending | full-suite run |
| ONB-2 | Step sequence welcome→statusCheck→windowRollover→widget→automation→done | `onboarding-flow.tsx` | all | e2e | `onboarding.e2e.ts` | Pending | full-suite run |
| ONB-3 | Skip/finish persists dismissal | `setOnboardingStep` | all | e2e + rust | `onboarding.e2e.ts`; 20 rust tests | Pending | full-suite run |
| ONB-4 | Legacy `onboarding.json` one-time import | `onboarding/mod.rs` | all | e2e + rust | `persistence.e2e.ts` seeding path | Pending | full-suite run |
| ONB-5 | Widget step branches on platform (macOS gallery vs none) | `onboarding-flow.tsx` | all | e2e | `onboarding.e2e.ts` (win32 copy asserted) | Pending | full-suite run |
| ONB-6 | Test screen can replay any step / full flow | `test-view.tsx` | all | e2e | `dev-test-screen.e2e.ts` | Pending | full-suite run |
| ONB-7 | Onboarding replay never sends a prompt | `dev-test-screen` safety note | all | e2e | `dev-test-screen.e2e.ts` (`sendPing` absence asserted) | Pending | full-suite run |
| ONB-8 | Onboarding visual snapshot | `illustrations.tsx` | all | e2e | `onboarding-visual.e2e.ts` | Pending | full-suite run |

## 3. Dashboard / Home

| ID | Feature | Source | Platforms | Layer | Test identifiers | Status | Evidence |
|---|---|---|---|---|---|---|---|
| HOME-1 | Provider status card (installed/version/reason) | `provider-status-card.tsx`, `cli_detection.rs` | all | e2e + unit + rust | `dashboard.e2e.ts`, `cli-detection.e2e.ts`; card tests; 5 rust tests | Pending | full-suite run |
| HOME-2 | Usage snapshot cards: 5-hour + weekly windows, bars, resets | `usage-window-row.tsx`, `shared/domain.rs` | all | e2e + unit + rust | `dashboard.e2e.ts`; window tests; domain tests | Pending | full-suite run |
| HOME-3 | Freshness states live/cached/stale/unavailable with reason | `UsageSnapshot` | all | e2e + unit | `dashboard.e2e.ts` (stale/unavailable), fixtures | Pending | full-suite run |
| HOME-4 | Provider tabs (Codex + connected plans + Antigravity) | `usage-tabs.tsx` | all | e2e + unit | `usage-tabs.e2e.ts`; `usage-tabs.test.tsx` | Pending | full-suite run |
| HOME-5 | Subscriptions-unavailable explicit state | `usage-tabs.tsx` | all | e2e | `usage-tabs.e2e.ts` (`subscriptionsFailing`) | Pending | full-suite run |
| HOME-6 | Loading skeletons for usage and watcher glance | `usage-skeleton`, `home-watcher-loading` | all | e2e + unit | `dashboard.e2e.ts`, `home-loading.test.tsx` | Pending | full-suite run |
| HOME-7 | Manual refresh actions (provider/usage panels) | `refresh-provider`, panel refresh | all | e2e | `dashboard.e2e.ts` | Pending | full-suite run |
| HOME-8 | Reset-time rendering (relative, provider-owned) | `window-reset`, `nowAtom` clock | all | e2e + unit | `dashboard.e2e.ts`; `usage.test.ts` | Pending | full-suite run |

## 4. Provider integrations

| ID | Feature | Source | Platforms | Layer | Test identifiers | Status | Evidence |
|---|---|---|---|---|---|---|---|
| PROV-1 | Codex app-server transport (initialize, rate-limits, turn demux) | `codex/transport.rs`, `protocol.rs` | all | rust | 36 transport+protocol tests; `tests/codex_live.rs` (self-skipping) | Passed | cargo 524 passed (2026-12-12) |
| PROV-2 | Codex executable discovery + `AGENTGAUGE_CODEX_PATH` | `shared/executable.rs` | all | rust + e2e | 18 executable tests; `cli-detection.e2e.ts` | Pending | full-suite run |
| PROV-3 | Codex local rollout analytics | `codex/rollouts.rs` | all | rust + e2e | 18 rust tests; `local-sessions.e2e.ts` | Pending | full-suite run |
| PROV-4 | OpenCode CLI discovery, v2-preferred w/ v1 fallback | `opencode/mod.rs` | all | rust | 18 rust tests (fixtures) | Passed | cargo 524 passed |
| PROV-5 | OpenCode subscription catalog + credential origin (no secrets) | `opencode/mod.rs` | all | rust + e2e | catalog tests; `usage-tabs.e2e.ts` | Pending | full-suite run |
| PROV-6 | Z.AI quota decode (raw key auth, in-200 sign-out detection) | `zai/protocol.rs` | all | rust | 40 rust tests (+3 live `#[ignore]`) | Passed | cargo 524 passed |
| PROV-7 | MiniMax quota decode (bearer, `/v1/token_plan/remains`) | `minimax/protocol.rs` | all | rust | 14 rust tests | Passed | cargo 524 passed |
| PROV-8 | Kimi quota decode (bearer, `/coding/v1/usages`) | `kimi/protocol.rs` | all | rust | 13 rust tests | Passed | cargo 524 passed |
| PROV-9 | Coding-plan shared pipeline (connected-plan decide, unavailable states) | `coding_plan.rs` | all | rust + e2e | 12 rust tests; `usage-tabs.e2e.ts` | Pending | full-suite run |
| PROV-10 | Coding-plan HTTP boundary (timeouts, headers) | `providers/http.rs` | all | rust | covered by provider tests (loopback) | Passed | cargo 524 passed |
| PROV-11 | Antigravity CLI `/usage` quota groups (per-family windows) | `antigravity/usage.rs` | all | rust + e2e | 14 usage tests; `usage-tabs.e2e.ts` antigravity copy | Pending | full-suite run |
| PROV-12 | Antigravity sessions record (sessions/day, no token counts) | `antigravity/sessions.rs` | all | rust + e2e | 11 rust tests; `antigravity-stats.e2e.ts` | Pending | full-suite run |
| PROV-13 | Antigravity never sends (ping/kickoff refuse) | `antigravity/mod.rs` | all | rust | refusals asserted in 11 mod tests | Passed | cargo 524 passed |
| PROV-14 | `AGENTGAUGE_OPENCODE_PATH` / `_ANTIGRAVITY_PATH` overrides | `cli_detection.rs`, `executable.rs` | all | rust | override tests | Passed | cargo 524 passed |
| PROV-15 | Windows `.cmd`/`.bat`/`.ps1` CLI execution | `executable.rs` | win32 | rust | fixture-executable tests (incl. `.cmd` antigravity variant) | Passed | cargo 524 passed |

## 5. Usage and analytics (Stats)

| ID | Feature | Source | Platforms | Layer | Test identifiers | Status | Evidence |
|---|---|---|---|---|---|---|---|
| STAT-1 | All-plans overview rows (per-provider totals) | `stats-view.tsx` | all | e2e + unit | `all-plans.e2e.ts`; `stats-overview.test.tsx` | Pending | full-suite run |
| STAT-2 | Codex account analytics (tokens, streaks, daily buckets) | `readAccountUsage` | all | e2e | `stats.e2e.ts`, `codex-loading.e2e.ts` | Pending | full-suite run |
| STAT-3 | Z.AI analytics (model mix, cache hit-rate, cost trajectory estimate) | `zai/protocol.rs`, `stats-view.tsx` | all | e2e + rust + unit | `model-cost-display.e2e.ts`, `cost-trends.e2e.ts`, `model-mix-cache.e2e.ts`; 40 protocol tests; `stats-analytics.test.ts` | Pending | full-suite run |
| STAT-4 | Local sessions (Codex rollouts + OpenCode session DB) | `rollouts.rs`, `opencode/db.rs` | all | e2e + rust | `local-sessions.e2e.ts`; db tests | Pending | full-suite run |
| STAT-5 | Activity heatmap + busiest day + coverage | `stats-view.tsx` | all | e2e + unit | `heatmap.e2e.ts`; `stats-analytics.test.ts` | Pending | full-suite run |
| STAT-6 | Unpriced-token honesty (never $0 for unpriced) | `pricing` | all | e2e + unit | `model-cost-display.e2e.ts`; `pricing.test.ts` | Pending | full-suite run |
| STAT-7 | Removable-volume consent gate + grant write-through | `volume-access-gate.tsx`, `permissions/mod.rs` | all | e2e + unit + rust | `volume-access-gate.e2e.ts`; gate tests; 8 rust tests | Pending | full-suite run |
| STAT-8 | Antigravity activity card (quota windows + sessions) | `stats-view.tsx` | all | e2e | `antigravity-stats.e2e.ts` | Pending | full-suite run |
| STAT-9 | Stats responsive layout | `stats-view.tsx` | all | e2e | `stats/responsive.e2e.ts` | Pending | full-suite run |

## 6. Automation monitors and kickoff

| ID | Feature | Source | Platforms | Layer | Test identifiers | Status | Evidence |
|---|---|---|---|---|---|---|---|
| AUTO-1 | Per-sub rollover monitors (start/stop, persisted) | `automation/mod.rs`, `store.rs` | all | rust + e2e | 25 rust tests; `automation.e2e.ts` | Pending | full-suite run |
| AUTO-2 | Rollover detection via `resetsAt` comparison (never manufactured) | `automation/mod.rs` | all | rust + e2e | candidate_reset tests; `automation.e2e.ts` rollover copy | Pending | full-suite run |
| AUTO-3 | Antigravity monitor-only (never sends) | `commands.rs` (`ensure_kickoff_supported`) | all | rust + e2e | `automation-antigravity.e2e.ts` | Pending | full-suite run |
| KICK-1 | Opt-in enable/disable per connection (quota-guarded) | `kickoff/mod.rs`, `commands.rs` | all | rust + e2e | 27 rust tests; `kickoff.e2e.ts` | Pending | full-suite run |
| KICK-2 | Model selection locked-while-running + effort reset | `kickoff/mod.rs` | all | rust + e2e | kickoff state tests; `kickoff.e2e.ts` | Pending | full-suite run |
| KICK-3 | Schedule follows reported `resetsAt` (+1min), duplicate prevention | `kickoff/worker.rs`, `file_lock.rs` | all | rust | worker tests | Passed | cargo 524 passed |
| KICK-4 | Headless `kickoff-worker` tick (no UI) | `lib.rs` `run_kickoff_worker` | all | rust | worker tests | Passed | cargo 524 passed |
| KICK-5 | GUI ticker skip while resident service runs | `gui_ticker_may_tick_now` | all | rust | 2 lib tests | Passed | cargo 524 passed |
| AUTO-4 | `sendPing` spends quota only on explicit action | `ipc.ts`, `codex/mod.rs` | all | e2e | dev-test screen asserts no `sendPing` calls | Pending | full-suite run |

## 7. Process insights

| ID | Feature | Source | Platforms | Layer | Test identifiers | Status | Evidence |
|---|---|---|---|---|---|---|---|
| PROC-1 | Read-only process discovery (memory, CPU share, status) | `process_insights/mod.rs` | all | rust + e2e | 48 rust tests; `process.e2e.ts` | Pending | full-suite run |
| PROC-2 | Listening TCP ports (netstat on Windows; stdio = none) | `process_insights` win path | all | rust + e2e | port tests; `cpu-ports.e2e.ts` | Pending | full-suite run |
| PROC-3 | Storage footprint + breakdown + external rows | `process_insights` | all | rust + e2e | storage tests; `storage-service.e2e.ts` | Pending | full-suite run |
| PROC-4 | Absent-dir / unreadable explicit states (never zero) | `process_insights` | all | e2e | `freshness-error.e2e.ts` | Pending | full-suite run |
| PROC-5 | OpenCode self-recorded service row | `process_insights` | all | e2e | `storage-service.e2e.ts` | Pending | full-suite run |
| PROC-6 | Process screen responsive + loading skeleton | `process-view.tsx` | all | e2e | `process/responsive.e2e.ts`, `process-loading.test.tsx` | Pending | full-suite run |

## 8. Settings, about, updates

| ID | Feature | Source | Platforms | Layer | Test identifiers | Status | Evidence |
|---|---|---|---|---|---|---|---|
| SET-1 | About panel: version, OS facts, diagnostics | `about-panel.tsx`, `about/mod.rs` | all | e2e + rust + unit | `settings.e2e.ts`; 9 rust tests; `settings-panels.test.tsx` | Pending | full-suite run |
| SET-2 | Outbound links allowlist (`openLink`) | `about/mod.rs` | all | rust + e2e | allowlist tests; `settings.e2e.ts` feedback links | Pending | full-suite run |
| SET-3 | Feedback + support panels | `feedback-panel.tsx` | all | e2e | `settings.e2e.ts` | Pending | full-suite run |
| SET-4 | Widget setup guide states (unsupported on Windows) | `system-widget-guide.tsx`, `widget/mod.rs` | all | e2e + rust + unit | `widget-setup.e2e.ts`, `widget.e2e.ts`; 41 rust tests; guide tests | Pending | full-suite run |
| SET-5 | Update check fixture path (e2e mode only) | `app-update.ts` | all | e2e + unit | `updates.e2e.ts`; `app-update.test.ts` | Pending | full-suite run |
| SET-6 | Updater disabled off macOS (`!PROD || !isMacOS`) | `app-update.ts` | win32 | unit | `app-update.test.ts` | Pending | vitest run |

## 9. Widget snapshot (macOS surface, Windows facts)

| ID | Feature | Source | Platforms | Layer | Test identifiers | Status | Evidence |
|---|---|---|---|---|---|---|---|
| WID-1 | Snapshot publish from usage reads | `widget/mod.rs`, `commands.rs` | all | rust | snapshot tests | Passed | cargo 524 passed |
| WID-2 | `SystemWidgetStatus` reports unsupported on Windows with macOS reason | `widget/mod.rs` | win32 | e2e + rust | `windows-platform.e2e.ts`; status tests | Pending | full-suite run |
| WID-3 | Placement/refresh file protocol (dev-suffixed debug files) | `widget/placement.rs`, `refresh.rs` | all | rust | 41 widget tests | Passed | cargo 524 passed |
| WID-4 | WidgetKit extension rendering | `src-tauri/widget/` | darwin | manual | outside webview; macOS blocker #33 | Blocked | blocker #33 |

## 10. Windows-specific

| ID | Feature | Source | Platforms | Layer | Test identifiers | Status | Evidence |
|---|---|---|---|---|---|---|---|
| WIN-1 | Platform chrome marker (`body[data-platform]`) | `usePlatformChrome` | win32 | e2e | `windows-platform.e2e.ts` | Pending | full-suite run |
| WIN-2 | `appInfo` names Windows + diagnostics | `about/mod.rs` | win32 | e2e | `windows-platform.e2e.ts` | Pending | full-suite run |
| WIN-3 | NSIS window config (opaque, no sidebar effect) | `tauri.windows.conf.json` | win32 | inst | `installer.ts` window transparency check | Pending | installer run |
| WIN-4 | Tray icon + tooltip (≤127 chars, readings only) | `tray_widget/mod.rs` | win32 | uia + rust | `tray` uia scenario; 6 formatting tests | Blocked | this session has no taskbar (Shell_TrayWnd absent — window-station enumeration + desktop screenshot in `.temp/testing/native-windows/`); scenario implemented, runs wherever a taskbar exists |
| WIN-5 | Tray menu items (provider lines, Open, Quit) | `tray_widget/mod.rs` | win32 | uia | `tray` menu dump + invoke scenario | Blocked | same environment blocker as WIN-4 |
| WIN-6 | Tray left-click opens window | `tray_widget/mod.rs` | win32 | uia | leftclick → window visible | Blocked | same environment blocker as WIN-4 |
| WIN-7 | Tray 60s refresh timer rebuilds readings | `tray_widget/mod.rs` | win32 | uia | tooltip re-read after interval | Blocked | same environment blocker as WIN-4 |
| WIN-8 | `AgentGaugeBackground` ONLOGON registration (Register-ScheduledTask) | `background/agent.rs` | win32 | sched | `scheduler.ts` test-owned task lifecycle | Pending | sched run |
| WIN-9 | Service single-instance mutex | `background/mod.rs` | win32 | sched | second `background-service` exits (mutex) | Pending | sched run |
| WIN-10 | GUI delegates to service only when installed AND running | `windows_should_delegate` | win32 | rust + sched | delegation truth table; live probe | Pending | sched run |
| WIN-11 | NSIS silent install → isolated dir → files+version verified | NSIS bundle | win32 | inst | `installer.ts` nsis scenario | Passed | 2026-12-12 run4: isolated Unicode+space dir, exe 0.3.0, uninstaller present; requires verbatim `/D=` args |
| WIN-12 | Installed release exe launches with sandboxed APPDATA, renders UI | release binary | win32 | inst + uia | `installer.ts` launch → window + 1218x947 screenshot | Passed | run4: window seen via UIA; APPDATA-only redirection (HOME/USERPROFILE redirection panics tauri-plugin-http — recorded) |
| WIN-13 | NSIS uninstall (isolated install) removes files | NSIS uninstaller | win32 | inst | `installer.ts` uninstall check | Passed | run4 |
| WIN-14 | MSI build + install | WiX bundle | win32 | inst | `installer.ts` msi scenario | Blocked | MSI build verified (5.93 MiB); silent isolated install impossible on this machine — the MSI resolves INSTALLDIR via AppSearch on the existing `InstallDir` registry value, overriding command-line properties, which would install over the production location; the scenario detects this and refuses to run it (requires a machine without a prior install or an elevated context) |
| WIN-15 | WebView2 runtime present (downloadBootstrapper would install) | environment | win32 | preflight | `test:preflight` webview2 check | Passed | preflight 2026-12-12 |
| WIN-16 | Unicode/space paths in data dir | release build | win32 | inst | sandbox dir with unicode+spaces | Passed | run4: isolated dir `isolated install AgentGauge-Ω` used for install/launch/uninstall |
| WIN-17 | Release build ships no test interfaces (no wdio plugin, no port 4445) | `lib.rs` cfg(debug_assertions) | all | release-check | release binary probe (port + strings) | Passed | 4/4: three test-only strings absent; WebDriver port silent with the env var set while the binary runs |

## 11. Isolation and safety

| ID | Feature | Source | Platforms | Layer | Test identifiers | Status | Evidence |
|---|---|---|---|---|---|---|---|
| ISO-1 | `AGENTGAUGE_DATA_DIR` sandbox (debug builds) | `lib.rs` `resolve_data_dir` | all | e2e + rust | wdio.conf + desktop-session launch; rust tests | Passed | cargo 524 passed; CLI sessions use fresh sandboxes |
| ISO-2 | Release ignores `AGENTGAUGE_DATA_DIR` (prod not redirectable) | `resolve_data_dir` cfg gate | all | release-check | release binary data-dir probe | Passed | release-check 4/4: `AGENTGAUGE_DATA_DIR` string absent from the release binary |
| ISO-3 | Tests never touch live providers (mock boundary) | `fixtures.ts` `__wdio_mocks__` | all | e2e | all specs (capabilities self-test) | Pending | full-suite run |
| ISO-4 | Desktop-control quota guard refuses `sendPing`/kickoff writes | `desktop-session.ts` | all | unit | quota-guard unit test | Pending | vitest run |
| ISO-5 | Fixture CLI substitutes for provider CLIs | fixture `.cmd` scripts | win32 | rust + inst | executable fixture tests; installer env | Passed | cargo 524 passed; tray fixture `agy-e2e-fixture.cmd` drove synthetic readings |
| ISO-6 | Kickoff never sends without opt-in (fresh sandbox = off) | `kickoff/mod.rs` | all | rust | default-state tests | Passed | cargo 524 passed |

## 12. Harness itself

| ID | Feature | Source | Platforms | Layer | Test identifiers | Status | Evidence |
|---|---|---|---|---|---|---|---|
| HAR-1 | Harness self-test (screenshots, bridge, mocking, windows) | `capabilities.e2e.ts` | all | e2e | the file | Pending | full-suite run |
| HAR-2 | Selector/a11y audit spec | `audit.e2e.ts` | all | e2e | the file | Pending | full-suite run |
| HAR-3 | Desktop-control CLI lifecycle | `desktop-session.ts`, `bin/agentgauge-desktop.ts` | all | manual-scripted | launch→wait→query→click→shot→dispatch→close | Passed | live run 2026-12-12: launch → onboarding skip → navigate → 117 KB screenshot → dispatch(hello) → close |
| HAR-4 | Preflight environment validation | `scripts/testing/preflight.ts` | all | script | `test:preflight` | Passed | 14/14 checks 2026-12-12 |
| HAR-5 | Installers (NSIS isolated + MSI honest-block) | `scripts/testing/installer.ts` | win32 | inst | 13-step scenario | Passed (MSI blocked) | run4 2026-12-12: 12 PASS; MSI blocked by AppSearch INSTALLDIR resolution (see WIN-14) |
| HAR-6 | Task Scheduler lifecycle (test-owned task) | `scripts/testing/scheduler.ts` | win32 | sched | 6-step scenario | Passed | 2026-12-12: 6/6 |
| HAR-7 | Release-build isolation | `scripts/testing/release-check.ts` | all | release-check | 4 checks | Passed | 2026-12-12: 4/4 with the binary running |

## Coverage summary (live-updated)

| Metric | Value | Source |
|---|---|---|
| Rust unit/integration tests | 524 passed, 8 ignored (live probes), 0 failed | `cargo test --features testkit --lib` 2026-12-12 |
| Frontend unit/component tests | pending run | `bun run test` |
| Full e2e suite | pending run | `bun run e2e` |
| Implemented features inventoried | 96 | this file |
| Features with at least one automated layer | pending | this file |
| Explicitly not implemented (excluded from denominator) | Pi, Claude Code, Kilo Code, multi-account, Linux background service, Windows desktop widget, macOS tray | PRD §4.2 |

Known limitations on this host (recorded honestly):

- The full e2e suite has never been run on Windows before this initiative;
  the first run may surface environment flakes, which will be triaged and
  classified, not masked.
- MSI verification may require elevation (UAC); if denied, the NSIS path is
  fully verified and the MSI gap is recorded as a blocker, not skipped
  silently.
- The macOS WidgetKit extension cannot be exercised from Windows (blocker
  #33).
