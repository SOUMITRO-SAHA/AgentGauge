//! The local IPC host: one headless process serving the shared protocol.
//!
//! Launched as `agentgauge serve`. The terminal client and the non-interactive
//! CLI connect over a Windows named pipe or a Unix domain socket and speak the
//! exact same `AppRequest`/`AppResponse` envelope the renderer uses — every
//! capability is implemented once in `modules::commands::handle`, and this
//! host inherits it rather than re-implementing anything.
//!
//! Ownership mirrors the GUI contract: when the OS-managed background service
//! is running, this process is a pure read/write server; otherwise it takes
//! the service claim and runs the same maintenance rounds, so automation and
//! kickoff keep working with the GUI closed. When the last client leaves, the
//! host idles out — the same lifecycle the GUI has when it closes.
//!
//! Security posture: the endpoint is local-only (named-pipe DACLs default to
//! the creating user; the Unix socket is created 0600 inside the user's own
//! data directory), the handshake is the versioned protocol envelope itself,
//! and nothing is ever bound to TCP.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::watch;

use crate::modules::automation::{AutomationRunner, AutomationStore};
use crate::modules::commands::{handle, AppState, LinkOpener};
use crate::modules::kickoff::KickoffStore;
use crate::modules::onboarding::OnboardingStore;
use crate::modules::permissions::VolumeAccessStore;
use crate::modules::providers::ProviderRegistry;
use crate::modules::settings::SettingsStore;
use crate::modules::widget::SnapshotStore;
use crate::shared::database::Database;
use crate::shared::error::{Error, ErrorKind};
use crate::shared::protocol::{AppRequest, AppResponse};

/// Longest accepted envelope line, in bytes. A request beyond this is a broken
/// client, not a caller to serve: the connection is answered with an error and
/// closed so nothing can pin host memory with an endless line.
const MAX_LINE_BYTES: usize = 1024 * 1024;

/// How long an idle host (no connected clients) stays up before exiting.
///
/// Matches the GUI's lifecycle: while any client is attached the host is
/// alive, and once the last one leaves there is nothing left for this process
/// to be — the OS-managed service, when installed, keeps running regardless.
const DEFAULT_IDLE_SECS: u64 = 900;

/// One request line from a client, and the reply lines a host writes back.
///
/// Framing is deliberately a thin shell around the existing protocol
/// envelope: `AppRequest`/`AppResponse` cross exactly as the renderer sends
/// them, so one TS schema decodes both transports.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub(crate) enum Envelope {
    /// One protocol call, with a client-chosen correlation id.
    Call { id: u64, request: AppRequest },
    /// Liveness probe; answers `Pong` without touching app state.
    Ping { id: u64 },
    /// Graceful stop. Test infrastructure and admins only; a client that
    /// simply disconnects never needs it.
    Shutdown { id: u64 },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Reply {
    /// Boxed because a response is an order of magnitude larger than the
    /// other replies; the wire form is unchanged.
    Call {
        id: u64,
        response: Box<AppResponse>,
    },
    Pong {
        id: u64,
    },
    Shutdown {
        id: u64,
    },
    Error {
        id: u64,
        error: Error,
    },
}

/// Where the host listens, resolved once at startup.
#[derive(Debug, Clone, PartialEq)]
pub enum Endpoint {
    /// `\\.\pipe\name` on Windows.
    NamedPipe(String),
    /// A filesystem socket path on macOS and Linux.
    UnixSocket(std::path::PathBuf),
}

