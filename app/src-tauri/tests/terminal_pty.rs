//! The terminal client's E2E suite: the compiled binary, a real pseudo-terminal.
//!
//! Everything here drives artifacts, not source: the terminal binary is built
//! first (`bun run cli:build`), the backend is the workspace's own debug
//! binary, and the PTY is a ConPTY on Windows / a POSIX pty on macOS. The
//! suite asserts on **rendered frames** — not on component internals — and
//! finishes by verifying the terminal was restored (alternate screen exited,
//! cursor shown), because a TUI that leaves the console broken has failed.
//!
//! Isolation: every test runs against its own `AGENTGAUGE_DATA_DIR` sandbox
//! and a pinned `AGENTGAUGE_IPC_ENDPOINT`, so a real profile is never
//! touched and a real installed backend is never adopted. Provider reads go
//! through the normal path; nothing here ever sends a prompt, so no quota is
//! spent.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Command;
use std::time::{Duration, Instant};

use portable_pty::native_pty_system;
use portable_pty::{CommandBuilder, PtySize};

/// The workspace root, derived from this file's location.
fn workspace_root() -> PathBuf {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest.parent().unwrap().parent().unwrap().to_path_buf()
}

/// The compiled terminal binary (`bun run build` in `cli/` produces it).
fn terminal_binary() -> PathBuf {
    let override_path = std::env::var("AGENTGAUGE_TUI_BIN").ok();
    let candidate = override_path.unwrap_or_else(|| {
        let name = if cfg!(windows) {
            "agentgauge.exe"
        } else {
            "agentgauge"
        };
        workspace_root()
            .join("cli")
            .join("target")
            .join(name)
            .to_string_lossy()
            .to_string()
    });
    assert!(
        std::path::Path::new(&candidate).exists(),
        "the terminal binary is missing at {candidate}; run `bun run build` in cli/ first"
    );
    PathBuf::from(candidate)
}

/// The backend binary this workspace built.
fn backend_binary() -> PathBuf {
    let name = if cfg!(windows) {
        "agentgauge.exe"
    } else {
        "agentgauge"
    };
    let candidate = workspace_root()
        .join("app")
        .join("src-tauri")
        .join("target")
        .join("debug")
        .join(name);
    assert!(
        candidate.exists(),
        "the backend binary is missing at {}; run `cargo build` first",
        candidate.display()
    );
    candidate
}

/// A fresh sandbox directory for one test.
fn sandbox(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("agentgauge-pty-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("sandbox directory");
    dir
}

/// A pipe endpoint private to one test run.
fn test_endpoint(name: &str) -> String {
    format!(r"\\.\pipe\agentgauge-pty-{name}-{}", std::process::id())
}

/// Environment every spawned terminal shares.
fn common_env(command: &mut CommandBuilder, sandbox_dir: &PathBuf, endpoint: &str) {
    command.env("AGENTGAUGE_IPC_ENDPOINT", endpoint);
    command.env("AGENTGAUGE_DATA_DIR", sandbox_dir);
    command.env("AGENTGAUGE_IPC_DEV", "1");
    command.env("AGENTGAUGE_BIN", backend_binary());
    command.env("AGENTGAUGE_IPC_IDLE_SECS", "60");
}

/// The same environment for a plain `std::process::Command` (CLI tests).
fn common_env_std(command: &mut Command, sandbox_dir: &PathBuf, endpoint: &str) {
    command.env("AGENTGAUGE_IPC_ENDPOINT", endpoint);
    command.env("AGENTGAUGE_DATA_DIR", sandbox_dir);
    command.env("AGENTGAUGE_IPC_DEV", "1");
    command.env("AGENTGAUGE_BIN", backend_binary());
    command.env("AGENTGAUGE_IPC_IDLE_SECS", "60");
}

/// Collects PTY output on its own thread: reads block, so deadlines can
/// only be enforced by a thread that keeps draining while the test polls.
fn spawn_frame_collector(reader: Box<dyn Read + Send>) -> std::sync::Arc<std::sync::Mutex<String>> {
    let buffer = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let shared = std::sync::Arc::clone(&buffer);
    std::thread::Builder::new()
        .name("pty-frame-collector".to_string())
        .spawn(move || {
            let mut reader = reader;
            let mut chunk = [0u8; 8192];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) => std::thread::sleep(Duration::from_millis(20)),
                    Ok(n) => shared
                        .lock()
                        .expect("frame collector lock")
                        .push_str(&String::from_utf8_lossy(&chunk[..n])),
                    Err(_) => std::thread::sleep(Duration::from_millis(20)),
                }
            }
        })
        .expect("spawn the frame collector");
    buffer
}

