//! A blocking cross-process lock on a sibling lock file.
//!
//! The guard holds the lock for its lifetime and releases it on drop;
//! acquiring blocks until the current holder releases. Used to serialize
//! read-modify-write transactions on shared files that two processes can
//! otherwise interleave (the kickoff schedule, written by both the GUI
//! hooks and whichever process is ticking it).

use std::fs::{File, OpenOptions};
use std::path::Path;

use crate::shared::error::Error;

/// The held lock. Dropping it releases the claim.
pub struct FileLock(File);

/// Acquires the exclusive lock named by `lock_path`, creating the file
/// (and its parent directory) when absent. Blocks while another process
/// holds it.
pub fn acquire(lock_path: &Path) -> Result<FileLock, Error> {
    if let Some(parent) = lock_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| Error::storage(format!("could not create lock directory: {error}")))?;
    }
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)
        .map_err(|error| Error::storage(format!("could not open lock file: {error}")))?;
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;

        // SAFETY: The descriptor stays owned by this guard until its Drop unlocks it.
        if unsafe { flock(file.as_raw_fd(), 2) } != 0 {
            return Err(Error::storage(format!(
                "could not lock file: {}",
                std::io::Error::last_os_error()
            )));
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;

        let mut overlapped = WindowsOverlapped::zeroed();
        // SAFETY: The handle stays owned by this guard until Drop
        // unlocks it; the overlapped block outlives the call and the
        // lock covers the file's first byte, which is never written.
        let locked = unsafe { LockFileEx(file.as_raw_handle(), 2, 0, 1, 0, &raw mut overlapped) };
        if locked == 0 {
            return Err(Error::storage(format!(
                "could not lock file: {}",
                std::io::Error::last_os_error()
            )));
        }
    }
    Ok(FileLock(file))
}

impl Drop for FileLock {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;

            // SAFETY: This guard owns the still-open descriptor and unlocks it once.
            let _ = unsafe { flock(self.0.as_raw_fd(), 8) };
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;

            let mut overlapped = WindowsOverlapped::zeroed();
            // SAFETY: This guard took the lock in `acquire` on this same
            // handle and unlocks that one byte exactly once here.
            unsafe {
                UnlockFileEx(self.0.as_raw_handle(), 0, 1, 0, &raw mut overlapped);
            }
        }
    }
}

#[cfg(unix)]
unsafe extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
}

#[cfg(windows)]
#[repr(C)]
struct WindowsOverlapped {
    internal: usize,
    internal_high: usize,
    offset: u32,
    offset_high: u32,
    event: *mut std::ffi::c_void,
}

#[cfg(windows)]
impl WindowsOverlapped {
    fn zeroed() -> Self {
        Self {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            event: std::ptr::null_mut(),
        }
    }
}

#[cfg(windows)]
unsafe extern "system" {
    fn LockFileEx(
        handle: std::os::windows::io::RawHandle,
        flags: u32,
        reserved: u32,
        byte_count_low: u32,
        byte_count_high: u32,
        overlapped: *mut WindowsOverlapped,
    ) -> i32;
    fn UnlockFileEx(
        handle: std::os::windows::io::RawHandle,
        reserved: u32,
        byte_count_low: u32,
        byte_count_high: u32,
        overlapped: *mut WindowsOverlapped,
    ) -> i32;
}