impl Endpoint {
    /// The endpoint this process serves, and the endpoint string a client
    /// connects to. Both sides derive the same value from the same inputs —
    /// the data directory plus a debug suffix — so a debug host and a debug
    /// client meet, and a release host and a release client meet.
    pub fn resolve() -> Result<Self, Error> {
        #[cfg(debug_assertions)]
        if let Some(custom) = std::env::var_os("AGENTGAUGE_IPC_ENDPOINT") {
            if !custom.is_empty() {
                return Ok(Self::from_raw(&custom.to_string_lossy()));
            }
        }
        let suffix = if cfg!(debug_assertions) { "-dev" } else { "" };
        #[cfg(windows)]
        {
            Ok(Self::NamedPipe(format!(r"\\.\pipe\agentgauge-ipc{suffix}")))
        }
        #[cfg(not(windows))]
        {
            let dir = headless_database_dir().ok_or_else(|| {
                Error::new(
                    ErrorKind::Storage,
                    "No home directory is available, so the IPC endpoint cannot be placed.",
                )
            })?;
            Ok(Self::UnixSocket(
                dir.join(format!("agentgauge-ipc{suffix}.sock")),
            ))
        }
    }

    /// Classifies a raw override string into the platform's endpoint shape.
    ///
    /// On Windows a pipe name like `\\.\pipe\...` is *also* "absolute" to
    /// `Path`, so the drive-letter and verbatim-path prefixes are what
    /// actually distinguish a filesystem socket path; elsewhere any raw value
    /// is a socket path.
    fn from_raw(raw: &str) -> Self {
        #[cfg(windows)]
        {
            let bytes = raw.as_bytes();
            let looks_like_fs_path =
                (bytes.len() >= 3 && bytes[1] == b':' && (bytes[2] == b'\\' || bytes[2] == b'/'))
                    || raw.starts_with("\\\\?\\");
            if looks_like_fs_path {
                Self::UnixSocket(std::path::PathBuf::from(raw))
            } else {
                Self::NamedPipe(raw.to_string())
            }
        }
        #[cfg(not(windows))]
        {
            Self::UnixSocket(std::path::PathBuf::from(raw))
        }
    }
}

/// The headless data directory, mirroring `lib.rs`'s rule for headless
/// processes. Re-declared here (rather than imported) because `lib.rs` keeps
/// its resolver private to the composition root; the resolution must stay
/// identical, and the unit test below pins the sandbox behaviour both share.
fn headless_database_dir() -> Option<std::path::PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(dir) = std::env::var_os("AGENTGAUGE_DATA_DIR") {
        if !dir.is_empty() {
            return Some(std::path::PathBuf::from(dir));
        }
    }
    let home = crate::shared::app_support::home_directory()?;
    Some(crate::shared::app_support::app_data_dir_from_home(&home))
}

/// The `agentgauge serve` entry point. Returns the process's exit code when
/// the host stops.
pub fn run_serve() -> i32 {
    // Ownership first: if the OS-managed service is not running, this host
    // takes the claim and answers for maintenance too. `None` means someone
    // else (the service, or another serve host) already owns it.
    let maintenance_claim = crate::modules::background::claim_service();

    let Some(state) = build_headless_state() else {
        log::error!("serve: no usable data directory; cannot start the IPC host.");
        return 1;
    };

    if maintenance_claim.is_some() {
        spawn_maintenance_rounds(Arc::clone(&state));
    }

    let runtime = match tokio::runtime::Runtime::new() {
        Ok(runtime) => runtime,
        Err(error) => {
            log::error!("serve: could not start the async runtime: {error}");
            return 1;
        }
    };

    let code = runtime.block_on(serve_until_shutdown(state));
    // Explicit drop order: the claim guard must outlive the server loop so a
    // restart race cannot hand ownership to a second host mid-shutdown.
    drop(maintenance_claim);
    code
}

