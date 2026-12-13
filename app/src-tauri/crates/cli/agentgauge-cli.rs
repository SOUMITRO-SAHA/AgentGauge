//! The Windows console carrier for the terminal client.
//!
//! A `windows_subsystem = "windows"` process cannot own a terminal: its
//! standard streams are detached and raw input is unavailable, so the
//! desktop binary's terminal subcommands work from launchers that attach a
//! console but not from a shell that waits on the process. This console
//! binary runs the identical entry points. On macOS and Linux the desktop
//! binary dispatches the subcommands itself and this carrier is unused.

fn main() {
    std::process::exit(agentgauge_lib::run_cli_entry());
}
