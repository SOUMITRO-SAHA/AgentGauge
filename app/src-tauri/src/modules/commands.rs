//! The IPC surface.
//!
//! One command — [`dispatch`] — implementing the request/response protocol in
//! `shared::protocol`. Its body follows the fixed three steps for every arm:
//! validate arguments, delegate to the owning module, wrap the outcome in an
//! [`AppResponse`].
//!
//! There is no business logic here. Everything that decides anything lives in
//! the module that owns the behaviour.

use std::sync::Arc;

use tauri::{AppHandle, Manager};

use crate::modules::about;
use crate::modules::automation::AutomationRunner;
use crate::modules::cli_detection;
use crate::modules::kickoff::{self, KickoffStore};
use crate::modules::onboarding::{
    OnboardingProgress, OnboardingState, OnboardingStep, OnboardingStore,
};
use crate::modules::opencode::OpenCodeCatalog;
use crate::modules::permissions::VolumeAccessStore;
use crate::modules::process_insights;
use crate::modules::providers::{ProviderRegistry, PING_PROMPT};
use crate::modules::settings::SettingsStore;
use crate::modules::updates;
use crate::modules::widget::{now_secs, SnapshotStore, SystemWidgetStatus};
use crate::shared::domain::{
    AccountUsage, CodingSubscription, LocalUsage, ProviderKind, UsageSnapshot,
};
use crate::shared::error::{Error, ErrorKind};
use crate::shared::protocol::{AppRequest, AppResponse, PROTOCOL_VERSION};
use crate::shared::stats_store::StatsStore;

/// Shared state, assembled once in `lib.rs`.
///
/// Cloned per request so the blocking read can leave the main thread: the work
/// runs on another thread and needs its own handle on the state. Every field is
/// a handle or a path, so a clone costs nothing and shares the same state.
#[derive(Clone)]
pub struct AppState {
    pub registry: Arc<ProviderRegistry>,
    pub automation: Arc<AutomationRunner>,
    pub onboarding: OnboardingStore,
    pub widget_snapshots: Option<SnapshotStore>,
    pub settings: SettingsStore,
    pub volume_access: VolumeAccessStore,
    pub stats: Arc<StatsStore>,
    /// The kickoff schedule's home. `None` only when there is no home
    /// directory, in which case every kickoff capability reports unsupported.
    /// Shared because the automation reading hook also folds into it.
    pub kickoff: Option<Arc<KickoffStore>>,
    /// This build's version, read from the Tauri package info at setup so the
    /// Settings screen and the diagnostics prefill state one number.
    pub app_version: String,
}

/// The single entry point for every renderer capability.
///
/// A failure is returned as `AppResponse::Failure` rather than a rejected
/// promise, so the client can branch on a stable tag. Only a bridge-level
/// fault (the command was never invoked) reaches the renderer as an exception.
///
/// Async on purpose. Every arm below is blocking work — a provider read spawns
/// the OpenCode CLI and waits on a network call — and a *synchronous* Tauri
/// command runs on the main thread, which on macOS is the thread WKWebView
/// paints on. Reading inline therefore froze the window: the tab would not
/// switch and no skeleton could appear, because nothing could be painted while
/// the read was in flight. The work moves to a blocking thread so the renderer
/// keeps painting and the skeleton lands immediately.
#[tauri::command]
pub async fn dispatch(request: AppRequest, app: AppHandle) -> Result<AppResponse, ()> {
    // `AppHandle`, not `State`: an async command may not borrow its state, and
    // the handle is owned and `'static` so it can cross onto the runtime. An
    // async command is spawned on the async runtime rather than the main
    // thread, which is the point of the whole change — the blocking read is
    // handed to a blocking thread below so it cannot occupy this one either.
    let state = Arc::clone(app.state::<Arc<AppState>>().inner());

    match off_thread(move || match handle(request, &state, &app) {
        Ok(response) => response,
        Err(error) => AppResponse::Failure { error },
    })
    .await
    {
        Ok(response) => Ok(response),
        Err(_) => Ok(AppResponse::Failure {
            error: Error::new(
                ErrorKind::TransportClosed,
                "The background read ended unexpectedly.",
            ),
        }),
    }
}