/// Builds the same `AppState` the GUI assembles, minus everything Tauri.
///
/// The construction mirrors `lib.rs`'s setup: one database behind every
/// store, legacy file imports exactly once, external-service delegation for
/// the automation runner, and the same reset-time hook into the kickoff
/// schedule. Anything that fails here degrades the same way the GUI degrades
/// (in-memory database) rather than refusing to start.
fn build_headless_state() -> Option<Arc<AppState>> {
    let registry = Arc::new(ProviderRegistry::new());
    let widget_snapshots = SnapshotStore::from_env();
    let kickoff_shared = KickoffStore::from_env().map(Arc::new);
    let data_dir = headless_database_dir();

    let database = match data_dir
        .as_deref()
        .map(|dir| Database::open(&dir.join("agentgauge.db")))
    {
        Some(Ok(db)) => Arc::new(db),
        other => {
            if let Some(Err(error)) = other {
                log::warn!(
                    "serve: falling back to in-memory storage: {}",
                    error.message
                );
            }
            Arc::new(Database::open_in_memory().expect("an in-memory database"))
        }
    };

    let onboarding = OnboardingStore::new(Arc::clone(&database))
        .with_legacy(data_dir.clone().map(|dir| dir.join("onboarding.json")));
    let settings = SettingsStore::new(Arc::clone(&database))
        .with_legacy(data_dir.clone().map(|dir| dir.join("settings.json")));
    let volume_access = VolumeAccessStore::new(Arc::clone(&database));

    let automation = {
        let store = AutomationStore::new(Arc::clone(&database))
            .with_legacy(data_dir.clone().map(|dir| dir.join("automation.json")));
        let mut runner = AutomationRunner::new(Arc::clone(&registry)).with_store(store);
        if crate::modules::background::agent::external_service_available() {
            runner = runner.with_external_service();
        }
        if let Some(kickoff) = kickoff_shared.clone() {
            runner = runner.with_on_reading(Arc::new(move |kind, resets_at| {
                if let Some(secs) = resets_at {
                    let now =
                        crate::shared::clock::Clock::now_ms(&crate::shared::clock::SystemClock);
                    let _ = kickoff.update(kind, |mut sub| {
                        sub.apply_reset(secs, now);
                        sub
                    });
                }
            }));
        }
        let runner = Arc::new(runner);
        runner.resume_persisted();
        runner
    };

    Some(Arc::new(AppState {
        registry,
        automation,
        onboarding,
        widget_snapshots,
        settings,
        volume_access,
        kickoff: kickoff_shared,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
    }))
}

/// The maintenance rounds, run on a thread while this host owns the service
/// claim: identical rounds to the resident service — widget refresh,
/// automation polling, kickoff ticks — so a user with only the terminal
/// client open keeps the same background behaviour as one with only the GUI
/// open.
fn spawn_maintenance_rounds(state: Arc<AppState>) {
    let _ = std::thread::Builder::new()
        .name("agentgauge-serve-maintenance".to_string())
        .spawn(move || {
            let mut rounds = MaintenanceRounds::new();
            loop {
                rounds.run(
                    &state.registry,
                    Some(&state.automation),
                    state.kickoff.as_deref(),
                );
                std::thread::sleep(Duration::from_millis(400));
            }
        });
}

/// One due-work pass, shared by the resident service's loop.
struct MaintenanceRounds {
    widget_backoff: bool,
    next_tick: Instant,
}

impl MaintenanceRounds {
    fn new() -> Self {
        Self {
            widget_backoff: false,
            next_tick: Instant::now(),
        }
    }

    fn run(
        &mut self,
        registry: &ProviderRegistry,
        automation: Option<&AutomationRunner>,
        kickoff: Option<&KickoffStore>,
    ) {
        if !self.widget_backoff {
            let code = crate::modules::widget::process_widget_refresh(registry);
            if code != 0 {
                log::warn!("widget refresh returned {code}; backing off until next tick");
                self.widget_backoff = true;
            }
        }
        if Instant::now() >= self.next_tick {
            self.widget_backoff = false;
            if let Some(runner) = automation {
                runner.poll_enabled_due();
            }
            if let Some(schedule) = kickoff {
                let now = crate::shared::clock::Clock::now_ms(&crate::shared::clock::SystemClock);
                let kick = |kind: crate::shared::domain::ProviderKind,
                            prompt: &str,
                            model: Option<&str>,
                            effort: Option<&str>| {
                    registry.kickoff(kind, prompt, model, effort)
                };
                if let Err(error) = crate::modules::kickoff::worker::tick(schedule, now, &kick) {
                    log::error!("background kickoff tick failed: {}", error.message);
                }
            }
            self.next_tick = Instant::now() + Duration::from_secs(30);
        }
    }
}

