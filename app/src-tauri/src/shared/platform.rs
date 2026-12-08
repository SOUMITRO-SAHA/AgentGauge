//! Host-platform facts shared by the modules that need to name the OS.

use std::process::Command;

/// The host OS version on whichever platform exposes one, e.g. `"15.3.1"` on
/// macOS 15.3.1 or `"10.0.26200"` on Windows. `None` when the platform does
/// not report a usable version, which callers treat as unknown — never as a
/// guess.
pub fn os_version() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        macos_version()
    }
    #[cfg(target_os = "windows")]
    {
        windows_version()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

/// The macOS product version, e.g. `"15.3.1"` on macOS 15.3.1.
///
/// Read through `sw_vers` rather than `uname`, whose Darwin kernel version does
/// not map cleanly onto the marketing release — and guessing that mapping wrong
/// would produce a wrong minimum-version verdict. `None` off macOS, where the
/// command does not exist.
pub fn macos_version() -> Option<String> {
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
    #[cfg(target_os = "macos")]
    {
        let output = Command::new("sw_vers")
            .arg("-productVersion")
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let version = String::from_utf8(output.stdout).ok()?;
        let version = version.trim();
        if version.is_empty() {
            return None;
        }
        Some(version.to_string())
    }
}

/// The Windows version from the command processor's `ver` banner, e.g.
/// `"10.0.26200"`.
///
/// Windows has no `sw_vers` equivalent in every shell, but `cmd /C ver` is
/// part of every installation and prints
/// `Microsoft Windows [Version 10.0.26200.8899]`. Only the bracketed build
/// number is kept; anything unparseable is unknown, not a guess.
#[cfg(target_os = "windows")]
pub fn windows_version() -> Option<String> {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let output = Command::new("cmd")
        .args(["/D", "/C", "ver"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_windows_version(&String::from_utf8_lossy(&output.stdout))
}

/// Extracts the version inside `[Version …]` from a `ver` banner.
#[cfg(any(target_os = "windows", test))]
pub fn parse_windows_version(banner: &str) -> Option<String> {
    let start = banner.find("[Version ")? + "[Version ".len();
    let end = banner[start..].find(']')? + start;
    let version = banner[start..end].trim();
    if version.is_empty() || !version.chars().all(|ch| ch.is_ascii_digit() || ch == '.') {
        return None;
    }
    Some(version.to_string())
}

#[cfg(test)]
mod tests {
    use super::parse_windows_version;

    #[test]
    fn a_ver_banner_yields_its_bracketed_version() {
        assert_eq!(
            parse_windows_version("\r\nMicrosoft Windows [Version 10.0.26200.8899]\r\n"),
            Some("10.0.26200.8899".to_string())
        );
        assert_eq!(
            parse_windows_version("Microsoft Windows [Version 10.0.19045.4780]"),
            Some("10.0.19045.4780".to_string())
        );
    }

    #[test]
    fn a_banner_without_a_version_is_unknown() {
        assert_eq!(parse_windows_version("Microsoft Windows"), None);
        assert_eq!(parse_windows_version(""), None);
        assert_eq!(parse_windows_version("[Version ]"), None);
        assert_eq!(parse_windows_version("[Version beta]"), None);
    }
}