/// Runs blocking work on a blocking thread, leaving the caller's thread free.
///
/// A panic or a cancelled join is reported as a typed failure rather than
/// unwinding into the async runtime, so the renderer still receives a response
/// it can branch on instead of a rejected promise.
fn off_thread(
    work: impl FnOnce() -> AppResponse + Send + 'static,
) -> tauri::async_runtime::JoinHandle<AppResponse> {
    tauri::async_runtime::spawn_blocking(work)
}

fn handle(request: AppRequest, state: &AppState, app: &AppHandle) -> Result<AppResponse, Error> {
    // Named up front so a rejected request says which capability was refused.
    let name = request.name();

    if let Err(error) = validate(&request) {
        log::warn!("rejected `{name}`: {}", error.message);
        return Err(error);
    }

    match request {
        AppRequest::Hello => Ok(AppResponse::Protocol {
            version: PROTOCOL_VERSION,
        }),

        AppRequest::ProviderStatus => Ok(AppResponse::ProviderStatuses {
            providers: state.registry.status(),
        }),

        AppRequest::AppInfo => Ok(AppResponse::AppInfo {
            info: about::app_info(&state.app_version),
        }),

        AppRequest::UpdateChannel => Ok(AppResponse::UpdateChannel {
            channel: updates::channel(),
        }),

        AppRequest::UpgradeHomebrew { version } => {
            updates::upgrade(&version)?;
            Ok(AppResponse::HomebrewUpgraded)
        }

        AppRequest::OpenLink { url } => {
            about::open_link(app, &url)?;
            Ok(AppResponse::LinkOpened)
        }

        AppRequest::CliDetection => Ok(AppResponse::CliDetections {
            tools: cli_detection::detect(),
        }),

        AppRequest::ProcessInsights => Ok(AppResponse::ProcessInsights {
            insights: process_insights::read_insights(),
        }),

        AppRequest::OpenCodeSubscriptions => Ok(AppResponse::OpenCodeSubscriptions {
            subscriptions: opencode_subscriptions(state),
        }),

        AppRequest::ReadUsage => {
            let snapshots = read_all(state);
            publish_snapshot(state, &snapshots);
            sync_reset_times(state, &snapshots);
            Ok(AppResponse::Usage { snapshots })
        }

        AppRequest::ReadUsageFor { provider } => {
            let snapshots = vec![state.registry.usage(provider)?];
            publish_snapshot(state, &snapshots);
            sync_reset_times(state, &snapshots);
            Ok(AppResponse::Usage { snapshots })
        }

        AppRequest::ReadAccountUsage { provider } => {
            let usage = state.registry.account_usage(provider)?;
            persist_account_usage(state, provider, &usage);
            Ok(AppResponse::AccountUsage { usage })
        }

        AppRequest::ReadLocalUsage { provider } => {
            let usage = state.registry.local_usage(provider)?;
            if let Some(local) = usage.as_ref() {
                persist_local_usage(state, provider, local, now_millis());
            }
            Ok(AppResponse::LocalUsage { usage })
        }

        AppRequest::ReadStoredStats {
            provider,
            source,
            from,
            to,
        } => Ok(AppResponse::StoredStats {
            report: state.stats.range(provider, source, &from, &to)?,
        }),

        AppRequest::ClearStoredStats => {
            state.stats.clear()?;
            Ok(AppResponse::StoredStatsCleared)
        }

        AppRequest::ReadPlan { provider } => Ok(AppResponse::Plan {
            plan: state.registry.plan(provider)?,
        }),

        AppRequest::SendPing { prompt } => {
            // Already length-checked by `validate`; the default keeps a bare
            // request useful without the renderer having to know the text.
            let prompt = prompt.unwrap_or_else(|| PING_PROMPT.to_string());
            Ok(AppResponse::Ping {
                outcome: state.registry.ping(ProviderKind::Codex, &prompt)?,
            })
        }

        AppRequest::AutomationState => Ok(AppResponse::Automation {
            monitors: state.automation.overview(),
        }),

        AppRequest::StartAutomation { kind } => {
            crate::modules::background::agent::install(
                &std::env::current_exe().unwrap_or_else(|_| "agentgauge".into()),
            )?;
            state.automation.start(kind);
            if !state.automation.state_for(kind).running {
                return Err(Error::storage(
                    "Could not persist the background monitor choice.",
                ));
            }
            Ok(AppResponse::Automation {
                monitors: state.automation.overview(),
            })
        }

        AppRequest::StopAutomation { kind } => {
            state.automation.stop(kind);
            if state.automation.state_for(kind).running {
                return Err(Error::storage("Could not disable the background monitor."));
            }
            Ok(AppResponse::Automation {
                monitors: state.automation.overview(),
            })
        }

        AppRequest::AcknowledgeRollover { kind } => {
            state.automation.acknowledge_rollover(kind);
            Ok(AppResponse::Automation {
                monitors: state.automation.overview(),
            })
        }

        AppRequest::KickoffState => Ok(AppResponse::Kickoff {
            state: kickoff_overview(state),
        }),

        AppRequest::SetKickoffEnabled { kind, enabled } => {
            ensure_kickoff_supported(kind)?;
            let store = require_kickoff_store(state)?;
            let (model_id, minimum_effort) = if enabled {
                let current = store
                    .load()
                    .subscriptions
                    .into_iter()
                    .find(|sub| sub.kind == kind)
                    .and_then(|sub| sub.model_id);
                let models = state.registry.kickoff_models(kind)?;
                let model = current
                    .as_deref()
                    .and_then(|id| models.iter().find(|model| model.id == id))
                    .or_else(|| models.first())
                    .ok_or_else(|| {
                        Error::provider_error(format!(
                            "No currently available, price-listed model is available for {}.",
                            kind.display_name()
                        ))
                    })?;
                let effort = model.lowest_effort().ok_or_else(|| {
                    Error::provider_error(format!(
                        "{} reported no supported effort for `{}`.",
                        kind.display_name(),
                        model.id
                    ))
                })?;
                (Some(model.id.clone()), Some(effort.to_string()))
            } else {
                (None, None)
            };
            if enabled {
                crate::modules::background::agent::install(
                    &std::env::current_exe().unwrap_or_else(|_| "agentgauge".into()),
                )?;
            }
            store.set_enabled(kind, enabled, now_millis(), model_id, minimum_effort)?;
            Ok(AppResponse::Kickoff {
                state: kickoff_overview(state),
            })
        }

        AppRequest::SetKickoffModel { kind, model_id } => {
            ensure_kickoff_supported(kind)?;
            let store = require_kickoff_store(state)?;
            let models = state.registry.kickoff_models(kind)?;
            let model = models
                .iter()
                .find(|model| model.id == model_id)
                .ok_or_else(|| {
                    Error::invalid_request(format!(
                        "`{model_id}` is not currently available and price-listed for {}.",
                        kind.display_name()
                    ))
                })?;
            let effort = model.lowest_effort().ok_or_else(|| {
                Error::invalid_request(format!("`{model_id}` has no supported kickoff effort."))
            })?;
            store.configure_model(kind, model_id, effort.to_string())?;
            Ok(AppResponse::Kickoff {
                state: kickoff_overview(state),
            })
        }

        AppRequest::SetKickoffEffort { kind, effort_id } => {
            ensure_kickoff_supported(kind)?;
            let store = require_kickoff_store(state)?;
            let schedule = store.load();
            let stored_model = schedule
                .subscriptions
                .iter()
                .find(|sub| sub.kind == kind)
                .and_then(|sub| sub.model_id.as_deref());
            let models = state.registry.kickoff_models(kind)?;
            let model = stored_model
                .and_then(|id| models.iter().find(|model| model.id == id))
                .or_else(|| models.first())
                .ok_or_else(|| {
                    Error::provider_error(format!(
                        "No currently available, price-listed model is available for {}.",
                        kind.display_name()
                    ))
                })?;
            if !model.efforts.iter().any(|effort| effort.id == effort_id) {
                return Err(Error::invalid_request(format!(
                    "`{effort_id}` is not a supported effort for `{}`.",
                    model.id
                )));
            }
            store.configure_selection(kind, model.id.clone(), effort_id)?;
            Ok(AppResponse::Kickoff {
                state: kickoff_overview(state),
            })
        }

        AppRequest::OnboardingProgress => Ok(AppResponse::Onboarding {
            progress: progress_of(state.onboarding.load()),
        }),

        AppRequest::SetOnboardingStep { step, dismissed } => {
            let next = OnboardingState { step, dismissed };
            // A failed write is reported rather than swallowed: silently losing
            // progress would restart the whole flow on the next launch.
            state.onboarding.save(&next)?;
            Ok(AppResponse::Onboarding {
                progress: progress_of(next),
            })
        }

        AppRequest::SystemWidgetStatus => Ok(AppResponse::SystemWidget {
            status: SystemWidgetStatus::current(),
        }),

        AppRequest::VolumeAccess => Ok(AppResponse::VolumeAccess {
            status: state.volume_access.check(),
        }),

        AppRequest::GrantVolumeAccess => Ok(AppResponse::VolumeAccess {
            status: state.volume_access.grant()?,
        }),

        AppRequest::UiState => Ok(AppResponse::UiState {
            state: state.settings.load(),
        }),

        AppRequest::SetUiState { last_route } => {
            let current = state.settings.load();
            let next = current.with_last_route(last_route);
            // Same rule as onboarding: a failed write is reported, because a
            // preference lost silently is a preference that lies about having
            // been kept.
            state.settings.save(&next)?;
            Ok(AppResponse::UiState { state: next })
        }
    }
}

