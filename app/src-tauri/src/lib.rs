// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
//!
//! Composition root. Owns plugin registration, managed-state construction and
//! the command list — and nothing else. Every behaviour lives in a module under
//! `src/modules/**`; introducing a module means adding its `mod` line here and
//! naming its commands in `generate_handler!`, which is the only edit this file
//! should ever need.

mod modules;
mod shared;

use std::sync::Arc;

use agentgauge_core::Backend;
use tauri::Manager;

use modules::automation::AutomationRunner;
use modules::automation::AutomationStore;
use modules::commands::AppState;
use modules::kickoff::KickoffStore;
use modules::onboarding::OnboardingStore;
use modules::permissions::VolumeAccessStore;
use modules::providers::ProviderRegistry;
use modules::settings::SettingsStore;
use modules::widget::process_widget_refresh;
use modules::widget::SnapshotStore;
use shared::database::Database;

/// Surfaces for the integration tests in `tests/`.
///
/// The transport and the decoders are private to their modules by design, so
/// this re-exports exactly what an out-of-line test needs — and nothing that a
/// production caller should reach for.
#[cfg(any(test, feature = "testkit"))]
pub mod testkit {
    pub use crate::modules::providers::codex::protocol::decode_rate_limits;
    pub use crate::modules::providers::codex::transport::AppServer;
    pub use crate::shared::domain::ProviderKind;
}

/// Where the durable stores live.
///
/// Defaults to the OS application-data directory for the app's identifier.
/// A debug build honours `AGENTGAUGE_DATA_DIR` instead, which gives the e2e
/// suite a disposable sandbox: the harness seeds and resets that directory
/// freely, and the user's real profile is never touched by a test run.
/// Release builds ignore the variable — production storage is never
/// redirectable by the environment.
fn resolve_data_dir(app: &tauri::App) -> Option<std::path::PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(dir) = std::env::var_os("AGENTGAUGE_DATA_DIR") {
        if !dir.is_empty() {
            return Some(std::path::PathBuf::from(dir));
        }
    }

    app.path().app_data_dir().ok()
}

fn is_service_running() -> bool {
    modules::background::is_service_running()
}

/// Whether the GUI process itself must tick opted-in kickoffs: only when
/// no external service owns the schedule and a schedule store exists.
/// With an external service, its loop owns the tick and a second ticker
/// in the GUI could double-fire a due kickoff.
fn gui_kickoff_ticker_enabled(external_service: bool, kickoff_available: bool) -> bool {
    !external_service && kickoff_available
}

/// Whether one GUI ticker round may tick. Rechecked every round because
/// a service can appear after startup (a slow first start, or Task
/// Scheduler restarting a crashed one): while it runs, the service owns
/// the tick and the GUI round skips rather than racing it. The schedule
/// lock in `worker::tick` remains the correctness backstop for the
/// check-to-send window.
fn gui_ticker_may_tick_now(service_running: bool) -> bool {
    !service_running
}

/// Starts the file logger for a headless terminal process, mirroring the
/// other headless modes.
fn init_headless_logging() {
    if let Some(home) = shared::app_support::home_directory() {
        if let Some(dir) = shared::logging::app_log_dir_from_home(home.as_os_str()) {
            let _ = shared::logging::init(Arc::new(shared::clock::SystemClock), dir);
        }
    }
}

/// The terminal client's backend: the shared capability handler against a
/// headless [`AppState`], behind the core crate's [`Backend`] seam.
struct HeadlessBackend(Arc<AppState>);

impl Backend for HeadlessBackend {
    fn call(
        &self,
        request: &agentgauge_core::protocol::AppRequest,
    ) -> Result<agentgauge_core::protocol::AppResponse, agentgauge_core::error::Error> {
        let opener: Arc<modules::commands::LinkOpener> =
            Arc::new(modules::about::open_link_headless);
        match modules::commands::handle(request.clone(), &self.0, &*opener)? {
            agentgauge_core::protocol::AppResponse::Failure { error } => Err(error),
            response => Ok(response),
        }
    }
}