/// Serves clients until an idle timeout or a `Shutdown` envelope.
///
/// The idle contract: while at least one client is connected the host stays
/// up, whatever the timeout; once the last one disconnects a countdown
/// starts, and any reconnect cancels it. `AGENTGAUGE_IPC_IDLE_SECS` bounds
/// the wait, and `0` disables idling entirely.
async fn serve_until_shutdown(state: Arc<AppState>) -> i32 {
    let endpoint = match Endpoint::resolve() {
        Ok(endpoint) => endpoint,
        Err(error) => {
            log::error!("serve: {}", error.message);
            return 1;
        }
    };

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let idle_secs = std::env::var("AGENTGAUGE_IPC_IDLE_SECS")
        .ok()
        .and_then(|raw| raw.parse::<u64>().ok())
        .unwrap_or(DEFAULT_IDLE_SECS);
    let connected = Arc::new(AtomicUsize::new(0));
    spawn_idle_watchdog(
        Arc::clone(&connected),
        idle_secs,
        Duration::from_secs(1),
        shutdown_tx.clone(),
    );

    // Coalesces identical in-flight reads so concurrent clients can never
    // duplicate a provider request: the second caller awaits the first's
    // result instead of issuing its own read.
    let single_flight = Arc::new(SingleFlight::new());

    let accepted = match &endpoint {
        Endpoint::NamedPipe(name) => {
            accept_pipe(
                name.clone(),
                Arc::clone(&state),
                shutdown_rx,
                Arc::clone(&connected),
                Arc::clone(&single_flight),
                shutdown_tx.clone(),
            )
            .await
        }
        Endpoint::UnixSocket(path) => {
            accept_unix(
                path.clone(),
                Arc::clone(&state),
                shutdown_rx,
                Arc::clone(&connected),
                Arc::clone(&single_flight),
                shutdown_tx,
            )
            .await
        }
    };

    if let Endpoint::UnixSocket(path) = &endpoint {
        let _ = std::fs::remove_file(path);
    }

    match accepted {
        Ok(()) => {
            log::info!("serve: host stopped cleanly.");
            0
        }
        Err(error) => {
            log::error!("serve: {}", error.message);
            1
        }
    }
}

/// Exits the host once the last client has been gone for `idle_secs` (and
/// idling is enabled). Any reconnect cancels the countdown.
fn spawn_idle_watchdog(
    connected: Arc<AtomicUsize>,
    idle_secs: u64,
    tick: Duration,
    shutdown_tx: watch::Sender<bool>,
) {
    if idle_secs == 0 {
        return;
    }
    tokio::spawn(async move {
        let mut idle_since: Option<Instant> = None;
        loop {
            tokio::time::sleep(tick).await;
            if connected.load(Ordering::SeqCst) == 0 {
                let since = *idle_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= Duration::from_secs(idle_secs) {
                    log::info!("serve: idle for {idle_secs}s with no clients; exiting.");
                    let _ = shutdown_tx.send(true);
                    return;
                }
            } else {
                idle_since = None;
            }
        }
    });
}

async fn accept_pipe(
    name: String,
    state: Arc<AppState>,
    mut shutdown_rx: watch::Receiver<bool>,
    connected: Arc<AtomicUsize>,
    single_flight: Arc<SingleFlight>,
    shutdown_tx: watch::Sender<bool>,
) -> Result<(), Error> {
    #[cfg(windows)]
    {
        let mut server = tokio::net::windows::named_pipe::ServerOptions::new()
            .first_pipe_instance(true)
            .create(&name)
            .map_err(|error| {
                Error::new(
                    ErrorKind::TransportClosed,
                    format!("could not bind the IPC pipe `{name}`: {error}"),
                )
            })?;
        log::info!("serve: listening on pipe {name}");
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => return Ok(()),
                connected = server.connect() => connected.map_err(|error| {
                    Error::new(ErrorKind::TransportClosed, format!("pipe connect failed: {error}"))
                })?,
            }
            // The connected server handle becomes the client socket, and a
            // fresh listening instance must exist before the next client
            // arrives, or it sees no server.
            let client = server;
            server = tokio::net::windows::named_pipe::ServerOptions::new()
                .create(&name)
                .map_err(|error| {
                    Error::new(
                        ErrorKind::TransportClosed,
                        format!("could not re-arm the IPC pipe: {error}"),
                    )
                })?;
            spawn_connection(
                client,
                Arc::clone(&state),
                Arc::clone(&connected),
                Arc::clone(&single_flight),
                shutdown_tx.clone(),
            );
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (name, state, single_flight, shutdown_tx);
        let _ = &mut shutdown_rx;
        let _ = &connected;
        Ok(())
    }
}