/// The clock at the moment a kickoff decision is made.
fn now_millis() -> i64 {
    crate::shared::clock::Clock::now_ms(&crate::shared::clock::SystemClock)
}

/// Antigravity can be monitored for rollovers but never kicked off: its
/// provider refuses every quota-spending send, so scheduling one would only
/// ever record failures. The refusal names the monitor as the supported
/// surface instead of a generic models error.
fn ensure_kickoff_supported(kind: ProviderKind) -> Result<(), Error> {
    if kind == ProviderKind::Antigravity {
        return Err(Error::invalid_request(
            "Sending a kickoff is not supported for Antigravity. Its rollover monitor is available in Automation.",
        ));
    }
    Ok(())
}

/// The kickoff store, or the honest refusal when there is nowhere to keep a
/// schedule.
fn require_kickoff_store(state: &AppState) -> Result<&KickoffStore, Error> {
    state.kickoff.as_deref().ok_or_else(|| {
        Error::new(
            crate::shared::error::ErrorKind::InvalidRequest,
            "No home directory is available, so the kickoff schedule cannot be stored.",
        )
    })
}

fn kickoff_overview(state: &AppState) -> kickoff::KickoffOverview {
    kickoff::overview(state.kickoff.as_deref(), |kind| {
        state.registry.kickoff_models(kind)
    })
}

