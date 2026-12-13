//! The terminal client's E2E suite: a real pseudo-terminal, the real binary.
//!
//! Everything here drives artifacts: the Rust `agentgauge-cli` binary this
//! workspace builds (`src/bin/agentgauge-cli.rs`, the same entry points the
//! desktop binary dispatches). The PTY is a ConPTY on Windows / a POSIX pty
//! on macOS, and the suite asserts on **rendered frames** — finishing by
//! verifying the terminal was restored (alternate screen exited), because a
//! TUI that leaves the console broken has failed.
//!
//! Isolation: every test runs against its own `AGENTGAUGE_DATA_DIR` sandbox,
//! so a real profile is never touched. Provider reads go through the normal
//! path; nothing here ever sends a prompt, so no quota is spent.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use portable_pty::native_pty_system;
use portable_pty::{CommandBuilder, PtySize};

/// The compiled Rust terminal binary, as cargo built it for this test run.
fn terminal_binary() -> PathBuf {
    if let Ok(override_path) = std::env::var("AGENTGAUGE_TUI_BIN") {
        return PathBuf::from(override_path);
    }
    if let Some(built) = option_env!("CARGO_BIN_EXE_agentgauge-cli") {
        return PathBuf::from(built);
    }
    let name = if cfg!(windows) {
        "agentgauge-cli.exe"
    } else {
        "agentgauge-cli"
    };
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("debug")
        .join(name)
}

/// A fresh sandbox directory for one test.
fn sandbox(name: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("agentgauge-rust-pty-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("sandbox directory");
    dir
}

fn main_binary() -> PathBuf {
    terminal_binary()
}

#[test]
fn the_rust_cli_answers_json_and_rejects_usage_errors() {
    let dir = sandbox("cli");
    let binary = main_binary();
    assert!(
        binary.exists(),
        "the Rust CLI binary is missing at {}; cargo test builds it",
        binary.display()
    );
    let run = |args: &[&str]| {
        let mut command = Command::new(&binary);
        command
            .args(args)
            .env("AGENTGAUGE_DATA_DIR", &dir)
            .env("TERM", "xterm-256color");
        command.output().expect("run the CLI")
    };

    let version = run(&["--version"]);
    assert!(
        version.status.success(),
        "version exit: {:?}",
        version.status
    );
    assert_eq!(String::from_utf8_lossy(&version.stdout).trim(), "0.3.0");

    let service = run(&["service", "status", "--json"]);
    assert!(
        service.status.success(),
        "service exit: {:?}",
        service.status
    );
    let service_text = String::from_utf8_lossy(&service.stdout);
    assert!(!service_text.contains('\u{1b}'), "zero ANSI in JSON stdout");
    let service_json: serde_json::Value =
        serde_json::from_slice(&service.stdout).expect("service JSON parses");
    assert_eq!(service_json["connected"], true);

    let usage = run(&["usage", "--provider", "antigravity", "--json"]);
    assert!(usage.status.success(), "usage exit: {:?}", usage.status);
    let usage_text = String::from_utf8_lossy(&usage.stdout);
    assert!(
        !usage_text.contains('\u{1b}'),
        "zero ANSI in usage JSON stdout"
    );
    let usage_json: serde_json::Value =
        serde_json::from_slice(&usage.stdout).expect("usage JSON parses");
    let snapshots = usage_json["snapshots"]
        .as_array()
        .expect("snapshots is an array");
    assert_eq!(snapshots.len(), 1);
    assert_eq!(snapshots[0]["provider"], "antigravity");
    // The pools must survive JSON: windows and/or quotaGroups are present
    // whenever the reading itself succeeded.
    if snapshots[0]["freshness"] == "live" {
        assert!(
            snapshots[0]["windows"]
                .as_array()
                .is_some_and(|w| !w.is_empty())
                || snapshots[0]["quotaGroups"]
                    .as_array()
                    .is_some_and(|g| !g.is_empty()),
            "live Antigravity reading must carry windows or quotaGroups: {}",
            snapshots[0]
        );
    }

    let unknown = run(&["bogus-command"]);
    assert_eq!(unknown.status.code(), Some(2), "usage errors exit 2");
    assert!(String::from_utf8_lossy(&unknown.stdout).contains("Unknown command"));

    let _ = std::fs::remove_dir_all(&dir);
}

/// Collects PTY output on its own thread: reads block, so deadlines can
/// only be enforced by a thread that keeps draining while the test polls.
///
/// The collector also does the terminal's own job: crossterm asks the
/// terminal for its cursor position with `CSI 6 n`, and a real terminal
/// answers immediately. ConPTY does not, so the harness replies from here.
fn spawn_frame_collector(
    reader: Box<dyn Read + Send>,
    responses: std::sync::mpsc::Sender<Vec<u8>>,
) -> Arc<Mutex<String>> {
    let buffer = Arc::new(Mutex::new(String::new()));
    let shared = Arc::clone(&buffer);
    std::thread::Builder::new()
        .name("pty-frame-collector".to_string())
        .spawn(move || {
            let mut reader = reader;
            let mut chunk = [0u8; 8192];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) => std::thread::sleep(Duration::from_millis(20)),
                    Ok(n) => {
                        let bytes = &chunk[..n];
                        if bytes.windows(4).any(|window| window == b"\x1b[6n") {
                            let _ = responses.send(b"\x1b[1;1R".to_vec());
                        }
                        if let Ok(mut guard) = shared.lock() {
                            guard.push_str(&String::from_utf8_lossy(bytes));
                            if guard.len() > 512 * 1024 {
                                let drain_at = guard.len() - 256 * 1024;
                                guard.drain(..drain_at);
                            }
                        }
                    }
                    Err(_) => return,
                }
            }
        })
        .expect("collector thread");
    buffer
}