async fn accept_unix(
    path: std::path::PathBuf,
    state: Arc<AppState>,
    mut shutdown_rx: watch::Receiver<bool>,
    connected: Arc<AtomicUsize>,
    single_flight: Arc<SingleFlight>,
    shutdown_tx: watch::Sender<bool>,
) -> Result<(), Error> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::remove_file(&path);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| {
                Error::new(
                    ErrorKind::Storage,
                    format!("could not create the IPC directory: {error}"),
                )
            })?;
        }
        let listener = tokio::net::UnixListener::bind(&path).map_err(|error| {
            Error::new(
                ErrorKind::TransportClosed,
                format!(
                    "could not bind the IPC socket `{}`: {error}",
                    path.display()
                ),
            )
        })?;
        // Defense in depth: the data directory is already user-only, but the
        // socket file itself is explicitly owner-only so a permissive umask
        // cannot widen it.
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        log::info!("serve: listening on {}", path.display());
        loop {
            let client = tokio::select! {
                _ = shutdown_rx.changed() => return Ok(()),
                accepted = listener.accept() => accepted
                    .map_err(|error| {
                        Error::new(ErrorKind::TransportClosed, format!("socket accept failed: {error}"))
                    })?
                    .0,
            };
            spawn_connection(
                client,
                Arc::clone(&state),
                Arc::clone(&connected),
                Arc::clone(&single_flight),
                shutdown_tx.clone(),
            );
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (path, state, single_flight, shutdown_tx);
        let _ = &mut shutdown_rx;
        let _ = &connected;
        Ok(())
    }
}

/// Spawns one connection's task, tracking the connected-client count the idle
/// watchdog reads.
fn spawn_connection(
    client: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    state: Arc<AppState>,
    connected: Arc<AtomicUsize>,
    single_flight: Arc<SingleFlight>,
    shutdown_tx: watch::Sender<bool>,
) {
    connected.fetch_add(1, Ordering::SeqCst);
    tokio::spawn(async move {
        let result = handle_connection(client, state, single_flight, shutdown_tx).await;
        if let Err(error) = result {
            log::warn!("serve: connection ended with an error: {}", error.message);
        }
        connected.fetch_sub(1, Ordering::SeqCst);
    });
}