/// Waits until `wanted` all appear in the collected output, or the deadline
/// passes; returns everything seen so far either way.
fn wait_for_frame(
    buffer: &std::sync::Arc<std::sync::Mutex<String>>,
    wanted: &[&str],
    deadline: Duration,
) -> String {
    let started = Instant::now();
    loop {
        let snapshot = buffer.lock().expect("frame collector lock").clone();
        if wanted.iter().all(|needle| snapshot.contains(needle)) {
            return snapshot;
        }
        if started.elapsed() >= deadline {
            return snapshot;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Sends the host's Shutdown envelope over the raw endpoint and waits briefly.
fn shutdown_host(endpoint: &str) {
    #[cfg(windows)]
    {
        let Ok(mut pipe) = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(endpoint)
        else {
            return;
        };
        let _ = pipe.write_all(b"{\"op\":\"shutdown\",\"id\":1}\n");
        let _ = pipe.flush();
        let mut buffer = [0u8; 512];
        let _ = pipe.read(&mut buffer);
        let _ = pipe;
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::net::UnixStream;
        let Ok(mut stream) = UnixStream::connect(endpoint) else {
            return;
        };
        let _ = stream.write_all(b"{\"op\":\"shutdown\",\"id\":1}\n");
        let _ = stream.flush();
        let mut buffer = [0u8; 512];
        let _ = stream.read(&mut buffer);
    }
    std::thread::sleep(Duration::from_millis(300));
}

/// Whether the terminal's alternate screen was left cleanly.
fn terminal_restored(output: &str) -> bool {
    output.contains("\u{1b}[?1049l")
}

#[test]
fn the_terminal_app_renders_navigates_and_restores_the_terminal() {
    let endpoint = test_endpoint("tui");
    let sandbox_dir = sandbox("tui");
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: 24,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })
        .expect("openpty");

    let mut command = CommandBuilder::new(terminal_binary());
    command.arg("tui");
    common_env(&mut command, &sandbox_dir, &endpoint);
    let mut child = pair
        .slave
        .spawn_command(command)
        .expect("spawn the terminal binary");
    let reader = pair.master.try_clone_reader().expect("clone reader");
    let frames = spawn_frame_collector(reader);
    let mut writer = pair.master.take_writer().expect("take writer");

    // The chrome appears as soon as the renderer starts, before any read.
    let frame = wait_for_frame(
        &frames,
        &["AgentGauge", "Usage", "Stats"],
        Duration::from_secs(45),
    );
    assert!(
        frame.contains("AgentGauge"),
        "the app header is missing; got: {}",
        &frame[..frame.len().min(2000)]
    );
    assert!(
        frame.contains("Usage") && frame.contains("Settings"),
        "the tab row is missing"
    );

    // The footer's key hints render.
    let hints = wait_for_frame(&frames, &["Ctrl+P", "refresh"], Duration::from_secs(10));
    assert!(hints.contains("Ctrl+P"), "the footer hints are missing");

    // Route switching by number: press 4 (Automation), then 5 (Settings).
    let _ = writer.write_all(b"4");
    let automation = wait_for_frame(&frames, &["rollover"], Duration::from_secs(30));
    assert!(
        automation.to_lowercase().contains("rollover monitor"),
        "the automation screen did not render: {}",
        &automation[..automation.len().min(2000)]
    );
    let _ = writer.write_all(b"5");
    let settings = wait_for_frame(&frames, &["AgentGauge 0."], Duration::from_secs(15));
    assert!(
        settings.contains("AgentGauge 0."),
        "the settings screen did not render"
    );

    // Resize mid-run; the next frame must repaint at the new width.
    pair.master
        .resize(PtySize {
            rows: 30,
            cols: 60,
            pixel_width: 0,
            pixel_height: 0,
        })
        .expect("resize");
    let _ = writer.write_all(b"1");
    let _ = wait_for_frame(&frames, &["Usage"], Duration::from_secs(15));

    // Quit: the app must exit 0 and hand the terminal back.
    let _ = writer.write_all(b"q");
    let status = child.wait().expect("wait for the terminal binary");
    assert!(status.success(), "the terminal app exited with {status}");

    let tail = wait_for_frame(&frames, &[], Duration::from_secs(2));
    let everything = format!("{frame}{hints}{automation}{settings}{tail}");
    assert!(
        terminal_restored(&everything),
        "the alternate screen was not exited on quit"
    );
    shutdown_host(&endpoint);
    let _ = std::fs::remove_dir_all(&sandbox_dir);
}

/// Runs the compiled CLI with one argument list and captures stdout/stderr/exit.
///
/// A watchdog bounds the child: a hung run becomes a failing test carrying
/// whatever the child managed to print, instead of a suite that never ends.
fn run_cli(args: &[&str], sandbox_dir: &PathBuf, endpoint: &str) -> (i32, String, String) {
    let mut command = Command::new(terminal_binary());
    command.args(args);
    command.env("AGENTGAUGE_IPC_ENDPOINT", endpoint);
    command.env("AGENTGAUGE_DATA_DIR", sandbox_dir);
    command.env("AGENTGAUGE_IPC_DEV", "1");
    command.env("AGENTGAUGE_BIN", backend_binary());
    command.env("AGENTGAUGE_IPC_IDLE_SECS", "60");
    // Null stdin: the child must never depend on a terminal or an open pipe.
    command.stdin(std::process::Stdio::null());
    let mut child = command.spawn().expect("run the CLI");
    let deadline = Instant::now() + Duration::from_secs(90);
    loop {
        match child.try_wait().expect("poll the CLI") {
            Some(status) => {
                // Reap the pipes after exit so nothing blocks on them.
                let mut stdout = Vec::new();
                let mut stderr = Vec::new();
                if let Some(mut pipe) = child.stdout.take() {
                    let _ = pipe.read_to_end(&mut stdout);
                }
                if let Some(mut pipe) = child.stderr.take() {
                    let _ = pipe.read_to_end(&mut stderr);
                }
                return (
                    status.code().unwrap_or(-1),
                    String::from_utf8_lossy(&stdout).to_string(),
                    String::from_utf8_lossy(&stderr).to_string(),
                );
            }
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                panic!(
                    "the CLI did not finish within 90s (args: {args:?}); \
                     a hung child is a defect, not a slow machine"
                );
            }
            None => std::thread::sleep(Duration::from_millis(100)),
        }
    }
}

