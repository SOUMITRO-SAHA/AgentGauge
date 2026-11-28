//! Antigravity's quota windows, read through the CLI's own `/usage` command.
//!
//! `agy -p /usage --output-format json` runs the internal quota command in
//! headless mode: print mode expands internal slash commands by default (the
//! documented `--disable-slash-commands` flag exists only to suppress that),
//! so no model turn runs and no quota is spent. The reply is a structured
//! envelope — `command.name == "usage"`, `command.data.groups[].buckets[]` —
//! carrying every model family's five-hour and weekly `remaining_fraction`
//! and `reset_time`.
//!
//! The read is bounded like every other subprocess this app spawns: the CLI
//! gets `--print-timeout`, the runner kills it at its own deadline, and the
//! pipes are drained on their own threads so neither a chatty child nor a
//! descendant that inherits stdout can outlive those bounds. A
//! missing CLI, an authentication failure, a timeout, or an unrecognized
//! shape all degrade to the caller's unavailable state rather than to a
//! wrong number.

use std::io::Read;
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::shared::domain::{ProviderKind, QuotaGroup, UsageSnapshot, UsageWindow};
use crate::shared::error::Error;
use crate::shared::executable;

use super::{ANTIGRAVITY_DISPLAY_NAME, ANTIGRAVITY_EXECUTABLE, ANTIGRAVITY_PATH_OVERRIDE};

/// The CLI's own headless time limit, so it self-bounds before we kill it.
const PRINT_TIMEOUT: &str = "30s";
/// The runner's kill deadline, longer than `PRINT_TIMEOUT`.
const RUN_TIMEOUT: Duration = Duration::from_secs(40);
/// How long a finished command's pipes may take to deliver their text. The
/// child's own writers close at exit, so this only bounds a descendant that
/// inherited a pipe and still holds it open.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(1);
const FIVE_HOUR_MINS: i64 = 300;
const WEEKLY_MINS: i64 = 7 * 24 * 60;

/// One quota bucket of the `/usage` reply.
#[derive(Debug, Deserialize)]
struct UsageBucket {
    #[allow(dead_code)]
    id: String,
    /// `"5h"` or `"weekly"` on current builds; unknown values are kept with
    /// no derived duration rather than dropped.
    window: String,
    remaining_fraction: f64,
    reset_time: Option<String>,
}

/// One model family's quota group.
#[derive(Debug, Deserialize)]
struct UsageGroup {
    name: String,
    buckets: Vec<UsageBucket>,
}

/// The `/usage` envelope's payload.
#[derive(Debug, Deserialize)]
struct UsageData {
    groups: Vec<UsageGroup>,
}

/// The command section of the envelope; its `name` proves the reply is the
/// quota command and not a model turn.
#[derive(Debug, Deserialize)]
struct UsageCommand {
    name: String,
    data: UsageData,
}

/// The whole headless reply.
#[derive(Debug, Deserialize)]
struct UsageEnvelope {
    status: String,
    command: UsageCommand,
}

/// One parsed window, ready to become a [`UsageWindow`].
struct ParsedWindow {
    label: String,
    used_percent: i32,
    duration_mins: Option<i64>,
    resets_at: Option<i64>,
}

struct ParsedUsageReport {
    windows: Vec<ParsedWindow>,
    quota_groups: Vec<QuotaGroup>,
}

/// Reads the quota snapshot by running the CLI's own `/usage` command.
///
/// Every anticipated failure — executable missing, refused run, timeout,
/// unrecognized reply — returns an unavailable snapshot carrying the reason,
/// so the Usage tab renders an explicit state instead of an error.
pub fn read_usage_snapshot(kind: ProviderKind, now_ms: i64) -> Result<UsageSnapshot, Error> {
    let output = match run_usage_query() {
        Ok(output) => output,
        Err(error) => return Ok(unavailable(kind, error.message)),
    };
    let report = match parse_usage_report(&output) {
        Ok(report) => report,
        Err(error) => return Ok(unavailable(kind, error.message)),
    };
    Ok(live_snapshot(kind, report, now_ms))
}