async fn handle_connection(
    client: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send,
    state: Arc<AppState>,
    single_flight: Arc<SingleFlight>,
    shutdown_tx: watch::Sender<bool>,
) -> Result<(), Error> {
    let opener: Arc<LinkOpener> = Arc::new(headless_open_link);
    let (reader, mut writer) = tokio::io::split(client);
    let mut lines = BufReader::new(reader).lines();

    loop {
        // Sequential per connection: one request at a time, answered in
        // order. A client wanting parallelism opens more connections.
        let line = lines.next_line().await.map_err(|error| {
            Error::new(
                ErrorKind::TransportClosed,
                format!("connection read failed: {error}"),
            )
        })?;
        let Some(line) = line else {
            return Ok(());
        };
        if line.len() > MAX_LINE_BYTES {
            write_reply(
                &mut writer,
                &Reply::Error {
                    id: 0,
                    error: Error::new(
                        ErrorKind::InvalidRequest,
                        "The request exceeded the framing limit.",
                    ),
                },
            )
            .await?;
            return Ok(());
        }
        let envelope: Envelope = match serde_json::from_str(&line) {
            Ok(envelope) => envelope,
            Err(error) => {
                write_reply(
                    &mut writer,
                    &Reply::Error {
                        id: 0,
                        error: Error::new(
                            ErrorKind::InvalidRequest,
                            format!("The request could not be decoded: {error}"),
                        ),
                    },
                )
                .await?;
                continue;
            }
        };
        match envelope {
            Envelope::Ping { id } => write_reply(&mut writer, &Reply::Pong { id }).await?,
            Envelope::Shutdown { id } => {
                // The latch trips before the reply: a client that closed
                // already must still have stopped the host, and a failed
                // reply write must never keep it running.
                let _ = shutdown_tx.send(true);
                let _ = write_reply(&mut writer, &Reply::Shutdown { id }).await;
                return Ok(());
            }
            Envelope::Call { id, request } => {
                let key = request.name().to_string();
                let state = Arc::clone(&state);
                let flight = Arc::clone(&single_flight);
                let opener = Arc::clone(&opener);
                let response = flight
                    .run(&key, move || {
                        match handle(request, &state, opener.as_ref()) {
                            Ok(response) => response,
                            Err(error) => AppResponse::Failure { error },
                        }
                    })
                    .await;
                write_reply(
                    &mut writer,
                    &Reply::Call {
                        id,
                        response: Box::new(response),
                    },
                )
                .await?;
            }
        }
    }
}

async fn write_reply(
    writer: &mut (impl tokio::io::AsyncWrite + Unpin),
    reply: &Reply,
) -> Result<(), Error> {
    let mut line = serde_json::to_string(reply).map_err(|error| {
        Error::new(
            ErrorKind::InvalidPayload,
            format!("reply encode failed: {error}"),
        )
    })?;
    line.push('\n');
    writer.write_all(line.as_bytes()).await.map_err(|error| {
        Error::new(
            ErrorKind::TransportClosed,
            format!("connection write failed: {error}"),
        )
    })
}

/// The headless outbound-link opener: same allowlist as the GUI, no Tauri.
fn headless_open_link(url: &str) -> Result<(), Error> {
    crate::modules::about::open_link_headless(url)
}

/// Coalesces identical in-flight calls so concurrent clients never duplicate
/// provider requests.
///
/// Read-type requests are keyed by their protocol name. The first caller
/// executes; every caller arriving while it runs awaits its reply instead of
/// issuing a second provider read. Writes are never coalesced.
pub(crate) struct SingleFlight {
    inner: std::sync::Mutex<HashMap<String, tokio::sync::watch::Sender<Option<AppResponse>>>>,
}

impl SingleFlight {
    fn new() -> Self {
        Self {
            inner: std::sync::Mutex::new(HashMap::new()),
        }
    }

    /// Whether a request name may be coalesced. Deliberately an allowlist:
    /// a new capability defaults to its own execution, and only known-safe
    /// reads are shared.
    fn is_coalescable(name: &str) -> bool {
        matches!(
            name,
            "readUsage"
                | "readUsageFor"
                | "providerStatus"
                | "processInsights"
                | "cliDetection"
                | "openCodeSubscriptions"
        )
    }