/// The directory holding the shared `agentgauge.db` for a headless process.
///
/// Mirrors [`resolve_data_dir`]'s rule without a Tauri runtime: a debug
/// build honours `AGENTGAUGE_DATA_DIR` (the test sandbox), otherwise the OS
/// application-data directory composed from the home directory.
fn headless_database_dir() -> Option<std::path::PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(dir) = std::env::var_os("AGENTGAUGE_DATA_DIR") {
        if !dir.is_empty() {
            return Some(std::path::PathBuf::from(dir));
        }
    }
    let home = shared::app_support::home_directory()?;
    Some(shared::app_support::app_data_dir_from_home(&home))
}

/// Builds the headless [`AppState`] the terminal client runs against: the
/// same assembly the GUI setup performs, degrading to an in-memory database
/// the same way rather than refusing to start.
fn build_headless_state() -> Option<Arc<AppState>> {
    let registry = Arc::new(ProviderRegistry::new());
    let widget_snapshots = SnapshotStore::from_env();
    let kickoff_shared = KickoffStore::from_env().map(Arc::new);
    let data_dir = headless_database_dir();

    let database = match data_dir
        .as_deref()
        .map(|dir| Database::open(&dir.join("agentgauge.db")))
    {
        Some(Ok(db)) => Arc::new(db),
        other => {
            if let Some(Err(error)) = other {
                log::warn!(
                    "terminal: falling back to in-memory storage: {}",
                    error.message
                );
            }
            Arc::new(Database::open_in_memory().expect("an in-memory database"))
        }
    };

    let onboarding = OnboardingStore::new(Arc::clone(&database))
        .with_legacy(data_dir.clone().map(|dir| dir.join("onboarding.json")));
    let settings = SettingsStore::new(Arc::clone(&database))
        .with_legacy(data_dir.clone().map(|dir| dir.join("settings.json")));
    let volume_access = VolumeAccessStore::new(Arc::clone(&database));

    let automation = {
        let store = AutomationStore::new(Arc::clone(&database))
            .with_legacy(data_dir.clone().map(|dir| dir.join("automation.json")));
        let mut runner = AutomationRunner::new(Arc::clone(&registry)).with_store(store);
        if modules::background::agent::external_service_available() {
            runner = runner.with_external_service();
        }
        if let Some(kickoff) = kickoff_shared.clone() {
            runner = runner.with_on_reading(Arc::new(move |kind, resets_at| {
                if let Some(secs) = resets_at {
                    let now = shared::clock::Clock::now_ms(&shared::clock::SystemClock);
                    let _ = kickoff.update(kind, |mut sub| {
                        sub.apply_reset(secs, now);
                        sub
                    });
                }
            }));
        }
        let runner = Arc::new(runner);
        runner.resume_persisted();
        runner
    };

    Some(Arc::new(AppState {
        registry,
        automation,
        onboarding,
        widget_snapshots,
        settings,
        volume_access,
        kickoff: kickoff_shared,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
    }))
}

fn build_backend() -> Option<Arc<dyn Backend>> {
    build_headless_state().map(|state| Arc::new(HeadlessBackend(state)) as Arc<dyn Backend>)
}