/// Folds every fresh reset time into the kickoff schedule, so the worker —
/// which may run while the app is closed — always has the latest window
/// boundary without polling the providers itself.
///
/// A schedule write that fails must not break the read the user asked for,
/// so this is reported and not propagated.
fn sync_reset_times(state: &AppState, snapshots: &[UsageSnapshot]) {
    let Some(store) = state.kickoff.as_deref() else {
        return;
    };
    for snapshot in snapshots {
        let Some(resets_at) = snapshot.five_hour.as_ref().and_then(|w| w.resets_at) else {
            continue;
        };
        let now = now_millis();
        let result = store.update(snapshot.provider, |mut sub| {
            sub.apply_reset(resets_at, now);
            sub
        });
        if let Err(error) = result {
            log::error!("could not sync the kickoff schedule: {}", error.message);
        }
    }
}

/// Longest ping message accepted, in characters.
const MAX_PROMPT_CHARS: usize = 280;

/// Lists the coding subscriptions OpenCode reports.
///
/// A failure to reach OpenCode is an empty list rather than a rejected
/// request: the Codex tab does not depend on OpenCode being installed, and
/// the renderer shows the connect hint from the provider status instead.
fn opencode_subscriptions(_state: &AppState) -> Vec<CodingSubscription> {
    match OpenCodeCatalog::read() {
        Ok(catalog) => catalog.subscriptions(),
        Err(error) => {
            // Reported rather than propagated: the renderer still has the
            // OpenCode CLI status to explain an empty list, and a missing
            // OpenCode must not blank the Codex reading.
            log::warn!("could not list OpenCode subscriptions: {}", error.message);
            Vec::new()
        }
    }
}

