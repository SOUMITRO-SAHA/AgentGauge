//! The terminal client: an interactive app and a non-interactive CLI over
//! the shared Rust core, in this binary.
//!
//! Both surfaces call `commands::handle` — the exact capability the desktop
//! dispatch runs — against a headless [`AppState`](crate::modules::commands::AppState)
//! built from the same stores and the same `agentgauge.db`. There is no IPC
//! daemon, no second binary to discover, and no wire schema to drift: a new
//! capability in the protocol is a match arm here, checked by the compiler.
//!
//! The contract mirrors the former TypeScript client: an explicit command
//! never launches the interactive app; `--json` keeps stdout pure data with
//! nulls and reasons preserved; exit codes are 0 answered, 1 runtime
//! failure, 2 usage error; diagnostics never enter stdout.

mod args;
mod format;
mod state;
mod tui;

use std::io::Write;
use std::sync::Arc;

use crate::modules::about::AppInfo;
use crate::modules::commands::{handle, AppState, LinkOpener};
use crate::shared::domain::ProviderKind;
use crate::shared::error::Error;
use crate::shared::protocol::{AppRequest, AppResponse};

pub use args::{is_terminal_invocation, Invocation, EXIT_FAILURE, EXIT_OK, EXIT_USAGE};

/// The CLI's help text. Plain text; nothing on stdout is colourised.
pub const HELP_TEXT: &str = r#"AgentGauge terminal client and CLI

Usage:
  agentgauge tui                  Launch the interactive terminal application.
  agentgauge <command> [flags]    Run one non-interactive command.

Commands:
  status                App version, provider summary.
  usage                 Current quota windows for every provider.
  usage --provider NAME Restrict usage to one provider (codex, zai, minimax, kimi, antigravity).
  usage --watch         Refresh usage every 30 seconds until interrupted.
  providers list        Installed coding-agent CLIs and connected plans.
  stats                 Account activity for one provider (tokens, streaks, models).
  processes             Read-only process and storage insights.
  automation status     Rollover monitors and scheduled kickoff state.
  service status        Whether the in-process backend answered.
  doctor                Environment checks for support and debugging.

Flags:
  --json                Machine-readable output on stdout.
  --provider, -p NAME   One provider, where a command supports it.
  --days, -d N          Range length where a command supports it.
  --watch               Poll until interrupted.
  --help, -h            This text.
  --version, -V         Version.

JSON output is stable for tooling: fields mirror the wire protocol, missing
data stays null with a reason, and stdout never mixes diagnostics into it.
"#;

/// This build's version, aligned with the app package version.
pub const CLI_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Runs one protocol capability against the in-process state.
///
/// The headless link opener runs the same allowlist as the GUI's; both
/// clients inherit it from `modules::about`.
pub fn call(state: &AppState, request: &AppRequest) -> Result<AppResponse, Error> {
    let opener: Arc<LinkOpener> = Arc::new(crate::modules::about::open_link_headless);
    match handle(request.clone(), state, &*opener)? {
        AppResponse::Failure { error } => Err(error),
        response => Ok(response),
    }
}

fn init_logging() {
    if let Some(home) = crate::shared::app_support::home_directory() {
        if let Some(dir) = crate::shared::logging::app_log_dir_from_home(home.as_os_str()) {
            let _ = crate::shared::logging::init(Arc::new(crate::shared::clock::SystemClock), dir);
        }
    }
}

fn is_interactive() -> bool {
    use std::io::IsTerminal;
    std::io::stdin().is_terminal() && std::io::stdout().is_terminal()
}

/// What a command produced, and how the process should exit.
struct Outcome {
    code: i32,
    /// Human-readable stdout (ignored in json mode).
    text: String,
    /// Structured stdout in json mode.
    data: Option<serde_json::Value>,
    /// `(kind, message)` for the structured stderr error in json mode.
    error: Option<(&'static str, String)>,
}

impl Outcome {
    fn text(text: String) -> Self {
        Self {
            code: EXIT_OK,
            text,
            data: None,
            error: None,
        }
    }

    fn json(data: serde_json::Value) -> Self {
        Self {
            code: EXIT_OK,
            text: String::new(),
            data: Some(data),
            error: None,
        }
    }

