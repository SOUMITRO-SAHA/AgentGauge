//! The Windows tray widget: glanceable usage without opening the app.
//!
//! The macOS widget is a WidgetKit extension the system owns; Windows has
//! no equivalent this build can register, so the Windows surface is a tray
//! icon whose tooltip and menu carry the latest reported readings. The
//! formatting is pure and shared by both surfaces; the tray itself is
//! created and refreshed on Windows only.

#![cfg(any(windows, test))]

#[cfg(windows)]
use std::sync::Arc;

#[cfg(windows)]
use crate::modules::providers::ProviderRegistry;
use crate::shared::domain::{Freshness, UsageSnapshot, UsageWindow};

/// How often the tray readings refresh while the app is open.
#[cfg(windows)]
const POLL_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60);

fn window_left(window: Option<&UsageWindow>) -> String {
    match window {
        Some(window) => format!("{}% left", window.remaining_percent),
        None => "no reading".to_string(),
    }
}

fn pair_text(five_hour: Option<&UsageWindow>, weekly: Option<&UsageWindow>) -> String {
    format!(
        "5h {} · Weekly {}",
        window_left(five_hour),
        window_left(weekly)
    )
}

/// One menu line per provider (per quota group for multi-pool providers).
///
/// An unavailable provider keeps its explicit state here — the menu is
/// where the reason-shaped absence belongs, never a fabricated zero.
pub fn summary_lines(snapshots: &[UsageSnapshot]) -> Vec<String> {
    let mut lines = Vec::new();
    for snapshot in snapshots {
        let name = snapshot.provider.display_name();
        if snapshot.freshness == Freshness::Unavailable {
            lines.push(format!("{name}: unavailable"));
            continue;
        }
        if !snapshot.quota_groups.is_empty() {
            for group in &snapshot.quota_groups {
                lines.push(format!(
                    "{name} · {}: {}",
                    group.label,
                    pair_text(group.five_hour.as_ref(), group.weekly.as_ref())
                ));
            }
        } else {
            lines.push(format!(
                "{name}: {}",
                pair_text(snapshot.five_hour.as_ref(), snapshot.weekly.as_ref())
            ));
        }
    }
    lines
}

fn soonest_group_pair(snapshot: &UsageSnapshot) -> (Option<&UsageWindow>, Option<&UsageWindow>) {
    let five_hour = snapshot
        .quota_groups
        .iter()
        .filter_map(|group| group.five_hour.as_ref())
        .min_by_key(|window| window.remaining_percent);
    let weekly = snapshot
        .quota_groups
        .iter()
        .filter_map(|group| group.weekly.as_ref())
        .min_by_key(|window| window.remaining_percent);
    (five_hour, weekly)
}

/// The tray tooltip: only providers with a reading, compact enough for
/// the Windows tray (whose tooltip field holds 128 characters).
pub fn tooltip_text(snapshots: &[UsageSnapshot]) -> String {
    let mut lines = vec!["AgentGauge".to_string()];
    for snapshot in snapshots {
        if snapshot.freshness == Freshness::Unavailable {
            continue;
        }
        let (five_hour, weekly) = if !snapshot.quota_groups.is_empty() {
            soonest_group_pair(snapshot)
        } else {
            (snapshot.five_hour.as_ref(), snapshot.weekly.as_ref())
        };
        lines.push(format!(
            "{} 5h {} · Wk {}",
            snapshot.provider.display_name(),
            window_left(five_hour),
            window_left(weekly)
        ));
    }
    if lines.len() == 1 {
        lines.push("No readings available".to_string());
    }
    let text = lines.join("\n");
    if text.chars().count() <= 127 {
        text
    } else {
        let mut truncated: String = text.chars().take(126).collect();
        truncated.push('…');
        truncated
    }
}

/// Reads every provider once, converting failures to explicit unavailable
/// snapshots so a missing CLI degrades to a labelled line, not a gap.
#[cfg(windows)]
pub fn read_snapshots(registry: &ProviderRegistry) -> Vec<UsageSnapshot> {
    registry
        .kinds()
        .into_iter()
        .map(|kind| match registry.usage(kind) {
            Ok(snapshot) => snapshot,
            Err(error) => UsageSnapshot::unavailable(kind, error.message),
        })
        .collect()
}

/// Builds the tray menu for one set of readings.
#[cfg(windows)]
fn build_menu(
    handle: &tauri::AppHandle,
    snapshots: &[UsageSnapshot],
) -> Result<tauri::menu::Menu<tauri::Wry>, Box<dyn std::error::Error>> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem};

    let mut builder = MenuBuilder::new(handle);
    for (index, line) in summary_lines(snapshots).into_iter().enumerate() {
        let item = MenuItemBuilder::with_id(format!("tray-status-{index}"), line)
            .enabled(false)
            .build(handle)?;
        builder = builder.item(&item);
    }
    let separator = PredefinedMenuItem::separator(handle)?;
    let open = MenuItemBuilder::with_id("tray-open", "Open AgentGauge").build(handle)?;
    let quit = MenuItemBuilder::with_id("tray-quit", "Quit AgentGauge").build(handle)?;
    let menu = builder.item(&separator).item(&open).item(&quit).build()?;
    Ok(menu)
}