fn wait_for_frames(frames: &Arc<Mutex<String>>, needles: &[&str], budget: Duration) -> bool {
    let deadline = Instant::now() + budget;
    loop {
        {
            let text = frames.lock().expect("frames lock");
            if needles.iter().all(|needle| text.contains(needle)) {
                return true;
            }
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn the_rust_terminal_app_renders_navigates_and_restores_the_terminal() {
    let dir = sandbox("tui");
    let binary = main_binary();
    assert!(
        binary.exists(),
        "the Rust CLI binary is missing at {}; cargo test builds it",
        binary.display()
    );

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: 40,
            cols: 120,
            pixel_width: 0,
            pixel_height: 0,
        })
        .expect("open pty");

    let mut command = CommandBuilder::new(&binary);
    command.arg("tui");
    command.env("AGENTGAUGE_DATA_DIR", &dir);
    command.env("TERM", "xterm-256color");
    let mut child = pair.slave.spawn_command(command).expect("spawn tui");

    let reader = pair.master.try_clone_reader().expect("pty reader");
    let (response_tx, response_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let frames = spawn_frame_collector(reader, response_tx);
    let writer = Arc::new(Mutex::new(pair.master.take_writer().expect("pty writer")));
    let responder_writer = Arc::clone(&writer);
    std::thread::spawn(move || {
        while let Ok(bytes) = response_rx.recv() {
            if let Ok(mut guard) = responder_writer.lock() {
                let _ = guard.write_all(&bytes);
                let _ = guard.flush();
            }
        }
    });

    let send = |writer: &Arc<Mutex<Box<dyn Write + Send>>>, bytes: &[u8]| {
        let mut guard = writer.lock().expect("writer lock");
        guard.write_all(bytes).expect("write key");
        guard.flush().expect("flush key");
    };

    assert!(
        wait_for_frames(
            &frames,
            &["Usage", "Stats", "Settings", "Ctrl+P", "connected"],
            Duration::from_secs(60)
        ),
        "the Usage screen chrome never rendered; frames tail:\n{}",
        frames_tail(&frames)
    );
    assert!(
        frames.lock().expect("frames").contains("▶Usage◀"),
        "the active tab marker is missing; frames tail:\n{}",
        frames_tail(&frames)
    );

    send(&writer, b"4");
    assert!(
        wait_for_frames(&frames, &["Rollover monitors"], Duration::from_secs(60)),
        "the Automation screen never rendered; frames tail:\n{}",
        frames_tail(&frames)
    );

    // The help overlay (the palette's Ctrl+P cannot travel through ConPTY:
    // 0x11 is XON flow control and is swallowed before the app sees it; the
    // palette is covered by unit tests and live `hc` verification).
    send(&writer, b"?");
    assert!(
        wait_for_frames(&frames, &["Keyboard", "Ctrl+P"], Duration::from_secs(15)),
        "the help overlay never rendered; frames tail:\n{}",
        frames_tail(&frames)
    );
    send(&writer, b"\x1b");

    send(&writer, b"5");
    assert!(
        wait_for_frames(&frames, &["AgentGauge 0."], Duration::from_secs(60)),
        "the Settings screen never rendered; frames tail:\n{}",
        frames_tail(&frames)
    );

    send(&writer, b"q");
    let deadline = Instant::now() + Duration::from_secs(30);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(100));
            }
            Ok(None) => panic!(
                "the TUI did not exit after q; frames tail:\n{}",
                frames_tail(&frames)
            ),
            Err(error) => panic!("waiting on the TUI failed: {error}"),
        }
    };
    assert!(status.success(), "clean quit exits 0, got {status:?}");
    assert!(
        frames.lock().expect("frames").contains("\u{1b}[?1049l"),
        "the alternate screen was not left on quit; frames tail:\n{}",
        frames_tail(&frames)
    );

    let _ = std::fs::remove_dir_all(&dir);
}

fn frames_tail(frames: &Arc<Mutex<String>>) -> String {
    let text = frames.lock().expect("frames lock").clone();
    let start = text.floor_char_boundary(text.len().saturating_sub(1200));
    text[start..].to_string()
}