fn unavailable(kind: ProviderKind, reason: String) -> UsageSnapshot {
    UsageSnapshot::unavailable(kind, reason)
}

fn live_snapshot(kind: ProviderKind, report: ParsedUsageReport, now_ms: i64) -> UsageSnapshot {
    let mut snapshot = UsageSnapshot::unavailable(kind, String::new());
    snapshot.freshness = crate::shared::domain::Freshness::Live;
    snapshot.fetched_at = Some(now_ms);
    snapshot.reason = None;
    snapshot.permission = crate::shared::domain::UsagePermission::Allowed;
    snapshot.windows = report
        .windows
        .into_iter()
        .map(|window| {
            UsageWindow::new(
                window.label,
                window.used_percent,
                window.duration_mins,
                window.resets_at,
            )
        })
        .collect();
    snapshot.quota_groups = report.quota_groups;
    snapshot
}

/// Runs `agy -p /usage` and returns its stdout, bounded by the CLI's own
/// `--print-timeout` and this runner's kill deadline.
fn run_usage_query() -> Result<String, Error> {
    run_usage_query_with_deadline(RUN_TIMEOUT)
}

/// Runs the usage command and returns its stdout, bounded by the given
/// deadline. For tests, which must not wait out the production timeout.
fn run_usage_query_with_deadline(run_timeout: Duration) -> Result<String, Error> {
    let candidate = executable::resolve(ANTIGRAVITY_EXECUTABLE, ANTIGRAVITY_PATH_OVERRIDE)
        .ok_or_else(|| {
            Error::provider_missing(executable::not_found_reason(ANTIGRAVITY_PATH_OVERRIDE))
        })?;
    let mut child = candidate
        .command()
        .args([
            "-p",
            "/usage",
            "--output-format",
            "json",
            "--print-timeout",
            PRINT_TIMEOUT,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            Error::provider_missing(format!(
                "Could not run the {ANTIGRAVITY_DISPLAY_NAME} usage command ({error})."
            ))
        })?;
    let stdout = spawn_pipe_reader(child.stdout.take());
    let stderr = spawn_pipe_reader(child.stderr.take());

    let deadline = Instant::now() + run_timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(Error::provider_missing(format!(
                        "The {ANTIGRAVITY_DISPLAY_NAME} usage command did not finish in time."
                    )));
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(error) => {
                return Err(Error::provider_missing(format!(
                    "The {ANTIGRAVITY_DISPLAY_NAME} usage command failed ({error})."
                )));
            }
        }
    };
    let stdout = drain_pipe(stdout).ok_or_else(|| {
        Error::provider_missing(format!(
            "The {ANTIGRAVITY_DISPLAY_NAME} usage command finished, but its output did not arrive in time."
        ))
    })?;
    let stderr = drain_pipe(stderr).unwrap_or_default();
    if !status.success() {
        let detail = first_line(&stderr);
        let detail = if detail.is_empty() {
            format!("exited with {status}")
        } else {
            format!("exited with {status}: {detail}")
        };
        return Err(Error::provider_missing(format!(
            "The {ANTIGRAVITY_DISPLAY_NAME} usage command {detail}."
        )));
    }
    Ok(stdout)
}

/// A child pipe being drained on its own thread; the collected text arrives
/// on the channel when the pipe reaches EOF.
type PipeDrain = std::sync::mpsc::Receiver<String>;

/// Reads a child pipe on its own thread.
///
/// Draining starts at spawn, so a child that writes more than the pipe
/// buffer can hold never blocks on its own output, and the caller can bound
/// how long it waits for text a descendant may be withholding.
fn spawn_pipe_reader<R: Read + Send + 'static>(pipe: Option<R>) -> PipeDrain {
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = sender.send(read_pipe(pipe));
    });
    receiver
}

/// Waits for a drained pipe, bounded by [`DRAIN_TIMEOUT`]: `None` means the
/// text never arrived, never that it arrived empty.
fn drain_pipe(drain: PipeDrain) -> Option<String> {
    drain.recv_timeout(DRAIN_TIMEOUT).ok()
}

