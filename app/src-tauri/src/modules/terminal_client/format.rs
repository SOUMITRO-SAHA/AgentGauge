//! Pure text formatting for the CLI and the TUI screens.
//!
//! Everything here is a function of already-read domain values: no I/O, no
//! clock reads (callers pass `now_secs`), so Antigravity's per-family quota
//! pools and `windows` render identically on both surfaces and are pinned
//! by unit tests. Missing data stays missing: nulls and reasons are
//! rendered, never flattened into fake zeros.

use crate::modules::automation::AutomationState;
use crate::modules::cli_detection::CliToolStatus;
use crate::modules::kickoff::KickoffOverview;
use crate::modules::process_insights::ProcessInsights;
use crate::shared::domain::{AccountUsage, Freshness, ProviderKind, UsageSnapshot, UsageWindow};
use crate::shared::provider::ProviderStatus;

/// The long display label each provider gets in terminal text.
pub fn provider_label(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::Codex => "Codex",
        ProviderKind::Zai => "Z.AI Coding Plan",
        ProviderKind::Minimax => "MiniMax Coding Plan",
        ProviderKind::Kimi => "Kimi for Coding",
        ProviderKind::Antigravity => "Antigravity",
    }
}

/// The wire spelling of a freshness state.
pub fn freshness_label(freshness: Freshness) -> &'static str {
    match freshness {
        Freshness::Live => "live",
        Freshness::Cached => "cached",
        Freshness::Stale => "stale",
        Freshness::Unavailable => "unavailable",
    }
}

/// Clamps a percentage for display.
pub fn percent_used(used_percent: i32) -> i32 {
    used_percent.clamp(0, 100)
}

/// A ten-cell progress bar.
pub fn bar(percent: i32) -> String {
    let filled = ((f64::from(percent_used(percent)) / 100.0) * 10.0).round() as usize;
    let filled = filled.min(10);
    format!("{}{}", "▰".repeat(filled), "▱".repeat(10 - filled))
}

/// A countdown like `2h 42m` from a reset epoch in seconds.
pub fn format_reset(resets_at: Option<i64>, now_secs: i64) -> String {
    let Some(resets_at) = resets_at else {
        return "unknown".to_string();
    };
    let seconds = resets_at - now_secs;
    if seconds <= 0 {
        return "now".to_string();
    }
    let minutes = seconds / 60;
    let hours = minutes / 60;
    let days = hours / 24;
    if days >= 1 {
        format!("{days}d {}h", hours % 24)
    } else if hours >= 1 {
        format!("{hours}h {}m", minutes % 60)
    } else {
        format!("{minutes}m")
    }
}

fn window_line(indent: &str, name: &str, window: &UsageWindow, now_secs: i64) -> String {
    let used = percent_used(window.used_percent);
    let reset = format_reset(window.resets_at, now_secs);
    format!("{indent}{name:<7} {} {used:>3}% used, {reset}", bar(used))
}

/// Formats one usage snapshot as human-readable lines.
///
/// Antigravity reports per-family quota pools instead of one account-wide
/// pair, and some readings carry only `windows`: both shapes render here
/// (the TypeScript client dropped them, showing a bare `live`).
pub fn format_usage_snapshot(snapshot: &UsageSnapshot, now_secs: i64) -> Vec<String> {
    let label = provider_label(snapshot.provider);
    if snapshot.freshness == Freshness::Unavailable {
        return match &snapshot.reason {
            Some(reason) => vec![format!("{label}: unavailable — {reason}")],
            None => vec![format!("{label}: unavailable")],
        };
    }
    let mut lines = vec![format!("{label}: {}", freshness_label(snapshot.freshness))];
    if !snapshot.quota_groups.is_empty() {
        for group in &snapshot.quota_groups {
            lines.push(format!("  {}", group.label));
            if let Some(window) = &group.five_hour {
                lines.push(window_line("    ", "5-hour", window, now_secs));
            }
            if let Some(window) = &group.weekly {
                lines.push(window_line("    ", "weekly", window, now_secs));
            }
        }
    } else if snapshot.five_hour.is_some() || snapshot.weekly.is_some() {
        if let Some(window) = &snapshot.five_hour {
            lines.push(window_line("  ", "5-hour", window, now_secs));
        }
        if let Some(window) = &snapshot.weekly {
            lines.push(window_line("  ", "weekly", window, now_secs));
        }
    } else {
        for window in &snapshot.windows {
            lines.push(window_line("  ", &window.label, window, now_secs));
        }
    }
    lines
}

/// The JSON form of one snapshot: the domain serialization verbatim, so
/// `windows` and `quotaGroups` survive alongside `fiveHour` / `weekly`.
pub fn usage_snapshot_json(snapshot: &UsageSnapshot) -> serde_json::Value {
    serde_json::to_value(snapshot).unwrap_or(serde_json::Value::Null)
}