/// Entry point for the `agentgauge-cli` console carrier binary: the same
/// terminal dispatch the desktop binary runs for its subcommands, without
/// the GUI subsystem restriction.
pub fn run_cli_entry() -> i32 {
    init_headless_logging();
    agentgauge_terminal_client::run_from_args(std::env::args().skip(1).collect(), &|| {
        build_backend()
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if std::env::args().nth(1).as_deref() == Some("background-service") {
        if let Some(home) = shared::app_support::home_directory() {
            if let Some(dir) = shared::logging::app_log_dir_from_home(home.as_os_str()) {
                let _ = shared::logging::init(Arc::new(shared::clock::SystemClock), dir);
            }
        }
        std::process::exit(run_background_service());
    }
    // The terminal client and CLI (`agentgauge status`, `agentgauge tui`, …):
    // the same protocol, state and persistence as the GUI, with no window,
    // decided before anything Tauri for the same reason as the other
    // headless modes. Bare invocation claims nothing and opens the GUI.
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if agentgauge_terminal_client::is_terminal_invocation(&argv) {
        init_headless_logging();
        std::process::exit(agentgauge_terminal_client::run_from_args(argv, &|| {
            build_backend()
        }));
    }
    // The headless kickoff worker: the system scheduler starts this same
    // binary with the `kickoff-worker` argument once a minute, with no app
    // window, no Tauri runtime, and no renderer. It must be decided before
    // anything Tauri is built — a worker tick must never open the UI.
    if std::env::args().nth(1).as_deref() == Some("kickoff-worker") {
        if modules::background::agent::is_installed() && is_service_running() {
            return;
        }
        if let Some(home) = shared::app_support::home_directory() {
            if let Some(dir) = shared::logging::app_log_dir_from_home(home.as_os_str()) {
                let _ = shared::logging::init(Arc::new(shared::clock::SystemClock), dir);
            }
        }
        std::process::exit(run_kickoff_worker(&ProviderRegistry::new()));
    }
    if std::env::args().nth(1).as_deref() == Some("widget-refresh-worker") {
        if modules::background::agent::is_installed() && is_service_running() {
            return;
        }
        if let Some(home) = shared::app_support::home_directory() {
            if let Some(dir) = shared::logging::app_log_dir_from_home(home.as_os_str()) {
                let _ = shared::logging::init(Arc::new(shared::clock::SystemClock), dir);
            }
        }
        std::process::exit(process_widget_refresh(&ProviderRegistry::new()));
    }

    // Built once here and shared: the watcher and the command dispatcher must
    // see the same provider instances, or a poll and a manual read could each
    // spawn their own app-server process.
    let registry = Arc::new(ProviderRegistry::new());
    // Where the macOS system widget reads its snapshot from. `None` only when
    // there is no home directory, in which case the widget has nowhere to read
    // either and the setup guide says so.
    let widget_snapshots = SnapshotStore::from_env();
    // The kickoff schedule lives beside the widget snapshot: the headless
    // worker reads the same file without this app running. Shared with the
    // automation reading hook, which folds fresh reset times in.
    let kickoff_shared = KickoffStore::from_env().map(Arc::new);

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            // Where every durable store lives: the app-data directory,
            // resolved once here and handed to the modules that own
            // persistence. No module reaches for a global. Debug builds may
            // redirect it (the e2e harness runs against a sandbox so a test
            // run can never touch the real profile); release builds ignore
            // the variable.
            let data_dir = resolve_data_dir(app);

            if let Some(dir) = data_dir.as_deref() {
                let _ =
                    shared::logging::init(Arc::new(shared::clock::SystemClock), dir.join("logs"));
            }

            if let Ok(executable) = std::env::current_exe() {
                if let Err(error) = modules::background::agent::install(&executable) {
                    log::warn!("background service registration failed: {}", error.message);
                }
            }

            // One database behind every persisted store. Without a usable
            // data directory the app degrades to an in-memory database — it
            // still runs; persistence simply does not outlive the process,
            // the same contract the old throwaway-directory fallback kept.
            let database = match data_dir
                .as_deref()
                .map(|dir| Database::open(&dir.join("agentgauge.db")))
            {
                Some(Ok(db)) => Arc::new(db),
                other => {
                    if let Some(Err(error)) = other {
                        log::warn!("falling back to in-memory storage: {}", error.message);
                    }
                    Arc::new(Database::open_in_memory().expect("an in-memory database"))
                }
            };

            // Each store imports its pre-database file exactly once, so an
            // upgraded install keeps its progress: a user who already finished
            // onboarding must never see the flow restart.
            let onboarding = OnboardingStore::new(Arc::clone(&database))
                .with_legacy(data_dir.clone().map(|dir| dir.join("onboarding.json")));
            let settings = SettingsStore::new(Arc::clone(&database))
                .with_legacy(data_dir.clone().map(|dir| dir.join("settings.json")));
            let volume_access = VolumeAccessStore::new(Arc::clone(&database));

            // The automation runner owns its persisted per-sub choices: the
            // same durability rule as preferences, and the same fallback.
            let automation = {
                let store = AutomationStore::new(Arc::clone(&database))
                    .with_legacy(data_dir.clone().map(|dir| dir.join("automation.json")));
                let mut runner = AutomationRunner::new(Arc::clone(&registry)).with_store(store);
                let external_service = modules::background::agent::external_service_available();
                if external_service {
                    runner = runner.with_external_service();
                }
                // Every monitor reading also feeds the kickoff schedule, so
                // its worker stays on the freshest window boundary without
                // polling providers itself.
                if let Some(kickoff) = kickoff_shared.clone() {
                    runner = runner.with_on_reading(Arc::new(move |kind, resets_at| {
                        if let Some(secs) = resets_at {
                            let now = crate::shared::clock::Clock::now_ms(
                                &crate::shared::clock::SystemClock,
                            );
                            let _ = kickoff.update(kind, |mut sub| {
                                sub.apply_reset(secs, now);
                                sub
                            });
                        }
                    }));
                }
                // The persisted choices run again before the first frame
                // renders. In external-service mode this is a no-op: the
                // resident service owns the polling threads.
                let runner = Arc::new(runner);
                runner.resume_persisted();
                if gui_kickoff_ticker_enabled(external_service, kickoff_shared.is_some()) {
                    if let Some(kickoff) = kickoff_shared.clone() {
                        let tick_registry = Arc::clone(&registry);
                        let _ = std::thread::Builder::new()
                            .name("agentgauge-gui-kickoff".to_string())
                            .spawn(move || loop {
                                if gui_ticker_may_tick_now(is_service_running()) {
                                    let now = crate::shared::clock::Clock::now_ms(
                                        &crate::shared::clock::SystemClock,
                                    );
                                    let kick = |kind: crate::shared::domain::ProviderKind,
                                                prompt: &str,
                                                model: Option<&str>,
                                                effort: Option<&str>| {
                                        tick_registry.kickoff(kind, prompt, model, effort)
                                    };
                                    if let Err(error) =
                                        modules::kickoff::worker::tick(&kickoff, now, &kick)
                                    {
                                        log::error!("GUI kickoff tick failed: {}", error.message);
                                    }
                                }
                                std::thread::sleep(std::time::Duration::from_secs(30));
                            });
                    }
                }
                runner
            };

            #[cfg(windows)]
            if let Err(error) = modules::tray_widget::install(app.handle(), Arc::clone(&registry)) {
                log::warn!("tray widget registration failed: {error}");
            }

            // Behind an `Arc` because a dispatch runs its blocking read on
            // another thread: the command hands that read an owned handle
            // rather than a borrow, so nothing is held across the boundary.
            app.manage(Arc::new(AppState {
                registry,
                automation,
                onboarding,
                widget_snapshots,
                settings,
                volume_access,
                kickoff: kickoff_shared,
                app_version: app.package_info().version.to_string(),
            }));

            Ok(())
        })
        // One command implements the whole request/response protocol defined in
        // `shared::protocol`, so this list never grows per feature.
        .invoke_handler(tauri::generate_handler![modules::commands::dispatch]);

    // E2E testing plugins. Debug builds only, so they never ship in release.
    #[cfg(debug_assertions)]
    let builder = builder
        .plugin(tauri_plugin_wdio::init())
        .plugin(tauri_plugin_wdio_webdriver::init());

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    // The Dock tile is only ours to set once the run loop is up. Setting it
    // during `setup` is too early — macOS builds the tile when the app becomes
    // ready and overwrites anything set before that.
    app.run(|handle, event| match event {
        tauri::RunEvent::Ready => {
            #[cfg(all(target_os = "macos", debug_assertions))]
            modules::app_icon::install();
        }
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::CloseRequested { .. },
            ..
        } if label == "main" => handle.exit(0),
        _ => {}
    });
}