#[cfg(windows)]
fn show_main_window(handle: &tauri::AppHandle) {
    use tauri::Manager;

    if let Some(window) = handle.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Creates the tray icon and starts the refresh poll. Windows only; the
/// caller gates the call, so other platforms never build one.
#[cfg(windows)]
pub fn install(
    handle: &tauri::AppHandle,
    registry: Arc<ProviderRegistry>,
) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::tray::{TrayIconBuilder, TrayIconEvent};
    use tauri::Manager;

    let menu = build_menu(handle, &[])?;
    let mut builder = TrayIconBuilder::with_id("agentgauge-tray")
        .menu(&menu)
        .tooltip("AgentGauge")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "tray-open" => show_main_window(app),
            "tray-quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = handle.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let tray = builder.build(handle)?;
    handle.manage(tray.clone());

    let poll_handle = handle.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(5));
        loop {
            let snapshots = read_snapshots(&registry);
            let _ = tray.set_tooltip(Some(tooltip_text(&snapshots)));
            if let Ok(menu) = build_menu(&poll_handle, &snapshots) {
                let _ = tray.set_menu(Some(menu));
            }
            std::thread::sleep(POLL_INTERVAL);
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::domain::{ProviderKind, UsageWindow};

    fn snapshot(
        provider: ProviderKind,
        five_hour: Option<i32>,
        weekly: Option<i32>,
    ) -> UsageSnapshot {
        let window = |used: i32| {
            UsageWindow::new(
                if used == 12 { "5h" } else { "weekly" },
                100 - used,
                None,
                None,
            )
        };
        UsageSnapshot {
            provider,
            freshness: Freshness::Live,
            fetched_at: Some(0),
            source: provider.source().to_string(),
            reason: None,
            plan: None,
            permission: crate::shared::domain::UsagePermission::Allowed,
            windows: Vec::new(),
            five_hour: five_hour.map(window),
            weekly: weekly.map(window),
            quota_groups: Vec::new(),
        }
    }

    #[test]
    fn a_live_pair_renders_remaining_on_both_surfaces() {
        let snapshots = vec![snapshot(ProviderKind::Codex, Some(88), Some(64))];
        assert_eq!(
            summary_lines(&snapshots),
            vec!["Codex: 5h 88% left · Weekly 64% left"]
        );
        assert_eq!(
            tooltip_text(&snapshots),
            "AgentGauge\nCodex 5h 88% left · Wk 64% left"
        );
    }

    #[test]
    fn an_unavailable_provider_is_labelled_in_the_menu_and_absent_from_the_tooltip() {
        let snapshots = vec![
            snapshot(ProviderKind::Codex, Some(88), Some(64)),
            UsageSnapshot::unavailable(ProviderKind::Zai, "not connected"),
        ];
        assert_eq!(
            summary_lines(&snapshots),
            vec!["Codex: 5h 88% left · Weekly 64% left", "Z.AI: unavailable"]
        );
        assert!(!tooltip_text(&snapshots).contains("Z.AI"));
    }

    #[test]
    fn a_missing_window_says_no_reading_not_zero() {
        let snapshots = vec![snapshot(ProviderKind::Codex, Some(88), None)];
        assert_eq!(
            summary_lines(&snapshots),
            vec!["Codex: 5h 88% left · Weekly no reading"]
        );
    }

    #[test]
    fn quota_groups_render_per_group_and_the_tooltip_takes_the_least_remaining() {
        let mut antigravity = UsageSnapshot::unavailable(ProviderKind::Antigravity, "x");
        antigravity.freshness = Freshness::Live;
        antigravity.reason = None;
        antigravity.quota_groups = vec![
            crate::shared::domain::QuotaGroup {
                id: "gemini".to_string(),
                label: "Gemini".to_string(),
                five_hour: Some(UsageWindow::new("5h", 25, None, None)),
                weekly: Some(UsageWindow::new("weekly", 60, None, None)),
            },
            crate::shared::domain::QuotaGroup {
                id: "claude".to_string(),
                label: "Claude".to_string(),
                five_hour: Some(UsageWindow::new("5h", 10, None, None)),
                weekly: Some(UsageWindow::new("weekly", 90, None, None)),
            },
        ];
        let snapshots = vec![antigravity];
        assert_eq!(
            summary_lines(&snapshots),
            vec![
                "Antigravity · Gemini: 5h 75% left · Weekly 40% left",
                "Antigravity · Claude: 5h 90% left · Weekly 10% left",
            ]
        );
        assert_eq!(
            tooltip_text(&snapshots),
            "AgentGauge\nAntigravity 5h 75% left · Wk 10% left"
        );
    }

    #[test]
    fn no_readings_at_all_says_so_instead_of_showing_nothing() {
        let snapshots = vec![UsageSnapshot::unavailable(
            ProviderKind::Codex,
            "not installed",
        )];
        assert_eq!(
            tooltip_text(&snapshots),
            "AgentGauge\nNo readings available"
        );
    }

    #[test]
    fn the_tooltip_never_exceeds_the_windows_tray_limit() {
        let snapshots: Vec<UsageSnapshot> = [
            ProviderKind::Codex,
            ProviderKind::Zai,
            ProviderKind::Minimax,
            ProviderKind::Kimi,
            ProviderKind::Antigravity,
        ]
        .into_iter()
        .map(|kind| snapshot(kind, Some(88), Some(64)))
        .collect();
        assert!(tooltip_text(&snapshots).chars().count() <= 127);
    }
}
