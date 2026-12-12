//! The single background registration for widget reads and opted-in automation.
//!
//! macOS registers a LaunchAgent with launchd; Windows registers a Task
//! Scheduler task that starts at logon. Both run this same binary headless
//! with the `background-service` argument, and both are skipped for the
//! sandboxed e2e binary, which must never register a real login item.

#[cfg(target_os = "macos")]
use std::fs;
use std::path::Path;
#[cfg(target_os = "macos")]
use std::path::PathBuf;
use std::process::{Command, Stdio};
#[cfg(target_os = "macos")]
use std::time::Duration;

use crate::shared::error::{Error, ErrorKind};

#[cfg(debug_assertions)]
pub const AGENT_LABEL: &str = "com.soumitrasaha.agentgauge.widgetdev.background";
#[cfg(not(debug_assertions))]
pub const AGENT_LABEL: &str = "com.soumitrasaha.agentgauge.background";

#[cfg(all(target_os = "macos", debug_assertions))]
const PREVIOUS_KICKOFF_LABEL: &str = "com.soumitrasaha.agentgauge.widgetdev.kickoff";
#[cfg(all(target_os = "macos", not(debug_assertions)))]
const PREVIOUS_KICKOFF_LABEL: &str = "com.soumitrasaha.agentgauge.kickoff";

#[cfg(all(target_os = "macos", debug_assertions))]
const PREVIOUS_REFRESH_LABEL: &str = "com.soumitrasaha.agentgauge.widgetdev.refresh";
#[cfg(all(target_os = "macos", not(debug_assertions)))]
const PREVIOUS_REFRESH_LABEL: &str = "com.soumitrasaha.agentgauge.refresh";

#[cfg(all(windows, debug_assertions))]
pub const TASK_NAME: &str = "AgentGaugeBackgroundDev";
#[cfg(all(windows, not(debug_assertions)))]
pub const TASK_NAME: &str = "AgentGaugeBackground";

#[cfg(target_os = "macos")]
fn home() -> Option<PathBuf> {
    crate::shared::app_support::home_directory()
}

#[cfg(target_os = "macos")]
fn plist(home: &Path, label: &str) -> PathBuf {
    home.join("Library/LaunchAgents")
        .join(format!("{label}.plist"))
}