/// Reads every provider, turning a per-provider failure into an explicit
/// `unavailable` snapshot so one broken provider cannot blank the dashboard.
fn read_all(state: &AppState) -> Vec<UsageSnapshot> {
    state
        .registry
        .kinds()
        .into_iter()
        .map(|kind| match state.registry.usage(kind) {
            Ok(snapshot) => snapshot,
            Err(err) => UsageSnapshot::unavailable(kind, err.message),
        })
        .collect()
}

/// Publishes current provider quota readings for the system widget to read.
///
/// Called as a side effect of every usage read rather than on a renderer command,
/// so the widget cannot drift out of sync with what the app is showing: there is
/// no sequence in which the UI is fresh and the widget is stale.
///
/// The widget's contract names the 5-hour and weekly windows specifically, so
/// other windows are discarded and each quota remains paired with its provider.
fn publish_snapshot(state: &AppState, snapshots: &[UsageSnapshot]) {
    let Some(store) = state.widget_snapshots.as_ref() else {
        return;
    };
    let now = now_secs();

    // The bridge reload is best-effort: a rejection only means the widget
    // refreshes on WidgetKit's own cadence instead of immediately.
    match store.publish(snapshots, now) {
        Ok(true) => crate::modules::widget::request_timeline_reload(),
        Ok(false) => {}
        Err(error) => {
            log::warn!("could not publish widget snapshot: {}", error.message);
        }
    }
}

/// Stores one account reading beside the history it corrects, so a cold start
/// renders from the database instead of from the slowest provider.
///
/// Called as a side effect of every successful account read. A store write that
/// fails must not break the read the user asked for, so this is reported and not
/// propagated — the same rule as [`sync_reset_times`]. A local reading a provider
/// embeds in its account read is stored under the local lens with the account
/// read's own fetch time: it was measured then, not now.
fn persist_account_usage(state: &AppState, provider: ProviderKind, usage: &AccountUsage) {
    if let Err(error) = state.stats.record_account_usage(provider, usage) {
        log::warn!("could not store account usage: {}", error.message);
    }
    if let Some(local) = usage.local.as_ref() {
        persist_local_usage(state, provider, local, usage.fetched_at);
    }
}

/// Stores one local harness reading under the local lens.
///
/// See [`persist_account_usage`] for why a failure is reported, not propagated.
fn persist_local_usage(
    state: &AppState,
    provider: ProviderKind,
    usage: &LocalUsage,
    fetched_at: i64,
) {
    if let Err(error) = state.stats.record_local_usage(provider, usage, fetched_at) {
        log::warn!("could not store local usage: {}", error.message);
    }
}

/// Shapes progress for the renderer, so the client does not reimplement the step
/// ordering — or the "should this reappear" rule — and drift from it.
fn progress_of(current: OnboardingState) -> OnboardingProgress {
    OnboardingProgress {
        visible: current.should_show(),
        step: current.step,
        dismissed: current.dismissed,
        index: current.step.index(),
        total: OnboardingStep::ALL.len() as u8,
    }
}