fn read_pipe<R: Read>(pipe: Option<R>) -> String {
    let mut text = String::new();
    if let Some(mut pipe) = pipe {
        let _ = pipe.read_to_string(&mut text);
    }
    text
}

fn first_line(text: &str) -> String {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default()
        .to_owned()
}

/// Parses the `/usage` JSON envelope into flat windows and structured quota
/// groups.
///
/// The command name is checked so a stray model reply can never be read as
/// quota; unknown groups keep their own name, and a repeated label keeps the
/// first value rather than rendering two rows under one key.
fn parse_usage_report(raw: &str) -> Result<ParsedUsageReport, Error> {
    let envelope: UsageEnvelope = serde_json::from_str(raw).map_err(|error| {
        Error::provider_missing(format!("Could not read the usage reply ({error})."))
    })?;
    if envelope.status != "SUCCESS" {
        return Err(Error::provider_missing(format!(
            "The usage command reported {}.",
            envelope.status
        )));
    }
    if envelope.command.name != "usage" {
        return Err(Error::provider_missing(format!(
            "The reply was the {:?} command, not usage.",
            envelope.command.name
        )));
    }

    let mut windows = Vec::new();
    let mut labels = std::collections::HashSet::new();
    let mut quota_groups: Vec<QuotaGroup> = Vec::new();
    for group in envelope.command.data.groups {
        let family = family_label(&group.name);
        let group_id = family_id(&group.name);
        let mut five_hour = None;
        let mut weekly = None;

        for bucket in group.buckets {
            let label = format!("{family} {}", bucket.window);
            let used = ((1.0 - bucket.remaining_fraction) * 100.0).round() as i32;
            let resets_at = bucket.reset_time.as_deref().and_then(parse_rfc3339_utc);
            let duration = duration_mins(&bucket.window);
            let window = ParsedWindow {
                label: label.clone(),
                used_percent: used,
                duration_mins: duration,
                resets_at,
            };
            if labels.insert(label.clone()) {
                if bucket.window == "5h" && five_hour.is_none() {
                    five_hour = Some(UsageWindow::new(label.clone(), used, duration, resets_at));
                } else if bucket.window == "weekly" && weekly.is_none() {
                    weekly = Some(UsageWindow::new(label, used, duration, resets_at));
                }
                windows.push(window);
            }
        }

        if five_hour.is_some() || weekly.is_some() {
            if let Some(existing) = quota_groups.iter_mut().find(|entry| entry.id == group_id) {
                if existing.five_hour.is_none() {
                    existing.five_hour = five_hour;
                }
                if existing.weekly.is_none() {
                    existing.weekly = weekly;
                }
            } else {
                quota_groups.push(QuotaGroup {
                    id: group_id,
                    label: family.to_string(),
                    five_hour,
                    weekly,
                });
            }
        }
    }
    if windows.is_empty() {
        return Err(Error::provider_missing(
            "The usage command reported no quota groups.".to_owned(),
        ));
    }
    Ok(ParsedUsageReport {
        windows,
        quota_groups,
    })
}

#[cfg(test)]
fn parse_usage_envelope(raw: &str) -> Result<Vec<ParsedWindow>, Error> {
    parse_usage_report(raw).map(|report| report.windows)
}

/// The short family label a window row renders. Known groups shorten well;
/// anything else keeps the CLI's own group name.
fn family_label(group: &str) -> &str {
    if group.contains("Gemini") {
        "Gemini"
    } else if group.contains("Claude") || group.contains("GPT") {
        "Claude & GPT"
    } else {
        group
    }
}

fn family_id(group: &str) -> String {
    if group.contains("Gemini") {
        "gemini".to_string()
    } else if group.contains("Claude") || group.contains("GPT") {
        "claude-gpt".to_string()
    } else {
        let slug: String = group
            .to_ascii_lowercase()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect();
        let trimmed = slug.trim_matches('-');
        if trimmed.is_empty() {
            "other".to_string()
        } else {
            trimmed.to_string()
        }
    }
}

fn duration_mins(window: &str) -> Option<i64> {
    match window {
        "5h" => Some(FIVE_HOUR_MINS),
        "weekly" => Some(WEEKLY_MINS),
        _ => None,
    }
}

