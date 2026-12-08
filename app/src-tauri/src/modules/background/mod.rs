//! The headless background service registration and scheduling contract.

pub mod agent;

/// Claims the single-instance lock for the resident background service.
///
/// The returned guard must stay alive for the service's lifetime; dropping
/// it releases the claim. `None` means another instance already owns it.
/// macOS takes a nonblocking `flock` on the lock file in the shared support
/// directory; Windows creates a named mutex in the login session, which the
/// kernel releases with the process however it exits.
#[cfg(target_os = "macos")]
pub fn claim_service() -> Option<std::fs::File> {
    use std::os::fd::AsRawFd;
    let home = crate::shared::app_support::home_directory()?;
    let directory = crate::shared::app_support::app_support_dir_from_home(&home);
    std::fs::create_dir_all(&directory).ok()?;
    let suffix = if cfg!(debug_assertions) { "-dev" } else { "" };
    let file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(directory.join(format!("background-service{suffix}.lock")))
        .ok()?;
    // SAFETY: The descriptor stays open for the service lifetime; nonblocking exclusive lock prevents a second owner.
    (unsafe { flock(file.as_raw_fd(), 2 | 4) } == 0).then_some(file)
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
}

/// Whether a background service instance currently owns the claim.
///
/// Probing must not disturb the owner: macOS attempts the same nonblocking
/// flock and immediately releases it on success; Windows opens the named
/// mutex and reads whether it already existed.
pub fn is_service_running() -> bool {
    #[cfg(target_os = "macos")]
    {
        let Some(home) = crate::shared::app_support::home_directory() else {
            return false;
        };
        let lock_suffix = if cfg!(debug_assertions) { "-dev" } else { "" };
        let lock_path = crate::shared::app_support::app_support_dir_from_home(&home)
            .join(format!("background-service{lock_suffix}.lock"));
        let Ok(file) = std::fs::OpenOptions::new().write(true).open(&lock_path) else {
            return false;
        };
        use std::os::fd::AsRawFd;
        // SAFETY: Nonblocking exclusive lock attempt — if it succeeds the
        // service is NOT running (no one else holds the lock).
        let got_lock = unsafe { flock(file.as_raw_fd(), 2 | 4) } == 0;
        if got_lock {
            let _ = unsafe { flock(file.as_raw_fd(), 8) };
            false
        } else {
            true
        }
    }
    #[cfg(windows)]
    {
        windows_service_mutex().is_some_and(|(handle, existed)| {
            let running = existed;
            // SAFETY: `handle` came from CreateMutexW above and is closed once here.
            unsafe { CloseHandle(handle) };
            running
        })
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        false
    }
}

#[cfg(windows)]
pub struct ServiceMutex(*mut std::ffi::c_void);

#[cfg(windows)]
impl Drop for ServiceMutex {
    fn drop(&mut self) {
        // SAFETY: The handle came from CreateMutexW in `claim_service` and
        // is closed exactly once, here.
        unsafe { CloseHandle(self.0) };
    }
}

#[cfg(windows)]
unsafe extern "system" {
    fn CreateMutexW(
        attributes: *const std::ffi::c_void,
        initial_owner: i32,
        name: *const u16,
    ) -> *mut std::ffi::c_void;
    fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    fn GetLastError() -> u32;
}

#[cfg(windows)]
fn service_mutex_name() -> Vec<u16> {
    let name = if cfg!(debug_assertions) {
        "Local\\AgentGaugeBackgroundServiceDev"
    } else {
        "Local\\AgentGaugeBackgroundService"
    };
    name.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Creates (or opens) the service mutex, reporting whether it already
/// existed. The caller owns the handle and must close it.
#[cfg(windows)]
fn windows_service_mutex() -> Option<(*mut std::ffi::c_void, bool)> {
    const ERROR_ALREADY_EXISTS: u32 = 183;
    let name = service_mutex_name();
    // SAFETY: `name` is NUL-terminated and outlives the call; a null
    // security descriptor and a false initial-owner flag are both valid.
    let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
    if handle.is_null() {
        return None;
    }
    // SAFETY: No other thread in this process has an error to attribute;
    // GetLastError reads the calling thread's last-error slot directly.
    let existed = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    Some((handle, existed))
}

#[cfg(windows)]
pub fn claim_service() -> Option<ServiceMutex> {
    let (handle, existed) = windows_service_mutex()?;
    if existed {
        // SAFETY: `handle` came from CreateMutexW above; this instance does
        // not own the claim, so the handle is closed without being kept.
        unsafe { CloseHandle(handle) };
        return None;
    }
    Some(ServiceMutex(handle))
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn claim_service() -> Option<()> {
    None
}