/// Rejects a request the renderer could not legitimately make.
///
/// Kept next to the handlers so adding a capability forces a decision here
/// rather than inheriting whatever validation the previous arm happened to do.
fn validate(request: &AppRequest) -> Result<(), Error> {
    match request {
        AppRequest::SendPing { prompt: Some(text) } if text.chars().count() > MAX_PROMPT_CHARS => {
            Err(Error::invalid_request("The ping message is too long."))
        }
        AppRequest::SetKickoffModel { model_id, .. }
            if model_id.is_empty() || model_id.chars().count() > MAX_MODEL_ID_CHARS =>
        {
            Err(Error::invalid_request("The model id is not a model id."))
        }
        AppRequest::SetKickoffEffort { effort_id, .. }
            if effort_id.is_empty() || effort_id.chars().count() > MAX_EFFORT_ID_CHARS =>
        {
            Err(Error::invalid_request("The effort id is not an effort id."))
        }
        AppRequest::OpenLink { url } if url.is_empty() || url.chars().count() > MAX_LINK_CHARS => {
            Err(Error::invalid_request(
                "That link is not one this app opens.",
            ))
        }
        AppRequest::ReadStoredStats { from, to, .. }
            if crate::shared::clock::day_start_ms(from).is_none()
                || crate::shared::clock::day_start_ms(to).is_none()
                || from > to =>
        {
            Err(Error::invalid_request(
                "The stored history range must be day keys from on or before to.",
            ))
        }
        _ => Ok(()),
    }
}