/// Parses an RFC3339 timestamp into Unix seconds: `2026-11-26T17:55:40Z`,
/// with optional fractional seconds and a `Z` or numeric (`+05:30`) offset.
///
/// The repo carries no date-time dependency, so this is the inverse of
/// `civil_from_days` in `sessions.rs`: a fractional part truncates, an
/// offset east of UTC subtracts, and anything that is not RFC3339 yields
/// nothing rather than a wrong instant.
fn parse_rfc3339_utc(timestamp: &str) -> Option<i64> {
    let (date, time) = timestamp.split_once('T')?;
    let (year, month, day) = parse_date(date)?;
    let (local_time, offset_secs) = split_offset(time)?;
    let seconds_of_day = parse_seconds_of_day(local_time)?;
    let days = days_from_civil(year, month, day);
    Some(days * 86_400 + seconds_of_day - offset_secs)
}

/// The calendar date half of a timestamp, `YYYY-MM-DD`.
fn parse_date(date: &str) -> Option<(i64, u32, u32)> {
    let mut parts = date.split('-');
    let year: i64 = parts.next()?.parse().ok()?;
    let month: u32 = parts.next()?.parse().ok()?;
    let day: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some((year, month, day))
}

/// Splits the time-of-day from its UTC designator, returning the local time
/// and the offset east of UTC it names.
fn split_offset(time: &str) -> Option<(&str, i64)> {
    if let Some(local) = time.strip_suffix('Z') {
        return Some((local, 0));
    }
    let split = time.find(['+', '-'])?;
    let (local, offset) = time.split_at(split);
    let sign: i64 = if offset.starts_with('-') { -1 } else { 1 };
    let mut parts = offset[1..].split(':');
    let hours: i64 = parts.next()?.parse().ok()?;
    let minutes: i64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(0..=23).contains(&hours) || !(0..=59).contains(&minutes) {
        return None;
    }
    Some((local, sign * (hours * 3_600 + minutes * 60)))
}

/// The seconds since midnight of an `HH:MM:SS` local time. A fractional
/// part is accepted and truncated.
fn parse_seconds_of_day(local_time: &str) -> Option<i64> {
    let whole = local_time.split('.').next()?;
    let mut parts = whole.split(':');
    let hour: i64 = parts.next()?.parse().ok()?;
    let minute: i64 = parts.next()?.parse().ok()?;
    let second: i64 = parts.next()?.parse().ok()?;
    if parts.next().is_some()
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return None;
    }
    Some(hour * 3_600 + minute * 60 + second)
}

/// Days since the Unix epoch for a proleptic Gregorian date
/// (Howard Hinnant's `days_from_civil`).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let m = if month > 2 { month - 3 } else { month + 9 } as i64;
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let year_of_era = y - era * 400;
    let day_of_year = (153 * m + 2) / 5 + day as i64 - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// The captured reply for the provider-level spawn test, which points the
/// executable override at a script that prints it.
#[cfg(test)]
pub(crate) fn test_fixture_reply() -> &'static str {
    CAPTURED_REPLY
}