/// One headless kickoff tick, from the system scheduler.
///
/// Exit code 0 covers every tick that did its job — including "nothing was
/// due" and "a provider refused this attempt", both of which are recorded in
/// the schedule file for the UI to show. Only a tick that could not do its
/// job at all (unreadable schedule) exits non-zero, so launchd's own logging
/// stays meaningful.
fn run_kickoff_worker(registry: &ProviderRegistry) -> i32 {
    let Some(store) = KickoffStore::from_env() else {
        log::warn!("no home directory; the kickoff worker cannot run.");
        return 0;
    };

    let now = crate::shared::clock::Clock::now_ms(&crate::shared::clock::SystemClock);
    let kick = |kind: crate::shared::domain::ProviderKind,
                prompt: &str,
                model: Option<&str>,
                effort: Option<&str>| {
        log::info!(
            "kickoff: sending to {kind:?} model={} effort={}",
            model.unwrap_or("default"),
            effort.unwrap_or("none"),
        );
        let result = registry.kickoff(kind, prompt, model, effort);
        match &result {
            Ok(outcome) if outcome.accepted => {
                log::info!(
                    "kickoff: {kind:?} accepted, reply={:?}",
                    outcome.reply.chars().take(80).collect::<String>(),
                );
            }
            Ok(outcome) => {
                log::warn!(
                    "kickoff: {kind:?} refused: {}",
                    outcome.reason.as_deref().unwrap_or("unknown"),
                );
            }
            Err(error) => {
                log::error!("kickoff: {kind:?} error: {}", error.message);
            }
        }
        result
    };

    match modules::kickoff::worker::tick(&store, now, &kick) {
        Ok(fired) => {
            if fired > 0 {
                log::info!("kickoff worker completed, fired {fired} attempt(s).");
            }
            0
        }
        Err(error) => {
            log::error!("kickoff worker failed: {}", error.message);
            1
        }
    }
}