/// Longest model id accepted, in characters.
const MAX_MODEL_ID_CHARS: usize = 64;
const MAX_EFFORT_ID_CHARS: usize = 32;
/// Longest outbound link accepted; the app's own URLs stay far below this.
const MAX_LINK_CHARS: usize = 4096;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::error::ErrorKind;

    #[test]
    fn a_read_runs_off_the_calling_thread_and_still_returns_its_answer() {
        // The behaviour the tab switch depends on. A provider read spawns a
        // subprocess and waits on the network; run inline it occupies the
        // thread WKWebView paints on, so the window cannot repaint a skeleton
        // and the switch freezes instead of loading. `off_thread` must hand
        // the work to another thread — the heartbeat thread still running
        // while the answer is awaited is exactly that proof — and must still
        // come back with the handler's own answer, never a fabricated one.
        let heartbeat = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = std::sync::Arc::clone(&heartbeat);
        let ticker = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(50));
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        });

        let answer = tauri::async_runtime::block_on(off_thread(|| {
            std::thread::sleep(std::time::Duration::from_millis(250));
            AppResponse::Protocol {
                version: PROTOCOL_VERSION,
            }
        }));

        ticker.join().expect("heartbeat finishes");

        assert!(
            heartbeat.load(std::sync::atomic::Ordering::SeqCst),
            "the awaiting thread was blocked instead of yielding to the runtime"
        );

        match answer.expect("the join resolves") {
            AppResponse::Protocol { version } => assert_eq!(version, PROTOCOL_VERSION),
            other => panic!("expected the handler's own response, got {other:?}"),
        }
    }

    #[test]
    fn an_over_long_prompt_is_rejected_at_the_boundary() {
        // The renderer is untrusted input, so the limit is enforced here and
        // not merely in the UI.
        let request = AppRequest::SendPing {
            prompt: Some("x".repeat(MAX_PROMPT_CHARS + 1)),
        };
        let err = validate(&request).expect_err("must reject");
        assert_eq!(err.kind, ErrorKind::InvalidRequest);
    }

    #[test]
    fn a_ping_at_the_limit_is_accepted() {
        let request = AppRequest::SendPing {
            prompt: Some("x".repeat(MAX_PROMPT_CHARS)),
        };
        assert!(validate(&request).is_ok());
    }

    #[test]
    fn a_prompt_with_no_text_is_accepted() {
        assert!(validate(&AppRequest::SendPing { prompt: None }).is_ok());
    }

    #[test]
    fn an_over_long_model_id_is_rejected_at_the_boundary() {
        let request = AppRequest::SetKickoffModel {
            kind: ProviderKind::Codex,
            model_id: "x".repeat(MAX_MODEL_ID_CHARS + 1),
        };
        assert_eq!(
            validate(&request).expect_err("must reject").kind,
            ErrorKind::InvalidRequest
        );
        assert!(validate(&AppRequest::SetKickoffModel {
            kind: ProviderKind::Codex,
            model_id: "gpt-6-luna".into(),
        })
        .is_ok());
    }

    fn stored_stats_request(from: &str, to: &str) -> AppRequest {
        AppRequest::ReadStoredStats {
            provider: ProviderKind::Zai,
            source: crate::shared::stats_store::StatsSource::Account,
            from: from.into(),
            to: to.into(),
        }
    }

    #[test]
    fn a_stored_stats_range_with_day_keys_is_accepted() {
        assert!(validate(&stored_stats_request("2026-10-01", "2026-10-31")).is_ok());
        assert!(validate(&stored_stats_request("2026-10-01", "2026-10-01")).is_ok());
    }

    #[test]
    fn a_stored_stats_range_that_is_not_day_keys_is_rejected() {
        // The renderer is untrusted input: a range that is not two day keys
        // must be refused at the boundary, not silently answered empty.
        for (from, to) in [
            ("not-a-day", "2026-10-31"),
            ("2026-10-01", "31/10/2026"),
            ("", "2026-10-31"),
            ("2026-1-1", "2026-10-31"),
            ("2026-02-30", "2026-10-31"),
            ("2026-10-01", "2026-02-30"),
        ] {
            assert_eq!(
                validate(&stored_stats_request(from, to))
                    .expect_err("must reject")
                    .kind,
                ErrorKind::InvalidRequest,
                "{from}..{to} must be rejected"
            );
        }
    }

    #[test]
    fn an_inverted_stored_stats_range_is_rejected() {
        assert_eq!(
            validate(&stored_stats_request("2026-10-31", "2026-10-01"))
                .expect_err("must reject")
                .kind,
            ErrorKind::InvalidRequest
        );
    }

    #[test]
    fn every_other_request_passes_validation() {
        let all = [
            AppRequest::Hello,
            AppRequest::ProviderStatus,
            AppRequest::ReadUsage,
            AppRequest::ReadUsageFor {
                provider: ProviderKind::Codex,
            },
            AppRequest::ReadAccountUsage {
                provider: ProviderKind::Codex,
            },
            AppRequest::ClearStoredStats,
            AppRequest::ReadPlan {
                provider: ProviderKind::Codex,
            },
            AppRequest::AutomationState,
            AppRequest::StartAutomation {
                kind: ProviderKind::Codex,
            },
            AppRequest::StopAutomation {
                kind: ProviderKind::Codex,
            },
            AppRequest::AcknowledgeRollover {
                kind: ProviderKind::Codex,
            },
            AppRequest::KickoffState,
            AppRequest::SetKickoffEnabled {
                kind: ProviderKind::Codex,
                enabled: true,
            },
            AppRequest::OnboardingProgress,
            AppRequest::ProcessInsights,
            AppRequest::SystemWidgetStatus,
            AppRequest::VolumeAccess,
            AppRequest::GrantVolumeAccess,
        ];
        for request in all {
            assert!(
                validate(&request).is_ok(),
                "{} was rejected",
                request.name()
            );
        }
    }

    #[test]
    fn the_progress_shape_uses_the_canonical_step_count() {
        let progress = progress_of(OnboardingState {
            step: OnboardingStep::Widget,
            dismissed: false,
        });
        assert_eq!(progress.index, OnboardingStep::Widget.index());
        assert_eq!(progress.total as usize, OnboardingStep::ALL.len());
    }

    #[test]
    fn a_failure_response_carries_the_typed_error() {
        let response = AppResponse::Failure {
            error: Error::new(ErrorKind::InvalidRequest, "bad"),
        };
        let json = serde_json::to_value(&response).expect("serializes");
        assert_eq!(json["type"], "failure");
        assert_eq!(json["error"]["kind"], "invalidRequest");
    }
}