/// A verbatim captured reply from agy 1.5.17 on the reference machine.
#[cfg(test)]
pub(crate) const CAPTURED_REPLY: &str = r#"{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\tWeekly Limit Remaining\t75%\t2026-12-03T07:55:40Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t2026-11-26T18:32:49Z\n","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"command":{"name":"usage","data":{"description":"Within each group, models share a weekly limit and a 5-hour limit.","groups":[{"name":"Gemini Models","description":"Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","description":"You have used some of your weekly limit, it will fully refresh in 6 days, 18 hours.","window":"weekly","remaining_fraction":0.749521017074585,"reset_time":"2026-12-03T07:55:40Z"},{"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1,"reset_time":"2026-11-26T17:55:40Z"}]},{"name":"Claude and GPT models","description":"Models within this group: Claude Sonnet 4.6, Claude Opus 4.6, GPT-OSS 120B","buckets":[{"id":"3p-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":1,"reset_time":"2026-12-03T13:32:49Z"},{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1,"reset_time":"2026-11-26T18:32:49Z"}]}]}}}"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_captured_reply_parses_into_four_windows() {
        let windows = parse_usage_envelope(CAPTURED_REPLY).expect("parses");
        assert_eq!(windows.len(), 4);
        assert_eq!(windows[0].label, "Gemini weekly");
        assert_eq!(windows[0].used_percent, 25);
        assert_eq!(windows[0].duration_mins, Some(WEEKLY_MINS));
        assert_eq!(windows[0].resets_at, Some(1_796_284_540));
        assert_eq!(windows[1].label, "Gemini 5h");
        assert_eq!(windows[1].used_percent, 0);
        assert_eq!(windows[1].duration_mins, Some(FIVE_HOUR_MINS));
        assert_eq!(windows[3].label, "Claude & GPT 5h");
    }

    #[test]
    fn the_snapshot_projects_structured_quota_groups_without_claiming_single_windows() {
        let parsed = parse_usage_report(CAPTURED_REPLY).expect("parses");
        let snapshot = live_snapshot(ProviderKind::Antigravity, parsed, 1_700_000_000_000);
        assert!(snapshot.five_hour.is_none());
        assert!(snapshot.weekly.is_none());
        assert_eq!(snapshot.quota_groups.len(), 2);

        let gemini = &snapshot.quota_groups[0];
        assert_eq!(gemini.id, "gemini");
        assert_eq!(gemini.label, "Gemini");
        assert_eq!(gemini.five_hour.as_ref().unwrap().remaining_percent, 100);
        assert_eq!(gemini.weekly.as_ref().unwrap().remaining_percent, 75);

        let third_party = &snapshot.quota_groups[1];
        assert_eq!(third_party.id, "claude-gpt");
        assert_eq!(third_party.label, "Claude & GPT");
        assert_eq!(
            third_party.five_hour.as_ref().unwrap().remaining_percent,
            100
        );
        assert_eq!(third_party.weekly.as_ref().unwrap().remaining_percent, 100);
    }

    #[test]
    fn a_non_success_status_is_rejected() {
        let reply = r#"{"status":"FAILURE","command":{"name":"usage","data":{"groups":[]}}}"#;
        assert!(parse_usage_envelope(reply).is_err());
    }

    #[test]
    fn a_reply_from_another_command_is_rejected() {
        let reply = r#"{"status":"SUCCESS","command":{"name":"model","data":{"groups":[]}}}"#;
        assert!(parse_usage_envelope(reply).is_err());
    }

    #[test]
    fn garbage_is_rejected() {
        assert!(parse_usage_envelope("not json").is_err());
        assert!(parse_usage_envelope("").is_err());
    }

    #[test]
    fn a_reply_without_groups_is_rejected() {
        let reply = r#"{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}}"#;
        assert!(parse_usage_envelope(reply).is_err());
    }

    #[test]
    fn an_unknown_group_keeps_its_name_and_unknown_windows_keep_no_duration() {
        let reply = r#"{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Mystery Models","buckets":[{"id":"m-day","name":"Daily","window":"day","remaining_fraction":0.5}]}]}}}"#;
        let windows = parse_usage_envelope(reply).expect("parses");
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].label, "Mystery Models day");
        assert_eq!(windows[0].duration_mins, None);
        assert_eq!(windows[0].resets_at, None);
    }

    #[test]
    fn a_repeated_window_label_keeps_the_first_value() {
        let reply = r#"{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"a","window":"5h","remaining_fraction":1.0}]},{"name":"Gemini Models","buckets":[{"id":"b","window":"5h","remaining_fraction":0.0}]}]}}}"#;
        let windows = parse_usage_envelope(reply).expect("parses");
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].used_percent, 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_command_that_never_exits_is_killed_at_its_deadline() {
        let output = run_query_against_script(
            "kill-timeout",
            "#!/bin/sh\nexec sleep 60\n",
            Duration::from_millis(300),
        );
        let error = output.expect_err("an unresponsive command is an error");
        assert!(error.message.contains("did not finish in time"));
    }

    #[cfg(unix)]
    #[test]
    fn a_descendant_holding_stdout_cannot_stall_the_read_past_its_deadline() {
        // The script exits immediately while a background sleep inherits the
        // stdout pipe and keeps it open, so EOF never follows the exit.
        let output = run_query_against_script(
            "kill-holder",
            "#!/bin/sh\n(sleep 5) &\nexit 0\n",
            Duration::from_millis(300),
        );
        let error = output.expect_err("an undelivered output is an error");
        assert!(error.message.contains("output"));
    }

    /// Points the executable override at a script fixture and runs the usage
    /// command with a short deadline.
    #[cfg(unix)]
    fn run_query_against_script(
        name: &str,
        script: &str,
        run_timeout: Duration,
    ) -> Result<String, Error> {
        use std::os::unix::fs::PermissionsExt;

        let _env = crate::shared::executable::test_env_lock();
        struct OverrideGuard {
            key: &'static str,
            previous: Option<std::ffi::OsString>,
        }
        impl Drop for OverrideGuard {
            fn drop(&mut self) {
                if let Some(value) = self.previous.take() {
                    std::env::set_var(self.key, value);
                } else {
                    std::env::remove_var(self.key);
                }
            }
        }

        let directory = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../.temp/antigravity-usage-tests")
            .join(format!("{}-{}", name, std::process::id()));
        std::fs::create_dir_all(&directory).expect("create fixture directory");
        let path = directory.join("agy");
        std::fs::write(&path, script).expect("write fixture executable");
        let mut permissions = std::fs::metadata(&path)
            .expect("read fixture permissions")
            .permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&path, permissions).expect("make fixture executable");

        let key = ANTIGRAVITY_PATH_OVERRIDE;
        let guard = OverrideGuard {
            key,
            previous: std::env::var_os(key),
        };
        std::env::set_var(key, &path);
        let output = run_usage_query_with_deadline(run_timeout);
        drop(guard);
        let _ = std::fs::remove_dir_all(directory);
        output
    }

    #[test]
    fn rfc3339_utc_times_convert_to_unix_seconds() {
        assert_eq!(parse_rfc3339_utc("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_rfc3339_utc("2026-11-26T17:55:40Z"),
            Some(1_795_715_740)
        );
        assert_eq!(
            parse_rfc3339_utc("2024-02-29T12:00:00Z"),
            Some(1_709_208_000)
        );
        assert_eq!(parse_rfc3339_utc("not a time"), None);
    }

    #[test]
    fn rfc3339_fractional_seconds_and_offsets_convert_to_unix_seconds() {
        assert_eq!(
            parse_rfc3339_utc("2026-11-26T17:55:40.483Z"),
            Some(1_795_715_740)
        );
        assert_eq!(
            parse_rfc3339_utc("2026-11-26T17:55:40+05:30"),
            Some(1_795_695_940)
        );
        assert_eq!(
            parse_rfc3339_utc("2026-11-26T12:25:40-05:30"),
            Some(1_795_715_740)
        );
        assert_eq!(
            parse_rfc3339_utc("2026-11-26T17:55:40+00:00"),
            Some(1_795_715_740)
        );
    }

    #[test]
    fn malformed_rfc3339_times_yield_nothing() {
        assert_eq!(parse_rfc3339_utc("2026-13-01T00:00:00Z"), None);
        assert_eq!(parse_rfc3339_utc("2026-11-26T24:00:00Z"), None);
        assert_eq!(parse_rfc3339_utc("2026-11-26T17:61:40Z"), None);
        assert_eq!(parse_rfc3339_utc("2026-11-26T17:55:40+25:00"), None);
        assert_eq!(parse_rfc3339_utc("2026-11-26"), None);
        assert_eq!(parse_rfc3339_utc(""), None);
    }

    #[test]
    fn civil_and_days_conversions_are_inverses() {
        for (year, month, day) in [(2024, 2, 29u32), (1970, 1, 1), (2026, 12, 3), (2000, 3, 1)] {
            let days = days_from_civil(year, month, day);
            assert_eq!(
                crate::modules::providers::antigravity::sessions::civil_from_days(days),
                (year, month, day),
            );
        }
    }
}