/// One summary row per provider for `providers list`.
pub fn provider_status_lines(providers: &[ProviderStatus]) -> Vec<String> {
    providers
        .iter()
        .map(|provider| {
            let state = if provider.installed {
                "installed"
            } else {
                "not installed"
            };
            match &provider.version {
                Some(version) => {
                    format!("{}: {state} ({version})", provider_label(provider.kind))
                }
                None => format!("{}: {state}", provider_label(provider.kind)),
            }
        })
        .collect()
}

/// The account-activity lines for `stats`.
pub fn stats_lines(provider: ProviderKind, usage: &AccountUsage) -> Vec<String> {
    let summary = &usage.summary;
    let mut lines = vec![
        format!("{} account activity", provider_label(provider)),
        format!(
            "  tokens: {}",
            summary
                .total_tokens
                .map(|value| value.to_string())
                .unwrap_or_else(|| "unknown".to_string())
        ),
        format!(
            "  requests: {}",
            summary
                .total_requests
                .map(|value| value.to_string())
                .unwrap_or_else(|| "unknown".to_string())
        ),
        format!(
            "  current streak: {} day(s), longest {}",
            summary.current_streak_days.unwrap_or(0),
            summary.longest_streak_days.unwrap_or(0)
        ),
    ];
    let mut models: Vec<_> = usage.models.iter().collect();
    models.sort_by_key(|model| std::cmp::Reverse(model.tokens));
    for model in models.into_iter().take(8) {
        match model.requests {
            Some(requests) => lines.push(format!(
                "  {}: {} tokens, {requests} request(s)",
                model.display_name, model.tokens
            )),
            None => lines.push(format!("  {}: {} tokens", model.display_name, model.tokens)),
        }
    }
    lines
}

/// Formats an epoch-millisecond instant as `YYYY-MM-DDTHH:MM:SSZ` (UTC).
pub fn format_epoch_ms_iso(epoch_ms: i64) -> String {
    let secs = epoch_ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let day_secs = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        day_secs / 3600,
        (day_secs % 3600) / 60,
        day_secs % 60
    )
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

/// The process-insights lines for `processes`.
pub fn process_lines(insights: &ProcessInsights) -> Vec<String> {
    let mut lines = vec![format!(
        "Read at {}",
        format_epoch_ms_iso(i64::try_from(insights.fetched_at).unwrap_or(i64::MAX))
    )];
    for group in &insights.groups {
        let cpu = group
            .total_cpu_usage
            .map(|value| format!("{value:.1}%"))
            .unwrap_or_else(|| "?".to_string());
        lines.push(format!(
            "{}: {} tracked process(es), cpu {}, memory {} MiB",
            group.display_name,
            group.processes.len(),
            cpu,
            group.total_memory_bytes / 1024 / 1024
        ));
        for process in &group.processes {
            let cpu = process
                .cpu_usage
                .map(|value| format!("{value:.1}%"))
                .unwrap_or_else(|| "?".to_string());
            let memory = process
                .memory_bytes
                .map(|bytes| format!("{} MiB", bytes / 1024 / 1024))
                .unwrap_or_else(|| "?".to_string());
            let mut line = format!(
                "  pid {:<7} {:>7} cpu  {:>9}  {}",
                process.pid, cpu, memory, process.name
            );
            if let Some(command) = &process.command {
                line.push_str(&format!(" — {command}"));
            }
            lines.push(line);
        }
    }
    lines
}

/// The automation lines for `automation status`.
pub fn automation_lines(monitors: &[AutomationState], kickoff: &KickoffOverview) -> Vec<String> {
    let mut lines = vec!["Rollover monitors:".to_string()];
    for monitor in monitors {
        lines.push(format!(
            "  {}: {}",
            provider_label(monitor.kind),
            if monitor.running {
                "running"
            } else {
                "stopped"
            }
        ));
    }
    lines.push("Scheduled kickoff:".to_string());
    for subscription in &kickoff.subscriptions {
        if subscription.enabled {
            lines.push(format!(
                "  {}: enabled ({})",
                provider_label(subscription.kind),
                if subscription.effective_model.is_empty() {
                    "default model"
                } else {
                    subscription.effective_model.as_str()
                }
            ));
        } else {
            lines.push(format!("  {}: disabled", provider_label(subscription.kind)));
        }
    }
    lines
}