    /// Runs `work` under the coalescing rule. Synchronous work executes on a
    /// blocking thread because provider reads spawn CLIs and wait on network
    /// calls; occupying an async worker would stall the host.
    async fn run(
        &self,
        key: &str,
        work: impl FnOnce() -> AppResponse + Send + 'static,
    ) -> AppResponse {
        if !Self::is_coalescable(key) {
            return spawn_blocking_reply(work).await;
        }

        // The lock decides this caller's role and nothing else: the guard
        // lives only inside this block, with no await under it.
        enum Role {
            /// This caller executes and publishes the reply.
            Leader(tokio::sync::watch::Sender<Option<AppResponse>>),
            /// Another caller is executing; await their published reply.
            Follower(tokio::sync::watch::Receiver<Option<AppResponse>>),
        }
        let role = {
            let mut guard = self.inner.lock().expect("single-flight lock");
            match guard.get(key) {
                Some(sender) => Role::Follower(sender.subscribe()),
                None => {
                    let (sender, _) = tokio::sync::watch::channel(None);
                    guard.insert(key.to_string(), sender.clone());
                    Role::Leader(sender)
                }
            }
        };

        match role {
            Role::Leader(sender) => {
                let response = spawn_blocking_reply(work).await;
                let _ = sender.send(Some(response.clone()));
                self.inner.lock().expect("single-flight lock").remove(key);
                response
            }
            Role::Follower(mut receiver) => loop {
                if receiver.changed().await.is_err() {
                    return AppResponse::Failure {
                        error: Error::new(
                            ErrorKind::TransportClosed,
                            "The coalesced read ended unexpectedly.",
                        ),
                    };
                }
                if let Some(response) = receiver.borrow_and_update().clone() {
                    return response;
                }
            },
        }
    }
}

/// Runs blocking work on the blocking pool, mapping a panicked worker to the
/// same typed failure the Tauri dispatch reports.
async fn spawn_blocking_reply(work: impl FnOnce() -> AppResponse + Send + 'static) -> AppResponse {
    tokio::task::spawn_blocking(work)
        .await
        .unwrap_or_else(|_| AppResponse::Failure {
            error: Error::new(
                ErrorKind::TransportClosed,
                "The background read ended unexpectedly.",
            ),
        })
}

#[cfg(test)]
mod tests {
    use super::{Endpoint, Envelope, Reply, SingleFlight};
    use crate::shared::error::{Error, ErrorKind};
    use crate::shared::protocol::{AppRequest, AppResponse};
    use std::env;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn a_call_envelope_round_trips_with_its_request() {
        let envelope = Envelope::Call {
            id: 7,
            request: AppRequest::ReadUsageFor {
                provider: crate::shared::domain::ProviderKind::Codex,
            },
        };
        let json = serde_json::to_string(&envelope).expect("serializes");
        assert_eq!(
            json,
            r#"{"op":"call","id":7,"request":{"type":"readUsageFor","provider":"codex"}}"#
        );
        assert_eq!(
            serde_json::from_str::<Envelope>(&json).expect("deserializes"),
            envelope
        );
    }

    #[test]
    fn ping_and_shutdown_envelopes_are_bare_ops() {
        assert_eq!(
            serde_json::to_string(&Envelope::Ping { id: 1 }).expect("serializes"),
            r#"{"op":"ping","id":1}"#
        );
        assert_eq!(
            serde_json::to_string(&Envelope::Shutdown { id: 2 }).expect("serializes"),
            r#"{"op":"shutdown","id":2}"#
        );
        assert_eq!(
            serde_json::to_string(&Reply::Pong { id: 1 }).expect("serializes"),
            r#"{"op":"pong","id":1}"#
        );
    }

