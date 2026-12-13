//! Argument parsing for the terminal client.
//!
//! The grammar mirrors the former TypeScript CLI exactly: flags may appear
//! before or after the command, the first non-flag token names the command,
//! and `--provider` / `--days` take values. Parsing never touches the
//! backend, so help, version, and usage errors answer offline.

use agentgauge_core::domain::ProviderKind;

/// Every command the CLI answers to, plus the interactive launch.
pub const COMMANDS: [&str; 11] = [
    "status",
    "usage",
    "providers",
    "stats",
    "processes",
    "automation",
    "service",
    "doctor",
    "help",
    "version",
    "tui",
];

/// The process exit codes the CLI contract promises.
pub const EXIT_OK: i32 = 0;
/// A runtime failure (backend answered with an error, or state unavailable).
pub const EXIT_FAILURE: i32 = 1;
/// A usage error (unknown command, bad flag value).
pub const EXIT_USAGE: i32 = 2;

/// One parsed invocation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    /// The command token, or empty for a bare invocation.
    pub command: String,
    /// Positional tokens after the command (e.g. `list`, `status`).
    pub args: Vec<String>,
    /// `--json`: machine-readable stdout.
    pub json: bool,
    /// `--watch`: refresh in place until interrupted (usage only).
    pub watch: bool,
    /// `--provider NAME`, after validation.
    pub provider: Option<ProviderKind>,
    /// `--days N`, validated positive; accepted for grammar compatibility.
    pub days: Option<u64>,
    /// `--help` / `-h` seen anywhere.
    pub help: bool,
    /// `--version` / `-V` seen anywhere.
    pub version: bool,
    /// The first parse problem, if any; reported as a usage error.
    pub parse_error: Option<String>,
}

impl Invocation {
    fn blank() -> Self {
        Self {
            command: String::new(),
            args: Vec::new(),
            json: false,
            watch: false,
            provider: None,
            days: None,
            help: false,
            version: false,
            parse_error: None,
        }
    }
}

/// Resolves a provider argument, rejecting unknown names at the boundary.
pub fn provider_from_str(value: &str) -> Option<ProviderKind> {
    match value {
        "codex" => Some(ProviderKind::Codex),
        "zai" => Some(ProviderKind::Zai),
        "minimax" => Some(ProviderKind::Minimax),
        "kimi" => Some(ProviderKind::Kimi),
        "antigravity" => Some(ProviderKind::Antigravity),
        _ => None,
    }
}

/// Whether an argv (without the executable name) should be claimed by the
/// terminal client rather than falling through to the desktop app. Bare
/// invocation claims nothing: the desktop binary launches the GUI.
pub fn is_terminal_invocation(argv: &[String]) -> bool {
    match argv.first().map(String::as_str) {
        Some(first) => {
            COMMANDS.contains(&first)
                || matches!(
                    first,
                    "--help" | "-h" | "--version" | "-V" | "--json" | "--watch"
                )
        }
        None => false,
    }
}

/// Parses argv (without the executable name) into an [`Invocation`].
pub fn parse(argv: &[String]) -> Invocation {
    let mut invocation = Invocation::blank();
    let mut index = 0;
    while index < argv.len() {
        let arg = &argv[index];
        match arg.as_str() {
            "--json" => invocation.json = true,
            "--watch" => invocation.watch = true,
            "--help" | "-h" => invocation.help = true,
            "--version" | "-V" => invocation.version = true,
            "--provider" | "-p" => {
                let value = argv.get(index + 1);
                match value {
                    Some(value) => {
                        index += 1;
                        match provider_from_str(value) {
                            Some(kind) => invocation.provider = Some(kind),
                            None => {
                                invocation.parse_error.get_or_insert_with(|| {
                                    format!("\"{value}\" is not a provider this build reads.")
                                });
                            }
                        }
                    }
                    None => {
                        invocation
                            .parse_error
                            .get_or_insert_with(|| "--provider requires a value".to_string());
                    }
                }
            }
            "--days" | "-d" => match argv.get(index + 1) {
                Some(value) => {
                    index += 1;
                    match value.parse::<u64>() {
                        Ok(days) if days > 0 => invocation.days = Some(days),
                        _ => {
                            invocation.parse_error.get_or_insert_with(|| {
                                "--days requires a positive number".to_string()
                            });
                        }
                    }
                }
                None => {
                    invocation
                        .parse_error
                        .get_or_insert_with(|| "--days requires a positive number".to_string());
                }
            },
            _ => {
                if invocation.command.is_empty() {
                    invocation.command = arg.clone();
                } else {
                    invocation.args.push(arg.clone());
                }
            }
        }
        index += 1;
    }
    invocation
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|part| part.to_string()).collect()
    }

    #[test]
    fn flags_may_precede_the_command() {
        let parsed = parse(&argv(&["--json", "status"]));
        assert_eq!(parsed.command, "status");
        assert!(parsed.json);
        assert_eq!(parsed.parse_error, None);
    }

    #[test]
    fn a_provider_flag_takes_its_value() {
        let parsed = parse(&argv(&["usage", "--provider", "antigravity"]));
        assert_eq!(parsed.command, "usage");
        assert_eq!(parsed.provider, Some(ProviderKind::Antigravity));
    }

    #[test]
    fn an_unknown_provider_is_a_parse_error() {
        let parsed = parse(&argv(&["usage", "--provider", "evil"]));
        assert!(parsed.parse_error.is_some());
    }

    #[test]
    fn a_missing_provider_value_is_a_parse_error() {
        let parsed = parse(&argv(&["usage", "--provider"]));
        assert!(parsed.parse_error.is_some());
    }

    #[test]
    fn positional_tokens_after_the_command_are_args() {
        let parsed = parse(&argv(&["providers", "list"]));
        assert_eq!(parsed.args, vec!["list".to_string()]);
    }

    #[test]
    fn bare_invocation_claims_no_command() {
        let parsed = parse(&argv(&[]));
        assert!(parsed.command.is_empty());
        assert!(!is_terminal_invocation(&argv(&[])));
    }

    #[test]
    fn version_and_help_are_claimed_by_the_terminal_client() {
        assert!(is_terminal_invocation(&argv(&["--version"])));
        assert!(is_terminal_invocation(&argv(&["-h"])));
        assert!(is_terminal_invocation(&argv(&["tui"])));
        assert!(is_terminal_invocation(&argv(&["status"])));
        assert!(!is_terminal_invocation(&argv(&["background-service"])));
    }
}