/// The doctor lines for `doctor`.
pub fn doctor_lines(
    app_version: &str,
    os: &str,
    arch: &str,
    tools: &[CliToolStatus],
    providers: &[ProviderStatus],
) -> Vec<String> {
    let mut lines = vec![format!("AgentGauge {app_version} on {os} ({arch})")];
    for tool in tools {
        if tool.installed {
            lines.push(format!(
                "  {}: installed {}",
                tool.display_name,
                tool.version.as_deref().unwrap_or("")
            ));
        } else {
            match &tool.reason {
                Some(reason) => {
                    lines.push(format!("  {}: not installed — {reason}", tool.display_name))
                }
                None => lines.push(format!("  {}: not installed", tool.display_name)),
            }
        }
    }
    for provider in providers {
        let state = if provider.installed {
            "readable".to_string()
        } else {
            provider
                .reason
                .clone()
                .unwrap_or_else(|| "unavailable".to_string())
        };
        lines.push(format!(
            "  {} usage: {state}",
            provider_label(provider.kind)
        ));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::domain::{QuotaGroup, UsagePermission};

    fn window(label: &str, used: i32, resets_at: i64) -> UsageWindow {
        UsageWindow::new(label, used, Some(300), Some(resets_at))
    }

    fn snapshot(provider: ProviderKind) -> UsageSnapshot {
        UsageSnapshot {
            provider,
            freshness: Freshness::Live,
            fetched_at: Some(1_000),
            source: provider.source().to_string(),
            reason: None,
            plan: None,
            permission: UsagePermission::Allowed,
            windows: Vec::new(),
            five_hour: None,
            weekly: None,
            quota_groups: Vec::new(),
        }
    }

    #[test]
    fn quota_groups_render_their_pools() {
        let mut snap = snapshot(ProviderKind::Antigravity);
        snap.quota_groups = vec![QuotaGroup {
            id: "gemini".to_string(),
            label: "Gemini".to_string(),
            five_hour: Some(window("5h", 40, 7_200)),
            weekly: Some(window("weekly", 10, 86_400)),
        }];
        let lines = format_usage_snapshot(&snap, 0);
        assert!(lines.iter().any(|line| line.contains("Gemini")));
        assert!(lines.iter().any(|line| line.contains("5-hour")));
        assert!(lines.iter().any(|line| line.contains("40% used, 2h 0m")));
        assert!(lines.iter().any(|line| line.contains("weekly")));
    }

    #[test]
    fn windows_only_snapshots_render_their_windows() {
        let mut snap = snapshot(ProviderKind::Antigravity);
        snap.windows = vec![window("5h", 25, 3_600)];
        let lines = format_usage_snapshot(&snap, 0);
        assert!(lines.iter().any(|line| line.contains("25% used, 1h 0m")));
    }

    #[test]
    fn account_windows_render_with_aligned_bars() {
        let mut snap = snapshot(ProviderKind::Zai);
        snap.five_hour = Some(window("5h", 13, 9_720));
        snap.weekly = Some(window("weekly", 27, 62_400));
        let lines = format_usage_snapshot(&snap, 0);
        assert!(lines.iter().any(|line| line.contains("13% used, 2h 42m")));
        assert!(lines.iter().any(|line| line.contains("27% used, 17h 20m")));
    }

    #[test]
    fn unavailable_snapshots_carry_their_reason() {
        let snap = UsageSnapshot::unavailable(ProviderKind::Codex, "sign in first");
        let lines = format_usage_snapshot(&snap, 0);
        assert_eq!(
            lines,
            vec!["Codex: unavailable — sign in first".to_string()]
        );
    }

    #[test]
    fn snapshot_json_keeps_windows_and_quota_groups() {
        let mut snap = snapshot(ProviderKind::Antigravity);
        snap.windows = vec![window("5h", 25, 3_600)];
        snap.quota_groups = vec![QuotaGroup {
            id: "g".to_string(),
            label: "Gemini".to_string(),
            five_hour: Some(window("5h", 25, 3_600)),
            weekly: None,
        }];
        let json = usage_snapshot_json(&snap);
        assert_eq!(json["windows"][0]["usedPercent"], 25);
        assert_eq!(json["quotaGroups"][0]["label"], "Gemini");
        assert_eq!(json["fiveHour"], serde_json::Value::Null);
    }

    #[test]
    fn reset_formatting_covers_minutes_hours_and_days() {
        assert_eq!(format_reset(Some(60), 0), "1m");
        assert_eq!(format_reset(Some(3_660), 0), "1h 1m");
        assert_eq!(format_reset(Some(90_000), 0), "1d 1h");
        assert_eq!(format_reset(Some(0), 0), "now");
        assert_eq!(format_reset(None, 0), "unknown");
    }

    #[test]
    fn epoch_ms_formats_as_iso_utc() {
        assert_eq!(format_epoch_ms_iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(
            format_epoch_ms_iso(1_700_000_000_000),
            "2023-11-14T22:13:20Z"
        );
    }

    #[test]
    fn bars_fill_by_rounded_tenths() {
        assert_eq!(bar(0), "▱▱▱▱▱▱▱▱▱▱");
        assert_eq!(bar(100), "▰▰▰▰▰▰▰▰▰▰");
        assert_eq!(bar(13), "▰▱▱▱▱▱▱▱▱▱");
    }
}
