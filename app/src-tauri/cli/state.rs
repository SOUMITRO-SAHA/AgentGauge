//! Headless application state for the terminal client.
//!
//! Builds the same [`AppState`] the GUI assembles in `lib.rs` — one database
//! behind every store, legacy file imports exactly once, external-service
//! delegation for the automation runner, and the reset-time hook into the
//! kickoff schedule — without a Tauri runtime. The CLI and the TUI both run
//! their commands against this state in-process; there is no daemon.

use std::sync::Arc;

use crate::modules::automation::{AutomationRunner, AutomationStore};
use crate::modules::commands::AppState;
use crate::modules::kickoff::KickoffStore;
use crate::modules::onboarding::OnboardingStore;
use crate::modules::permissions::VolumeAccessStore;
use crate::modules::providers::ProviderRegistry;
use crate::modules::settings::SettingsStore;
use crate::modules::widget::SnapshotStore;
use crate::shared::database::Database;

/// The directory holding the shared `agentgauge.db` for a headless process.
///
/// Mirrors `lib.rs`'s rule: a debug build honours `AGENTGAUGE_DATA_DIR`
/// (the test sandbox), otherwise the OS application-data directory composed
/// from the home directory, because a headless process has no Tauri runtime
/// to ask.
pub fn headless_database_dir() -> Option<std::path::PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(dir) = std::env::var_os("AGENTGAUGE_DATA_DIR") {
        if !dir.is_empty() {
            return Some(std::path::PathBuf::from(dir));
        }
    }
    let home = crate::shared::app_support::home_directory()?;
    Some(crate::shared::app_support::app_data_dir_from_home(&home))
}

/// Builds the headless [`AppState`], degrading to an in-memory database the
/// same way the GUI does rather than refusing to start.
pub fn build_headless_state() -> Option<Arc<AppState>> {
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
        if crate::modules::background::agent::external_service_available() {
            runner = runner.with_external_service();
        }
        if let Some(kickoff) = kickoff_shared.clone() {
            runner = runner.with_on_reading(Arc::new(move |kind, resets_at| {
                if let Some(secs) = resets_at {
                    let now =
                        crate::shared::clock::Clock::now_ms(&crate::shared::clock::SystemClock);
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