#[cfg(target_os = "macos")]
fn uid() -> Result<String, Error> {
    let output = Command::new("id").arg("-u").output().map_err(|error| {
        Error::storage(format!("Could not determine the current user: {error}"))
    })?;
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg(target_os = "macos")]
fn launchctl(args: &[&str]) -> Result<String, Error> {
    let output = Command::new("launchctl")
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|error| Error::storage(format!("Could not contact launchd: {error}")))?;
    if !output.status.success() {
        return Err(Error::new(
            ErrorKind::ProviderError,
            format!(
                "launchctl {} failed: {}",
                args.first().unwrap_or(&""),
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[allow(dead_code)]
pub fn plist_xml(executable: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict>\
         <key>Label</key><string>{AGENT_LABEL}</string>\
         <key>ProgramArguments</key><array><string>{}</string><string>background-service</string></array>\
         <key>EnvironmentVariables</key><dict>\
         <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>\
         </dict>\
         <key>RunAtLoad</key><true/>\
         <key>KeepAlive</key><true/>\
         <key>ProcessType</key><string>Background</string>\
         </dict></plist>",
        escape(executable)
    )
}

/// Whether the platform has an external background service to own the
/// automation polling instead of the GUI process.
///
/// macOS always delegates, as it always has: registration is attempted at
/// startup and a bundled install gets its LaunchAgent. Windows delegates
/// only once its logon task is registered *and* the service process is
/// actually running (holding the single-instance mutex); registration in
/// setup verifies the start, so a task whose service never came up leaves
/// the GUI polling in-process rather than enabled monitors permanently
/// silent. A debug build pointed at a sandbox data directory delegates
/// like macOS does there: the sandboxed binary registers no service, and
/// the GUI must not spawn in-process tickers against the sandbox (or,
/// worse, real providers) during e2e. Other platforms poll in-process.
pub fn external_service_available() -> bool {
    #[cfg(target_os = "macos")]
    {
        true
    }
    #[cfg(target_os = "windows")]
    {
        #[cfg(debug_assertions)]
        if std::env::var_os("AGENTGAUGE_DATA_DIR").is_some() {
            return true;
        }
        windows_should_delegate(is_installed(), super::is_service_running())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        false
    }
}

#[cfg(any(windows, test))]
fn windows_should_delegate(installed: bool, running: bool) -> bool {
    installed && running
}

pub fn is_installed() -> bool {
    #[cfg(target_os = "macos")]
    {
        home().is_some_and(|home| plist(&home, AGENT_LABEL).is_file())
    }
    #[cfg(target_os = "windows")]
    {
        run_schtasks(&["/Query", "/TN", TASK_NAME]).is_ok()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        false
    }
}

pub fn install(executable: &Path) -> Result<(), Error> {
    #[cfg(target_os = "macos")]
    {
        install_macos(executable)
    }
    #[cfg(target_os = "windows")]
    {
        install_windows(executable)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = executable;
        Err(Error::invalid_request(
            "The background service is not available on this platform.",
        ))
    }
}

#[cfg(target_os = "macos")]
fn install_macos(executable: &Path) -> Result<(), Error> {
    #[cfg(debug_assertions)]
    if std::env::var_os("AGENTGAUGE_DATA_DIR").is_some() {
        return Ok(());
    }
    let Some(contents) = executable.parent().and_then(Path::parent) else {
        return Ok(());
    };
    if !contents.join("PlugIns/AIStatsWidget.appex").is_dir() {
        return Ok(());
    }
    if is_installed() {
        return Ok(());
    }
    let home =
        home().ok_or_else(|| Error::storage("No home directory for the background service."))?;
    let path = plist(&home, AGENT_LABEL);
    let domain = format!("gui/{}", uid()?);
    let target = format!("{domain}/{AGENT_LABEL}");
    let xml = plist_xml(&executable.to_string_lossy());
    let installed = fs::read_to_string(&path).ok().as_deref() == Some(xml.as_str());
    if !installed {
        fs::create_dir_all(path.parent().expect("LaunchAgents parent")).map_err(|error| {
            Error::storage(format!("Could not create LaunchAgents directory: {error}"))
        })?;
        let _ = launchctl(&["bootout", &target]);
        let temporary = path.with_extension("plist.tmp");
        fs::write(&temporary, xml)
            .and_then(|()| fs::rename(&temporary, &path))
            .map_err(|error| {
                Error::storage(format!("Could not save background registration: {error}"))
            })?;
    }
    if launchctl(&["print", &target]).is_err() {
        launchctl(&["bootstrap", &domain, &path.to_string_lossy()])?;
    }
    let mut running = false;
    for _ in 0..20 {
        if let Ok(status) = launchctl(&["print", &target]) {
            if status
                .lines()
                .any(|line| line.trim_start().starts_with("pid = "))
            {
                running = true;
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    if !running {
        return Err(Error::storage("The replacement background service did not start; previous login jobs were left intact."));
    }
    for label in [PREVIOUS_KICKOFF_LABEL, PREVIOUS_REFRESH_LABEL] {
        let previous = plist(&home, label);
        if previous.is_file() {
            let _ = launchctl(&["bootout", &format!("{domain}/{label}")]);
            fs::remove_file(previous).map_err(|error| {
                Error::storage(format!(
                    "Could not remove the previous background registration: {error}"
                ))
            })?;
        }
    }
    let autostart = home.join("Library/LaunchAgents/AgentGauge.plist");
    if fs::read_to_string(&autostart).ok().is_some_and(|xml| {
        xml.contains("<string>AgentGauge</string>") && xml.contains("agentgauge</string>")
    }) {
        let _ = launchctl(&["bootout", &format!("{domain}/AgentGauge")]);
        fs::remove_file(autostart).map_err(|error| {
            Error::storage(format!(
                "Could not remove the old desktop autostart: {error}"
            ))
        })?;
    }
    Ok(())
}

#[cfg(windows)]
fn run_schtasks(args: &[&str]) -> Result<String, Error> {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let output = Command::new("schtasks.exe")
        .args(args)
        .stdin(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|error| Error::storage(format!("Could not contact Task Scheduler: {error}")))?;
    if !output.status.success() {
        return Err(Error::new(
            ErrorKind::ProviderError,
            format!(
                "schtasks {} failed: {}",
                args.first().unwrap_or(&""),
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(windows)]
fn task_runs_executable(executable: &Path) -> bool {
    let Ok(listing) = run_schtasks(&["/Query", "/TN", TASK_NAME, "/V", "/FO", "LIST"]) else {
        return false;
    };
    let needle = executable.to_string_lossy().to_lowercase();
    listing.to_lowercase().contains(&needle)
}

/// The PowerShell script that registers the logon task.
///
/// `schtasks.exe /Create /SC ONLOGON` demands elevation on current Windows
/// builds, which an ordinary first launch cannot assume; the
/// `Register-ScheduledTask` cmdlet creates the same task unelevated. The
/// trigger needs an explicit `-User` — without one the registration is
/// denied — and the execution-time limit must be zeroed, or the default
/// three-day limit would eventually kill the resident service.
#[cfg(windows)]
pub fn registration_script(executable: &Path) -> String {
    let exe = executable.to_string_lossy().replace('\'', "''");
    format!(
        "$action = New-ScheduledTaskAction -Execute '{exe}' -Argument 'background-service'; \
         $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME; \
         $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries \
         -DontStopIfGoingOnBatteries -StartWhenAvailable \
         -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 \
         -RestartInterval (New-TimeSpan -Minutes 1); \
         Register-ScheduledTask -TaskName '{TASK_NAME}' -Action $action \
         -Trigger $trigger -Settings $settings -Force | Out-Null"
    )
}

#[cfg(windows)]
fn register_task(executable: &Path) -> Result<(), Error> {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let script = registration_script(executable);
    let encoded = encode_utf16le_base64(&script);
    let output = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
        .stdin(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|error| Error::storage(format!("Could not contact Task Scheduler: {error}")))?;
    if !output.status.success() {
        return Err(Error::new(
            ErrorKind::ProviderError,
            format!(
                "Register-ScheduledTask failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn encode_utf16le_base64(text: &str) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut bytes = Vec::with_capacity(text.len() * 2);
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let combined = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        encoded.push(ALPHABET[(combined >> 18) as usize & 63] as char);
        encoded.push(ALPHABET[(combined >> 12) as usize & 63] as char);
        encoded.push(if chunk.len() > 1 {
            ALPHABET[(combined >> 6) as usize & 63] as char
        } else {
            '='
        });
        encoded.push(if chunk.len() > 2 {
            ALPHABET[combined as usize & 63] as char
        } else {
            '='
        });
    }
    encoded
}

/// Registers the logon task for this executable if needed, starts it, and
/// verifies the service process actually claimed the single-instance
/// mutex — the same start verification the macOS installer performs
/// against launchd. A task that never comes up is an error here so the
/// caller falls back to in-process polling instead of delegating to a
/// dead service.
#[cfg(windows)]
fn install_windows(executable: &Path) -> Result<(), Error> {
    #[cfg(debug_assertions)]
    if std::env::var_os("AGENTGAUGE_DATA_DIR").is_some() {
        return Ok(());
    }
    let already_installed = is_installed();
    let current = already_installed && task_runs_executable(executable);
    if already_installed && !current {
        let _ = run_schtasks(&["/End", "/TN", TASK_NAME]);
    }
    if !current {
        register_task(executable)?;
    }
    let _ = run_schtasks(&["/Run", "/TN", TASK_NAME]);
    for _ in 0..20 {
        if super::is_service_running() {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    Err(Error::storage(
        "The background service task was registered but the service did not start.",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_resident_headless_registration_has_no_second_timer_or_window() {
        let xml = plist_xml("/Applications/A&B.app/Contents/MacOS/agentgauge");
        assert!(xml.contains("A&amp;B.app"));
        assert!(xml.contains("<string>background-service</string>"));
        assert!(xml.contains("<key>KeepAlive</key><true/>"));
        assert!(!xml.contains("StartInterval"));
        assert!(!xml.contains("WatchPaths"));
        assert!(!xml.contains("kickoff-worker"));
        assert!(!xml.contains("widget-refresh-worker"));
    }

    #[test]
    fn windows_delegation_requires_a_registered_task_and_a_running_service() {
        assert!(super::windows_should_delegate(true, true));
        assert!(!super::windows_should_delegate(true, false));
        assert!(!super::windows_should_delegate(false, true));
        assert!(!super::windows_should_delegate(false, false));
    }

    #[cfg(windows)]
    #[test]
    fn the_registration_script_names_the_task_trigger_and_service_mode() {
        let script = registration_script(Path::new(r"C:\Program Files\AgentGauge\agentgauge.exe"));
        assert!(script.contains("Register-ScheduledTask"));
        assert!(script.contains("-AtLogOn -User $env:USERNAME"));
        assert!(script.contains(r"New-ScheduledTaskAction -Execute 'C:\Program Files\AgentGauge\agentgauge.exe' -Argument 'background-service'"));
        assert!(script.contains(&format!("-TaskName '{TASK_NAME}'")));
        assert!(script.contains("-ExecutionTimeLimit ([TimeSpan]::Zero)"));
    }
}