    fn usage(message: impl Into<String>) -> Self {
        let message = message.into();
        Self {
            code: EXIT_USAGE,
            text: format!("{message}\n\n{HELP_TEXT}"),
            data: None,
            error: Some(("invalidRequest", message)),
        }
    }

    fn failure(error: &Error) -> Self {
        Self {
            code: EXIT_FAILURE,
            text: format!("{}\n", error.message),
            data: None,
            error: Some((error.kind.as_str(), error.message.clone())),
        }
    }
}

fn now_secs() -> i64 {
    crate::shared::clock::Clock::now_ms(&crate::shared::clock::SystemClock) / 1000
}

fn value<T: serde::Serialize>(item: &T) -> serde_json::Value {
    serde_json::to_value(item).unwrap_or(serde_json::Value::Null)
}

/// The terminal entry point shared by the desktop binary's subcommand
/// dispatch and the Windows console carrier binary.
pub fn run_from_args(argv: Vec<String>) -> i32 {
    init_logging();
    let invocation = args::parse(&argv);

    if let Some(problem) = &invocation.parse_error {
        return emit(&Outcome::usage(problem.clone()), invocation.json);
    }
    if invocation.help || invocation.command == "help" {
        print!("{HELP_TEXT}");
        return EXIT_OK;
    }
    if invocation.version || invocation.command == "version" {
        println!("{CLI_VERSION}");
        return EXIT_OK;
    }
    if invocation.command.is_empty() {
        if is_interactive() {
            return run_tui_entry();
        }
        print!("{HELP_TEXT}");
        return EXIT_OK;
    }
    if invocation.command == "tui" {
        if is_interactive() {
            return run_tui_entry();
        }
        eprintln!("The interactive interface needs a terminal.");
        return EXIT_FAILURE;
    }
    if !args::COMMANDS.contains(&invocation.command.as_str()) {
        return emit(
            &Outcome::usage(format!("Unknown command \"{}\".", invocation.command)),
            invocation.json,
        );
    }

    let Some(state) = state::build_headless_state() else {
        eprintln!("agentgauge: no usable data directory; cannot start.");
        return EXIT_FAILURE;
    };
    let outcome = run_command(&state, &invocation);
    emit(&outcome, invocation.json)
}

fn run_tui_entry() -> i32 {
    let Some(state) = state::build_headless_state() else {
        eprintln!("agentgauge: no usable data directory; cannot start.");
        return EXIT_FAILURE;
    };
    tui::run_tui(state)
}

/// Writes an outcome honouring the output discipline: JSON data or nothing
/// on stdout, structured errors only on stderr.
fn emit(outcome: &Outcome, json: bool) -> i32 {
    if json {
        if outcome.code == EXIT_OK {
            let data = outcome.data.clone().unwrap_or(serde_json::Value::Null);
            match serde_json::to_string_pretty(&data) {
                Ok(text) => println!("{text}"),
                Err(_) => println!("null"),
            }
        } else if let Some((kind, message)) = &outcome.error {
            let payload = serde_json::json!({ "kind": kind, "message": message });
            eprintln!("{payload}");
        }
    } else if !outcome.text.is_empty() {
        print!("{}", outcome.text);
        let _ = std::io::stdout().flush();
    }
    outcome.code
}

fn run_command(state: &Arc<AppState>, invocation: &Invocation) -> Outcome {
    match invocation.command.as_str() {
        "status" => command_status(state, invocation),
        "usage" => command_usage(state, invocation),
        "providers" => command_providers(state, invocation),
        "stats" => command_stats(state, invocation),
        "processes" => command_processes(state, invocation),
        "automation" => command_automation(state, invocation),
        "service" => command_service(state, invocation),
        "doctor" => command_doctor(state, invocation),
        other => Outcome::usage(format!("Unknown command \"{other}\".")),
    }
}

fn command_status(state: &Arc<AppState>, invocation: &Invocation) -> Outcome {
    let usage = match call(state, &AppRequest::ReadUsage) {
        Ok(AppResponse::Usage { snapshots }) => snapshots,
        Ok(_) => return Outcome::failure(&Error::provider_error("unexpected usage response")),
        Err(error) => return Outcome::failure(&error),
    };
    let info = match call(state, &AppRequest::AppInfo) {
        Ok(AppResponse::AppInfo { info }) => info,
        Ok(_) => return Outcome::failure(&Error::provider_error("unexpected app-info response")),
        Err(error) => return Outcome::failure(&error),
    };
    if invocation.json {
        let providers: Vec<serde_json::Value> = usage
            .iter()
            .map(|snapshot| {
                serde_json::json!({
                    "provider": snapshot.provider,
                    "freshness": snapshot.freshness,
                    "reason": snapshot.reason,
                })
            })
            .collect();
        return Outcome::json(serde_json::json!({
            "appVersion": info.app_version,
            "os": info.os,
            "arch": info.arch,
            "providers": providers,
        }));
    }
    let mut lines = vec![format!(
        "AgentGauge {} ({}/{})",
        info.app_version, info.os, info.arch
    )];
    for snapshot in &usage {
        lines.extend(format::format_usage_snapshot(snapshot, now_secs()));
    }
    Outcome::text(format!("{}\n", lines.join("\n")))
}

fn command_usage(state: &Arc<AppState>, invocation: &Invocation) -> Outcome {
    let read = |state: &Arc<AppState>| -> Result<Vec<crate::shared::domain::UsageSnapshot>, Error> {
        let request = match invocation.provider {
            Some(provider) => AppRequest::ReadUsageFor { provider },
            None => AppRequest::ReadUsage,
        };
        match call(state, &request)? {
            AppResponse::Usage { snapshots } => Ok(snapshots),
            _ => Err(Error::provider_error("unexpected usage response")),
        }
    };
    let snapshots = match read(state) {
        Ok(snapshots) => snapshots,
        Err(error) => return Outcome::failure(&error),
    };

    if invocation.watch && !invocation.json {
        let render = |snapshots: &[crate::shared::domain::UsageSnapshot]| {
            let mut text = String::new();
            for snapshot in snapshots {
                for line in format::format_usage_snapshot(snapshot, now_secs()) {
                    text.push_str(&line);
                    text.push('\n');
                }
            }
            text
        };
        print!("{}", render(&snapshots));
        let _ = std::io::stdout().flush();
        loop {
            std::thread::sleep(std::time::Duration::from_secs(30));
            match read(state) {
                Ok(fresh) => {
                    print!("\x1b[2J\x1b[H{}", render(&fresh));
                    let _ = std::io::stdout().flush();
                }
                Err(error) => {
                    eprintln!("{}", error.message);
                    return Outcome::failure(&error);
                }
            }
        }
    }

    if invocation.json {
        let snapshots: Vec<serde_json::Value> =
            snapshots.iter().map(format::usage_snapshot_json).collect();
        return Outcome::json(serde_json::json!({ "snapshots": snapshots }));
    }
    let mut lines = Vec::new();
    for snapshot in &snapshots {
        lines.extend(format::format_usage_snapshot(snapshot, now_secs()));
    }
    Outcome::text(format!("{}\n", lines.join("\n")))
}

fn command_providers(state: &Arc<AppState>, invocation: &Invocation) -> Outcome {
    if invocation.args.first().map(String::as_str) != Some("list") {
        return Outcome::usage("providers supports `list`.");
    }
    let providers = match call(state, &AppRequest::ProviderStatus) {
        Ok(AppResponse::ProviderStatuses { providers }) => providers,
        Ok(_) => {
            return Outcome::failure(&Error::provider_error("unexpected provider response"));
        }
        Err(error) => return Outcome::failure(&error),
    };
    let subscriptions = match call(state, &AppRequest::OpenCodeSubscriptions) {
        Ok(AppResponse::OpenCodeSubscriptions { subscriptions }) => subscriptions,
        Ok(_) => {
            return Outcome::failure(&Error::provider_error("unexpected subscription response"));
        }
        Err(error) => return Outcome::failure(&error),
    };
    if invocation.json {
        return Outcome::json(serde_json::json!({
            "providers": value(&providers),
            "subscriptions": value(&subscriptions),
        }));
    }
    let mut lines = format::provider_status_lines(&providers);
    for subscription in &subscriptions {
        let suffix = if subscription.integration.is_none() {
            " (no usage reader)"
        } else {
            ""
        };
        lines.push(format!(
            "{}: connected via OpenCode{suffix}",
            subscription.label
        ));
    }
    Outcome::text(format!("{}\n", lines.join("\n")))
}

fn command_stats(state: &Arc<AppState>, invocation: &Invocation) -> Outcome {
    let provider = invocation.provider.unwrap_or(ProviderKind::Codex);
    let usage = match call(state, &AppRequest::ReadAccountUsage { provider }) {
        Ok(AppResponse::AccountUsage { usage }) => usage,
        Ok(_) => return Outcome::failure(&Error::provider_error("unexpected stats response")),
        Err(error) => return Outcome::failure(&error),
    };
    if invocation.json {
        return Outcome::json(serde_json::json!({
            "provider": provider,
            "usage": value(&usage),
        }));
    }
    Outcome::text(format!(
        "{}\n",
        format::stats_lines(provider, &usage).join("\n")
    ))
}

fn command_processes(state: &Arc<AppState>, invocation: &Invocation) -> Outcome {
    let insights = match call(state, &AppRequest::ProcessInsights) {
        Ok(AppResponse::ProcessInsights { insights }) => insights,
        Ok(_) => {
            return Outcome::failure(&Error::provider_error("unexpected process response"));
        }
        Err(error) => return Outcome::failure(&error),
    };
    if invocation.json {
        return Outcome::json(serde_json::json!({ "insights": value(&insights) }));
    }
    Outcome::text(format!("{}\n", format::process_lines(&insights).join("\n")))
}

fn command_automation(state: &Arc<AppState>, invocation: &Invocation) -> Outcome {
    if let Some(first) = invocation.args.first() {
        if first != "status" {
            return Outcome::usage("automation supports `status`.");
        }
    }
    let monitors = match call(state, &AppRequest::AutomationState) {
        Ok(AppResponse::Automation { monitors }) => monitors,
        Ok(_) => {
            return Outcome::failure(&Error::provider_error("unexpected automation response"));
        }
        Err(error) => return Outcome::failure(&error),
    };
    let kickoff = match call(state, &AppRequest::KickoffState) {
        Ok(AppResponse::Kickoff { state }) => state,
        Ok(_) => return Outcome::failure(&Error::provider_error("unexpected kickoff response")),
        Err(error) => return Outcome::failure(&error),
    };
    if invocation.json {
        return Outcome::json(serde_json::json!({
            "monitors": value(&monitors),
            "kickoff": value(&kickoff),
        }));
    }
    Outcome::text(format!(
        "{}\n",
        format::automation_lines(&monitors, &kickoff).join("\n")
    ))
}

fn command_service(state: &Arc<AppState>, invocation: &Invocation) -> Outcome {
    match call(state, &AppRequest::AppInfo) {
        Ok(AppResponse::AppInfo { .. }) => {}
        Ok(_) => return Outcome::failure(&Error::provider_error("unexpected app-info response")),
        Err(error) => return Outcome::failure(&error),
    }
    if invocation.json {
        return Outcome::json(serde_json::json!({
            "connected": true,
            "endpoint": "in-process",
        }));
    }
    Outcome::text("Service connected: in-process\n".to_string())
}

fn command_doctor(state: &Arc<AppState>, invocation: &Invocation) -> Outcome {
    let tools = match call(state, &AppRequest::CliDetection) {
        Ok(AppResponse::CliDetections { tools }) => tools,
        Ok(_) => {
            return Outcome::failure(&Error::provider_error("unexpected detection response"));
        }
        Err(error) => return Outcome::failure(&error),
    };
    let providers = match call(state, &AppRequest::ProviderStatus) {
        Ok(AppResponse::ProviderStatuses { providers }) => providers,
        Ok(_) => {
            return Outcome::failure(&Error::provider_error("unexpected provider response"));
        }
        Err(error) => return Outcome::failure(&error),
    };
    let info: AppInfo = match call(state, &AppRequest::AppInfo) {
        Ok(AppResponse::AppInfo { info }) => info,
        Ok(_) => return Outcome::failure(&Error::provider_error("unexpected app-info response")),
        Err(error) => return Outcome::failure(&error),
    };
    if invocation.json {
        return Outcome::json(serde_json::json!({
            "app": value(&info),
            "cliTools": value(&tools),
            "providers": value(&providers),
        }));
    }
    Outcome::text(format!(
        "{}\n",
        format::doctor_lines(&info.app_version, &info.os, &info.arch, &tools, &providers)
            .join("\n")
    ))
}