/// The directory holding the shared `agentgauge.db` for a headless process.
///
/// The GUI opens its database in Tauri's `app_data_dir`; the background
/// service must open the same file or it polls a database whose automation
/// choices were never the ones the user made. Composed from the environment
/// because a headless worker has no Tauri runtime to ask. Debug builds
/// honour the same `AGENTGAUGE_DATA_DIR` sandbox as the GUI.
fn background_database_dir() -> Option<std::path::PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(dir) = std::env::var_os("AGENTGAUGE_DATA_DIR") {
        if !dir.is_empty() {
            return Some(std::path::PathBuf::from(dir));
        }
    }
    let home = shared::app_support::home_directory()?;
    Some(shared::app_support::app_data_dir_from_home(&home))
}

fn run_background_service() -> i32 {
    let Some(_lock) = modules::background::claim_service() else {
        return 0;
    };

    {
        let registry = Arc::new(ProviderRegistry::new());
        let kickoff = KickoffStore::from_env().map(Arc::new);
        let automation = background_database_dir()
            .and_then(|dir| {
                Database::open(&dir.join("agentgauge.db"))
                    .ok()
                    .map(|db| (dir, db))
            })
            .map(|(dir, db)| {
                let mut runner = AutomationRunner::new(Arc::clone(&registry)).with_store(
                    AutomationStore::new(Arc::new(db))
                        .with_legacy(Some(dir.join("automation.json"))),
                );
                if let Some(schedule) = kickoff.clone() {
                    runner = runner.with_on_reading(Arc::new(move |kind, resets_at| {
                        if let Some(secs) = resets_at {
                            let now = crate::shared::clock::Clock::now_ms(
                                &crate::shared::clock::SystemClock,
                            );
                            let _ = schedule.update(kind, |mut sub| {
                                sub.apply_reset(secs, now);
                                sub
                            });
                        }
                    }));
                }
                runner
            });
        let mut widget_backoff = false;
        let mut next_tick = std::time::Instant::now();
        loop {
            if !widget_backoff {
                let code = process_widget_refresh(&registry);
                if code != 0 {
                    log::warn!("widget refresh returned {code}; backing off until next tick");
                    widget_backoff = true;
                }
            }
            if std::time::Instant::now() >= next_tick {
                widget_backoff = false;
                if let Some(runner) = &automation {
                    runner.poll_enabled_due();
                }
                if let Some(schedule) = &kickoff {
                    let now =
                        crate::shared::clock::Clock::now_ms(&crate::shared::clock::SystemClock);
                    let kick = |kind: crate::shared::domain::ProviderKind,
                                prompt: &str,
                                model: Option<&str>,
                                effort: Option<&str>| {
                        registry.kickoff(kind, prompt, model, effort)
                    };
                    if let Err(error) = modules::kickoff::worker::tick(schedule, now, &kick) {
                        log::error!("background kickoff tick failed: {}", error.message);
                    }
                }
                next_tick = std::time::Instant::now() + std::time::Duration::from_secs(30);
            }
            std::thread::sleep(std::time::Duration::from_millis(400));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{gui_kickoff_ticker_enabled, gui_ticker_may_tick_now};

    #[test]
    fn the_gui_kickoff_ticker_runs_only_without_an_external_service() {
        assert!(gui_kickoff_ticker_enabled(false, true));
        assert!(!gui_kickoff_ticker_enabled(true, true));
        assert!(!gui_kickoff_ticker_enabled(false, false));
        assert!(!gui_kickoff_ticker_enabled(true, false));
    }

    #[test]
    fn a_gui_ticker_round_skips_while_a_service_is_running() {
        assert!(gui_ticker_may_tick_now(false));
        assert!(!gui_ticker_may_tick_now(true));
    }
}