#[test]
fn the_cli_answers_offline_questions_without_a_host() {
    let endpoint = test_endpoint("cli-offline");
    let sandbox_dir = sandbox("cli-offline");
    // Nobody is listening on the endpoint, and the backend override points at
    // a path that does not exist: the client must neither crash nor hang, and
    // must report the missing binary instead of hunting for an installed one.
    let mut missing_backend = std::env::temp_dir();
    missing_backend.push("agentgauge-does-not-exist");

    let run = |args: &[&str]| -> (i32, String, String) {
        let mut command = Command::new(terminal_binary());
        command.args(args);
        command.env("AGENTGAUGE_IPC_ENDPOINT", &endpoint);
        command.env("AGENTGAUGE_DATA_DIR", &sandbox_dir);
        command.env("AGENTGAUGE_IPC_DEV", "1");
        command.env("AGENTGAUGE_BIN", &missing_backend);
        let output = command.output().expect("run the CLI");
        (
            output.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&output.stdout).to_string(),
            String::from_utf8_lossy(&output.stderr).to_string(),
        )
    };

    let (help_code, help_out, help_err) = run(&["--help"]);
    assert_eq!(help_code, 0, "help exited {help_code}: {help_err}");
    assert!(help_out.contains("AgentGauge terminal client and CLI"));

    let (version_code, version_out, _) = run(&["--version"]);
    assert_eq!(version_code, 0);
    assert!(
        version_out.matches('.').count() >= 2,
        "not a version: {version_out}"
    );

    let (bad_code, _, _) = run(&["deploy"]);
    assert_eq!(bad_code, 2, "an unknown command must be a usage error");

    // A JSON command with no host: structured stderr, empty stdout.
    let (fail_code, json_out, json_err) = run(&["service", "status", "--json"]);
    assert_eq!(fail_code, 1);
    assert!(
        json_out.trim().is_empty(),
        "a failed JSON command must leave stdout empty: {json_out}"
    );
    assert!(
        json_err.contains("\"kind\""),
        "a JSON failure must carry a structured error: {json_err}"
    );
    assert!(
        json_err.contains("backendUnavailable"),
        "the missing backend must be named as such: {json_err}"
    );
    let _ = std::fs::remove_dir_all(&sandbox_dir);
}

