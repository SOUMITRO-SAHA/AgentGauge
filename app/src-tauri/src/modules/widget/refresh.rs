//! A widget request mailbox served by an on-demand, windowless launchd worker.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::{now_secs, SnapshotStore, WidgetSnapshot};
use crate::modules::providers::ProviderRegistry;
use crate::shared::domain::{Freshness, ProviderKind, UsageSnapshot};
use crate::shared::error::Error;

#[cfg(debug_assertions)]
const REQUEST_FILE: &str = "widget-refresh-request-dev.json";
#[cfg(not(debug_assertions))]
const REQUEST_FILE: &str = "widget-refresh-request.json";

#[cfg(debug_assertions)]
const RESULT_FILE: &str = "widget-refresh-result-dev.json";
#[cfg(not(debug_assertions))]
const RESULT_FILE: &str = "widget-refresh-result.json";

#[cfg(debug_assertions)]
const SELECTION_FILE: &str = "widget-provider-selection-dev.txt";
#[cfg(not(debug_assertions))]
const SELECTION_FILE: &str = "widget-provider-selection.txt";

#[derive(Deserialize)]
struct Request {
    id: String,
    #[serde(rename = "requestedAt")]
    requested_at: Option<f64>,
}

#[derive(Serialize)]
struct ResultMessage<'a> {
    id: &'a str,
    state: &'a str,
}

fn directory() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(dir) = std::env::var_os("AGENTGAUGE_DATA_DIR") {
        return Some(PathBuf::from(dir));
    }
    let home = crate::shared::app_support::home_directory()?.into_os_string();
    Some(crate::shared::app_support::app_support_dir(&home))
}

fn selected(snapshot: &WidgetSnapshot, directory: &Path) -> Option<ProviderKind> {
    let stored = fs::read_to_string(directory.join(SELECTION_FILE)).unwrap_or_default();
    snapshot
        .providers
        .iter()
        .find(|provider| provider.provider.as_str() == stored.trim())
        .or_else(|| snapshot.providers.first())
        .map(|provider| provider.provider)
}

fn service_request(
    store: &SnapshotStore,
    directory: &Path,
    read: &dyn Fn(ProviderKind) -> Result<UsageSnapshot, Error>,
) -> Result<ProviderKind, Error> {
    let snapshot = store
        .read()?
        .ok_or_else(|| Error::storage("No synchronized widget subscriptions."))?;
    let kind = selected(&snapshot, directory)
        .ok_or_else(|| Error::storage("No synchronized widget subscriptions."))?;
    let usage = read(kind)?;
    if usage.freshness == Freshness::Unavailable {
        return Err(Error::provider_error(
            "The provider has no current reading.",
        ));
    }
    store.publish(&[usage], now_secs())?;
    Ok(kind)
}

/// Whether a request stamped `requested_at` may still be serviced at `now`:
/// inside a small clock-skew allowance into the future and at most 90s old.
/// Older requests name a tap the user has already seen fail or succeed, and
/// answering them late would overwrite a newer tap's result.
fn is_actionable(requested_at: Option<f64>, now_secs: i64) -> bool {
    requested_at.is_some_and(|at| {
        let age = now_secs as f64 - at;
        (-5.0..=90.0).contains(&age)
    })
}

/// Writes the answer for one request id, unless that id already has one.
/// Returns whether the answer was written. First answer wins: the widget
/// intent and this worker race to answer the same id, and whichever lands
/// first describes what actually happened to that tap.
fn write_result(result_path: &Path, id: &str, state: &str) -> bool {
    if fs::read(result_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|result| {
            result
                .get("id")
                .and_then(|id| id.as_str())
                .map(str::to_owned)
        })
        .as_deref()
        == Some(id)
    {
        return false;
    }
    let result = ResultMessage { id, state };
    let Ok(bytes) = serde_json::to_vec(&result) else {
        return false;
    };
    let temporary = result_path.with_extension(format!("{id}.tmp"));
    if fs::write(&temporary, bytes).is_err() {
        return false;
    }
    let renamed = fs::rename(&temporary, result_path).is_ok();
    let _ = fs::remove_file(&temporary);
    renamed
}