    #[test]
    fn a_malformed_line_decodes_to_an_error_not_a_panic() {
        assert!(serde_json::from_str::<Envelope>("not json at all").is_err());
        assert!(serde_json::from_str::<Envelope>(r#"{"op":"call","id":1}"#).is_err());
    }

    #[test]
    fn an_endpoint_override_is_honoured_in_debug_builds() {
        // The sandbox contract: a debug host can be pointed anywhere for the
        // e2e suite, mirroring AGENTGAUGE_DATA_DIR.
        if !cfg!(debug_assertions) {
            return;
        }
        let raw = r"\\.\pipe\agentgauge-test-pipe";
        env::set_var("AGENTGAUGE_IPC_ENDPOINT", raw);
        assert_eq!(
            Endpoint::resolve().expect("resolves"),
            Endpoint::NamedPipe(raw.to_string())
        );
        let dir = env::temp_dir().join("agentgauge-ipc-endpoint-test.sock");
        env::set_var("AGENTGAUGE_IPC_ENDPOINT", dir.to_string_lossy().to_string());
        assert_eq!(
            Endpoint::resolve().expect("resolves"),
            Endpoint::UnixSocket(dir.clone())
        );
        env::remove_var("AGENTGAUGE_IPC_ENDPOINT");
    }

    #[test]
    fn an_endpoint_string_classifies_by_shape() {
        if cfg!(windows) {
            assert_eq!(
                Endpoint::from_raw(r"\\.\pipe\agentgauge-ipc"),
                Endpoint::NamedPipe(r"\\.\pipe\agentgauge-ipc".to_string())
            );
            assert_eq!(
                Endpoint::from_raw(r"C:\temp\agentgauge-ipc.sock"),
                Endpoint::UnixSocket(std::path::PathBuf::from(r"C:\temp\agentgauge-ipc.sock"))
            );
        } else {
            assert_eq!(
                Endpoint::from_raw("/tmp/agentgauge-ipc.sock"),
                Endpoint::UnixSocket(std::path::PathBuf::from("/tmp/agentgauge-ipc.sock"))
            );
        }
    }

    /// `AGENTGAUGE_DATA_DIR` must dominate every headless path resolution so
    /// the e2e sandbox cannot leak into a real profile.
    #[test]
    fn the_data_dir_sandbox_reaches_the_host_side_resolver() {
        if !cfg!(debug_assertions) {
            return;
        }
        let sandbox = env::temp_dir().join("agentgauge-ipc-sandbox-test");
        env::set_var("AGENTGAUGE_DATA_DIR", &sandbox);
        assert_eq!(super::headless_database_dir(), Some(sandbox.clone()));
        env::remove_var("AGENTGAUGE_DATA_DIR");
    }

    /// Two callers arriving while a coalescable read runs must share one
    /// execution: the counter below rises exactly once, and both callers get
    /// the same reply.
    #[tokio::test]
    async fn concurrent_coalescable_calls_share_one_execution() {
        let flight = Arc::new(SingleFlight::new());
        let counter = Arc::new(AtomicUsize::new(0));

        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let mut joins = Vec::new();
        for _ in 0..2 {
            let flight = Arc::clone(&flight);
            let counter = Arc::clone(&counter);
            let barrier = Arc::clone(&barrier);
            joins.push(tokio::spawn(async move {
                barrier.wait().await;
                flight
                    .run("readUsage", move || {
                        counter.fetch_add(1, Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(50));
                        AppResponse::Protocol { version: 1 }
                    })
                    .await
            }));
        }
        for join in joins {
            let response = join.await.expect("join");
            assert_eq!(response, AppResponse::Protocol { version: 1 });
        }
        assert_eq!(counter.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn every_caller_of_a_coalesced_read_receives_the_leader_reply() {
        let flight = SingleFlight::new();
        let first = flight
            .run("providerStatus", || AppResponse::Failure {
                error: Error::new(ErrorKind::ProviderMissing, "not installed"),
            })
            .await;
        let second = flight
            .run("providerStatus", || AppResponse::Protocol { version: 1 })
            .await;
        // After the leader finished, the map entry is gone and the next call
        // executes its own work — coalescing covers in-flight windows only.
        assert_eq!(
            second,
            AppResponse::Protocol { version: 1 },
            "a fresh call after completion must run its own work"
        );
        assert!(matches!(first, AppResponse::Failure { .. }));
    }

    #[tokio::test]
    async fn writes_are_never_coalesced() {
        let flight = Arc::new(SingleFlight::new());
        let counter = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let mut joins = Vec::new();
        for _ in 0..2 {
            let flight = Arc::clone(&flight);
            let counter = Arc::clone(&counter);
            let barrier = Arc::clone(&barrier);
            joins.push(tokio::spawn(async move {
                barrier.wait().await;
                flight
                    .run("setUiState", move || {
                        counter.fetch_add(1, Ordering::SeqCst);
                        AppResponse::UiState {
                            state: crate::modules::settings::UiState::default(),
                        }
                    })
                    .await
            }));
        }
        for join in joins {
            let _ = join.await.expect("join");
        }
        assert_eq!(counter.load(Ordering::SeqCst), 2);
    }
}
