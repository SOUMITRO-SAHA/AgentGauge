//! The active application-support location and the one-time path migration.

use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static MIGRATION_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// The user's home directory, or `None` when the platform exposes none.
///
/// `HOME` is the Unix answer; a Windows GUI process inherits `USERPROFILE`
/// instead and usually has no `HOME` at all, so both names are read, in that
/// order. Only an absolute value counts — a relative or empty home would
/// scatter stores under whatever directory the app launched from — and an
/// unusable `HOME` falls through to `USERPROFILE` rather than reporting no
/// home at all (a shell-launched Windows process can carry a POSIX-style
/// `HOME` that is not an absolute Windows path).
pub fn home_directory() -> Option<PathBuf> {
    first_absolute_home(
        ["HOME", "USERPROFILE"]
            .into_iter()
            .filter_map(std::env::var_os),
    )
}

fn first_absolute_home(values: impl IntoIterator<Item = OsString>) -> Option<PathBuf> {
    values
        .into_iter()
        .map(PathBuf::from)
        .find(|path| path.is_absolute())
}

/// The platform's application-data root for a given home directory.
///
/// macOS keeps the historical `Library/Application Support/AgentGauge`
/// location every existing install and the widget extension already use.
/// Windows uses the roaming profile (`%APPDATA%\AgentGauge`, derived from
/// `USERPROFILE` when `APPDATA` itself is unset). Linux and other Unix
/// systems follow the XDG data home.
pub fn app_support_base(home: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        home.join("Library/Application Support")
    }
    #[cfg(target_os = "windows")]
    {
        windows_roaming_dir(home)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or_else(|| home.join(".local/share"))
    }
}

#[cfg(target_os = "windows")]
fn windows_roaming_dir(home: &Path) -> PathBuf {
    std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| home.join("AppData").join("Roaming"))
}

pub fn app_support_dir_from_home(home: &Path) -> PathBuf {
    app_support_base(home).join("AgentGauge")
}

pub fn previous_app_support_dir_from_home(home: &Path) -> PathBuf {
    app_support_base(home).join("AI Sub Stats")
}

/// The bundle identifier, also the name of the Tauri app-data directory.
pub const APP_IDENTIFIER: &str = "com.soumitrasaha.agentgauge";

/// The Tauri `app_data_dir` for this build, composed from a home directory:
/// the platform data base plus the bundle identifier. This is where the GUI
/// keeps its database, so the headless workers compose the same path rather
/// than asking a Tauri runtime that does not exist in their process.
pub fn app_data_dir_from_home(home: &Path) -> PathBuf {
    app_support_base(home).join(APP_IDENTIFIER)
}

pub fn app_support_dir(home: &OsString) -> PathBuf {
    app_support_dir_from_home(Path::new(home))
}

pub fn previous_app_support_dir(home: &OsString) -> PathBuf {
    previous_app_support_dir_from_home(Path::new(home))
}

pub fn migrate_file(previous: &Path, current: &Path) -> io::Result<()> {
    if current.exists() || !previous.is_file() {
        return Ok(());
    }

    let parent = current.parent().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "missing destination directory")
    })?;
    fs::create_dir_all(parent)?;

    let temporary = loop {
        let sequence = MIGRATION_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let temporary =
            current.with_extension(format!("migration-{}-{sequence}.tmp", std::process::id()));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
        {
            Ok(mut file) => {
                let result = fs::File::open(previous)
                    .and_then(|mut source| std::io::copy(&mut source, &mut file))
                    .and_then(|_| file.sync_all());
                if let Err(error) = result {
                    let _ = fs::remove_file(&temporary);
                    return Err(error);
                }
                break temporary;
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    };

    match fs::hard_link(&temporary, current) {
        Ok(()) => {
            let _ = fs::remove_file(temporary);
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(temporary);
            Ok(())
        }
        Err(error) => {
            let _ = fs::remove_file(temporary);
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch() -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        std::env::temp_dir().join(format!("agentgauge-app-support-{stamp}"))
    }

    #[test]
    fn an_unusable_first_home_value_falls_through_to_the_next() {
        let absolute = std::env::current_dir().expect("current directory is absolute");
        assert!(absolute.is_absolute());

        assert_eq!(
            first_absolute_home([
                OsString::from("relative/home"),
                absolute.clone().into_os_string()
            ]),
            Some(absolute.clone())
        );
        assert_eq!(
            first_absolute_home([OsString::new(), absolute.clone().into_os_string()]),
            Some(absolute.clone())
        );
        assert_eq!(first_absolute_home([OsString::from("relative/home")]), None);
        assert_eq!(first_absolute_home([] as [OsString; 0]), None);
    }

    #[test]
    fn active_directory_uses_the_product_name() {
        let home = PathBuf::from("/Users/dev");
        let dir = app_support_dir_from_home(&home);
        assert_eq!(dir.file_name().expect("file name"), "AgentGauge");
        #[cfg(target_os = "macos")]
        assert_eq!(
            dir,
            PathBuf::from("/Users/dev/Library/Application Support/AgentGauge")
        );
        #[cfg(target_os = "windows")]
        assert!(dir.ends_with("AgentGauge"));
    }

    #[test]
    fn previous_files_copy_forward_without_being_removed_or_overwritten() {
        let root = scratch();
        let previous = root.join("AI Sub Stats/widget-snapshot.json");
        let current = root.join("AgentGauge/widget-snapshot.json");
        fs::create_dir_all(previous.parent().unwrap()).expect("legacy directory");
        fs::write(&previous, b"legacy snapshot").expect("legacy snapshot");

        migrate_file(&previous, &current).expect("migration");

        assert_eq!(
            fs::read(&current).expect("migrated file"),
            b"legacy snapshot"
        );
        assert_eq!(
            fs::read(&previous).expect("preserved file"),
            b"legacy snapshot"
        );
        fs::write(&current, b"newer data").expect("newer file");
        migrate_file(&previous, &current).expect("existing destination is kept");
        assert_eq!(fs::read(&current).expect("current file"), b"newer data");
    }

    #[test]
    fn concurrent_migrations_publish_only_one_complete_file() {
        let root = scratch();
        let previous = root.join("AI Sub Stats/kickoff-schedule.json");
        let current = root.join("AgentGauge/kickoff-schedule.json");
        fs::create_dir_all(previous.parent().unwrap()).expect("legacy directory");
        fs::write(&previous, b"complete legacy schedule").expect("legacy schedule");

        let workers: Vec<_> = (0..8)
            .map(|_| {
                let previous = previous.clone();
                let current = current.clone();
                std::thread::spawn(move || migrate_file(&previous, &current))
            })
            .collect();
        for worker in workers {
            worker.join().expect("migration thread").expect("migration");
        }

        assert_eq!(
            fs::read(&current).expect("published schedule"),
            b"complete legacy schedule"
        );
        assert_eq!(
            fs::read(&previous).expect("preserved schedule"),
            b"complete legacy schedule"
        );
    }
}