pub fn process_pending(registry: &ProviderRegistry) -> i32 {
    let Some(directory) = directory() else {
        return 1;
    };
    let request_path = directory.join(REQUEST_FILE);
    let Ok(bytes) = fs::read(&request_path) else {
        return 0;
    };
    let Ok(request) = serde_json::from_slice::<Request>(&bytes) else {
        return 0;
    };
    if request.id.len() != 36
        || !request
            .id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    {
        log::warn!("widget refresh request carries a malformed id; ignoring it");
        return 1;
    }
    let result_path = directory.join(RESULT_FILE);
    if fs::read(&result_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|result| {
            result
                .get("id")
                .and_then(|id| id.as_str())
                .map(str::to_owned)
        })
        .as_deref()
        == Some(request.id.as_str())
    {
        return 0;
    }
    if !is_actionable(request.requested_at, now_secs()) {
        log::warn!(
            "widget refresh request {} is outside its freshness window; answering failure",
            request.id
        );
        write_result(&result_path, &request.id, "failure");
        return 0;
    }
    let Some(store) = SnapshotStore::from_env() else {
        log::warn!("widget refresh cannot run without a snapshot store");
        return 1;
    };
    match service_request(&store, &directory, &|kind| registry.usage(kind)) {
        Ok(kind) => {
            log::info!("widget refresh serviced for {kind:?}");
            write_result(&result_path, &request.id, "success");
        }
        Err(error) => {
            log::warn!("widget refresh failed: {}", error.message);
            write_result(&result_path, &request.id, "failure");
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection_is_limited_to_providers_last_synchronized_by_the_app() {
        let directory =
            std::env::temp_dir().join(format!("widget-refresh-selection-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let snapshot = WidgetSnapshot {
            version: super::super::SNAPSHOT_VERSION,
            providers: vec![super::super::WidgetProviderSnapshot {
                provider: ProviderKind::Codex,
                display_name: "Codex".into(),
                generated_at: 0,
                plan: None,
                freshness: crate::shared::domain::Freshness::Live,
                reason: None,
                five_hour: None,
                weekly: None,
                quota_groups: Vec::new(),
            }],
        };
        fs::write(directory.join(SELECTION_FILE), "zai").unwrap();
        assert_eq!(selected(&snapshot, &directory), Some(ProviderKind::Codex));
        fs::write(directory.join(SELECTION_FILE), "codex").unwrap();
        assert_eq!(selected(&snapshot, &directory), Some(ProviderKind::Codex));
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn a_read_can_only_target_a_synchronized_provider() {
        let directory =
            std::env::temp_dir().join(format!("widget-refresh-read-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let store = SnapshotStore::at(directory.join("snapshot.json"));
        store
            .write(&WidgetSnapshot {
                version: super::super::SNAPSHOT_VERSION,
                providers: vec![super::super::WidgetProviderSnapshot {
                    provider: ProviderKind::Codex,
                    display_name: "Codex".into(),
                    generated_at: 0,
                    plan: None,
                    freshness: Freshness::Live,
                    reason: None,
                    five_hour: None,
                    weekly: None,
                    quota_groups: Vec::new(),
                }],
            })
            .unwrap();
        fs::write(directory.join(SELECTION_FILE), "zai").unwrap();
        let seen = std::cell::Cell::new(None);
        let result = service_request(&store, &directory, &|kind| {
            seen.set(Some(kind));
            Ok(UsageSnapshot::unavailable(kind, "not connected"))
        });
        assert_eq!(seen.get(), Some(ProviderKind::Codex));
        assert!(result.is_err());
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn a_request_is_actionable_inside_its_freshness_window_only() {
        let now = 10_000;
        assert!(is_actionable(Some(10_000.0), now));
        assert!(is_actionable(Some(9_950.0), now));
        assert!(
            is_actionable(Some(9_910.0), now),
            "the 90s edge still counts"
        );
        assert!(!is_actionable(Some(9_909.0), now), "past the edge is stale");
        assert!(
            !is_actionable(Some(9_000.0), now),
            "stale requests are dropped"
        );
        assert!(
            !is_actionable(None, now),
            "undated requests cannot be trusted"
        );
        assert!(
            is_actionable(Some(10_004.0), now),
            "small clock skew still counts"
        );
        assert!(
            !is_actionable(Some(10_060.0), now),
            "future-dated requests are dropped"
        );
    }

    #[test]
    fn an_answered_request_writes_its_result_exactly_once_per_id() {
        let directory =
            std::env::temp_dir().join(format!("widget-refresh-result-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("widget-refresh-result.json");
        let id = "1cbc8ffe-4802-4669-935b-568495e8440d";

        assert!(write_result(&path, id, "failure"));
        let written: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(written["id"], id);
        assert_eq!(written["state"], "failure");
        assert!(
            !write_result(&path, id, "success"),
            "a second answer for the same id must not overwrite the first"
        );
        let after: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(after["state"], "failure");
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn publishing_unchanged_quotas_reports_no_change() {
        let directory =
            std::env::temp_dir().join(format!("widget-publish-change-{}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        fs::create_dir_all(&directory).unwrap();
        let store = SnapshotStore::at(directory.join("widget-snapshot.json"));

        let mut usage = super::super::tests::usage_with_both_windows();
        assert!(store
            .publish(&[usage.clone()], 1_700_000_000)
            .expect("first publish"));
        usage.fetched_at = Some(1_700_000_060_000);
        assert!(
            !store
                .publish(&[usage.clone()], 1_700_000_060)
                .expect("unchanged publish"),
            "identical quotas must not ask WidgetKit to reload again"
        );
        usage.five_hour = usage.five_hour.as_ref().map(|window| {
            crate::shared::domain::UsageWindow::new(
                "5h",
                50,
                window.duration_mins,
                window.resets_at,
            )
        });
        assert!(
            store
                .publish(&[usage], 1_700_000_120)
                .expect("changed publish"),
            "changed quotas must ask WidgetKit to reload"
        );
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn antigravity_selection_is_serviced_when_present_in_snapshot() {
        let directory =
            std::env::temp_dir().join(format!("widget-refresh-agy-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let store = SnapshotStore::at(directory.join("snapshot.json"));
        store
            .write(&WidgetSnapshot {
                version: super::super::SNAPSHOT_VERSION,
                providers: vec![
                    super::super::WidgetProviderSnapshot {
                        provider: ProviderKind::Codex,
                        display_name: "Codex".into(),
                        generated_at: 0,
                        plan: None,
                        freshness: Freshness::Live,
                        reason: None,
                        five_hour: None,
                        weekly: None,
                        quota_groups: Vec::new(),
                    },
                    super::super::WidgetProviderSnapshot {
                        provider: ProviderKind::Antigravity,
                        display_name: "Antigravity".into(),
                        generated_at: 0,
                        plan: None,
                        freshness: Freshness::Live,
                        reason: None,
                        five_hour: None,
                        weekly: None,
                        quota_groups: Vec::new(),
                    },
                ],
            })
            .unwrap();
        fs::write(directory.join(SELECTION_FILE), "antigravity").unwrap();
        let seen = std::cell::Cell::new(None);
        let _ = service_request(&store, &directory, &|kind| {
            seen.set(Some(kind));
            Ok(UsageSnapshot::unavailable(kind, "not connected"))
        });
        assert_eq!(seen.get(), Some(ProviderKind::Antigravity));
        let _ = fs::remove_dir_all(directory);
    }
}