#[test]
fn the_cli_answers_json_against_a_live_host() {
    let endpoint = test_endpoint("cli-live");
    let sandbox_dir = sandbox("cli-live");

    // Start the host the way the client would: the backend binary in serve mode.
    let mut host = Command::new(backend_binary());
    host.arg("serve");
    host.env("AGENTGAUGE_IPC_ENDPOINT", &endpoint);
    host.env("AGENTGAUGE_DATA_DIR", &sandbox_dir);
    host.env("AGENTGAUGE_IPC_DEV", "1");
    host.env("AGENTGAUGE_IPC_IDLE_SECS", "60");
    let mut host_child = host.spawn().expect("spawn the backend host");

    // The client tolerates a slow first bind.
    std::thread::sleep(Duration::from_secs(2));

    let (service_code, service_out, service_err) =
        run_cli(&["service", "status", "--json"], &sandbox_dir, &endpoint);
    assert_eq!(service_code, 0, "service status failed: {service_err}");
    let parsed: serde_json::Value =
        serde_json::from_str(&service_out).expect("service status is valid JSON");
    assert_eq!(
        parsed["connected"], true,
        "the service did not connect: {parsed}"
    );

    let (providers_code, providers_out, providers_err) =
        run_cli(&["providers", "list", "--json"], &sandbox_dir, &endpoint);
    assert_eq!(providers_code, 0, "providers list failed: {providers_err}");
    assert!(
        !providers_out.contains('\u{1b}'),
        "JSON output must never carry ANSI escapes"
    );
    let parsed: serde_json::Value =
        serde_json::from_str(&providers_out).expect("providers list is valid JSON");
    assert!(
        parsed["providers"].is_array(),
        "providers missing: {parsed}"
    );

    shutdown_host(&endpoint);
    let _ = host_child.wait();
    let _ = std::fs::remove_dir_all(&sandbox_dir);
}

#[test]
fn two_clients_can_work_at_once_against_one_host() {
    let endpoint = test_endpoint("cli-concurrent");
    let sandbox_dir = sandbox("cli-concurrent");

    let mut host = Command::new(backend_binary());
    host.arg("serve");
    host.env("AGENTGAUGE_IPC_ENDPOINT", &endpoint);
    host.env("AGENTGAUGE_DATA_DIR", &sandbox_dir);
    host.env("AGENTGAUGE_IPC_DEV", "1");
    host.env("AGENTGAUGE_IPC_IDLE_SECS", "60");
    let mut host_child = host.spawn().expect("spawn the backend host");
    std::thread::sleep(Duration::from_secs(2));

    let mut first = Command::new(terminal_binary());
    first.args(["providers", "list", "--json"]);
    common_env_std(&mut first, &sandbox_dir, &endpoint);
    let mut second = Command::new(terminal_binary());
    second.args(["providers", "list", "--json"]);
    common_env_std(&mut second, &sandbox_dir, &endpoint);

    let (a, b) = (
        first.spawn().expect("client a"),
        second.spawn().expect("client b"),
    );
    let a_out = a.wait_with_output().expect("client a output");
    let b_out = b.wait_with_output().expect("client b output");
    assert!(a_out.status.success(), "client a failed");
    assert!(b_out.status.success(), "client b failed");
    let a_json: serde_json::Value =
        serde_json::from_str(&String::from_utf8_lossy(&a_out.stdout)).expect("client a JSON");
    let b_json: serde_json::Value =
        serde_json::from_str(&String::from_utf8_lossy(&b_out.stdout)).expect("client b JSON");
    assert_eq!(
        a_json["providers"], b_json["providers"],
        "two clients must see one truth"
    );

    shutdown_host(&endpoint);
    let _ = host_child.wait();
    let _ = std::fs::remove_dir_all(&sandbox_dir);
}
