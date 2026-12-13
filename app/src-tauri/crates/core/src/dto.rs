//! Wire DTOs shared by the desktop app and the terminal client.
//!
//! These are the exact values the `AppResponse` envelope carries, extracted
//! from their owning modules so the core crate — and therefore the terminal
//! client crate — can name them without depending on the app crate. Each
//! owning module re-exports its types from here, so existing paths such as
//! `crate::modules::about::AppInfo` keep working. Behaviour that touches
//! the platform (probing, stores, subprocesses) stays in the app modules;
//! only pure types and pure constructors live here.

use serde::{Deserialize, Serialize};

use crate::domain::{ProviderKind, UsageSnapshot};

/// What a provider can tell us about itself, checked before anything else.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStatus {
    pub kind: ProviderKind,
    /// The executable we expect to find, for the error message.
    pub executable: String,
    /// Whether the executable resolves and reports a version.
    pub installed: bool,
    /// Reported version string, when we could read one.
    pub version: Option<String>,
    /// Why the provider is unusable. Present whenever `installed` is false.
    pub reason: Option<String>,
}

/// The result of a ping, including the fresh reading that followed it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PingOutcome {
    pub accepted: bool,
    /// The provider's reply text, truncated. Empty when the turn produced no
    /// agent message.
    pub reply: String,
    /// A reading taken after the turn, so the caller can see the effect.
    pub usage: Option<UsageSnapshot>,
    /// Why a ping was refused, when `accepted` is false.
    pub reason: Option<String>,
}

/// What the Settings screen's About panel renders.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    /// This build's version, from the Tauri package info.
    pub app_version: String,
    /// The platform constant, e.g. `"macos"` — the renderer labels it.
    pub os: String,
    /// The architecture the binary was built for, e.g. `"aarch64"`.
    pub arch: String,
    /// The OS's own version string, when the platform reports one.
    pub os_version: Option<String>,
    /// The same facts as a short Markdown block, for pasting into an issue.
    pub diagnostics: String,
    pub links: AppLinks,
}

/// The outbound destinations this build offers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppLinks {
    pub repository: String,
    pub releases: String,
    /// A new-issue URL with the diagnostics block prefilled into the form.
    pub bug_report: String,
    /// A new-issue URL for enhancement requests.
    pub feature_request: String,
    /// The live funding destinations, in display order.
    pub funding: Vec<FundingLink>,
}

/// One place a reader can support the project.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FundingLink {
    pub label: String,
    pub url: String,
}

/// One sub's monitor state — what the wire carries and what the runner keeps.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationState {
    /// Which sub this monitor watches.
    pub kind: ProviderKind,
    /// The monitor is running.
    pub running: bool,
    /// Epoch ms of the last successful poll.
    pub last_polled_at: Option<i64>,
    /// Epoch ms of the next scheduled poll. Never persisted: it is recomputed
    /// the moment the monitor resumes.
    pub next_poll_at: Option<i64>,
    /// `resetsAt` of the window we last saw, so a change can be detected.
    pub observed_resets_at: Option<i64>,
    /// A fresh window was detected since it was last acknowledged.
    pub rolled_over: bool,
    /// Epoch ms at which the rollover was detected.
    pub rolled_over_at: Option<i64>,
}

impl AutomationState {
    /// The state before anything has been observed.
    pub fn idle(kind: ProviderKind) -> Self {
        Self {
            kind,
            running: false,
            last_polled_at: None,
            next_poll_at: None,
            observed_resets_at: None,
            rolled_over: false,
            rolled_over_at: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CliTool {
    Codex,
    OpenCode,
    Antigravity,
}

impl CliTool {
    pub const fn executable(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::OpenCode => "opencode",
            Self::Antigravity => "agy",
        }
    }

    pub const fn display_name(self) -> &'static str {
        match self {
            Self::Codex => "Codex CLI",
            Self::OpenCode => "OpenCode CLI",
            Self::Antigravity => "Antigravity CLI",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliToolStatus {
    pub tool: CliTool,
    pub display_name: String,
    pub executable: String,
    pub installed: bool,
    pub version: Option<String>,
    pub reason: Option<String>,
}

/// What the renderer learns from one `kickoffState` request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KickoffView {
    pub kind: ProviderKind,
    pub enabled: bool,
    /// The user's selection, if any — distinct from what would be sent.
    pub model_id: Option<String>,
    /// The model the next kickoff would actually use.
    pub effective_model: String,
    pub effort_id: String,
    pub model_error: Option<String>,
    /// Everything the picker may offer.
    pub models: Vec<KickoffModelDto>,
    /// Epoch ms of the next scheduled attempt, if one is armed.
    pub next_kick_at: Option<i64>,
    pub last_kick_at: Option<i64>,
    pub last_accepted: Option<bool>,
    pub last_detail: Option<String>,
}

/// One picker row on the wire. Owns its strings, unlike the shared catalog
/// whose entries are static.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KickoffModelDto {
    pub id: String,
    pub label: String,
    pub cheapest: bool,
    pub efforts: Vec<KickoffEffortDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KickoffEffortDto {
    pub id: String,
    pub label: String,
}

/// Whether the system scheduler can run, and whether it is installed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerStatus {
    pub supported: bool,
    pub installed: bool,
}

/// The full kickoff overview: every sub plus the scheduler's status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KickoffOverview {
    pub subscriptions: Vec<KickoffView>,
    pub scheduler: SchedulerStatus,
}

/// A step in the demonstration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OnboardingStep {
    /// What the app is for.
    Welcome,
    /// Live status of the provider.
    StatusCheck,
    /// The 5-hour window and how rollover is detected.
    WindowRollover,
    /// Setting up the desktop widget.
    Widget,
    /// Automation preferences.
    Automation,
    Done,
}

impl OnboardingStep {
    /// Ordinal used for progress arithmetic. Stable: persisted state stores
    /// the step, so reordering this changes meaning.
    ///
    /// Ordinal used for progress arithmetic, exposed over IPC so the renderer
    /// can show "step 3 of 6" without duplicating the ordering.
    pub const fn index(self) -> u8 {
        match self {
            Self::Welcome => 0,
            Self::StatusCheck => 1,
            Self::WindowRollover => 2,
            Self::Widget => 3,
            Self::Automation => 4,
            Self::Done => 5,
        }
    }

    /// Every step in order.
    pub const ALL: [OnboardingStep; 6] = [
        Self::Welcome,
        Self::StatusCheck,
        Self::WindowRollover,
        Self::Widget,
        Self::Automation,
        Self::Done,
    ];

    /// Parses a persisted string, defaulting to the first step so a corrupt
    /// document cannot strand the user past the end.
    pub fn from_wire(value: &str) -> Self {
        Self::ALL
            .into_iter()
            .find(|step| step.as_wire() == value)
            .unwrap_or(Self::Welcome)
    }

    pub const fn as_wire(self) -> &'static str {
        match self {
            Self::Welcome => "welcome",
            Self::StatusCheck => "statusCheck",
            Self::WindowRollover => "windowRollover",
            Self::Widget => "widget",
            Self::Automation => "automation",
            Self::Done => "done",
        }
    }
}

/// Persisted onboarding progress.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnboardingState {
    /// The furthest step reached.
    pub step: OnboardingStep,
    /// The user dismissed the flow before reaching the end.
    pub dismissed: bool,
}

impl OnboardingState {
    /// Whether the flow should be shown on launch.
    ///
    /// Reaching the end counts as dismissed, so the flow does not reappear for
    /// a user who completed it rather than skipped it.
    pub fn should_show(&self) -> bool {
        !self.dismissed && self.step != OnboardingStep::Done
    }
}

/// Progress shaped for a progress indicator.
///
/// The renderer must not reimplement the step ordering: doing so would let the
/// two drift and silently mis-report progress.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnboardingProgress {
    pub step: OnboardingStep,
    pub dismissed: bool,
    /// Zero-based position of `step`.
    pub index: u8,
    /// Number of steps in the flow.
    pub total: u8,
    /// Whether the flow should be shown on launch.
    ///
    /// Decided in Rust so the rule sits beside the persisted state and the
    /// renderer cannot disagree about when the flow reappears.
    pub visible: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VolumeAccessStatus {
    pub needs_consent: bool,
    pub consented: bool,
}

/// One running process, as the renderer renders it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessSummary {
    pub pid: u32,
    pub name: String,
    /// The command line, joined and length-capped. `None` when the platform
    /// withholds it (Windows without elevation reports an empty command).
    pub command: Option<String>,
    /// Unix **seconds**; uptime is derived against the clock at render time
    /// so it ticks without another read.
    pub started_at: Option<u64>,
    /// Resident set size in bytes.
    pub memory_bytes: Option<u64>,
    /// The process's CPU share over the read's sampling interval, in percent
    /// of one core — above 100 means several cores. `None` when the platform
    /// did not report a sample.
    pub cpu_usage: Option<f32>,
    /// Present only for states a user must know about (`stopped`, `zombie`,
    /// `dead`); normal states carry nothing so routine rows stay untagged.
    pub status: Option<String>,
    /// The TCP ports this process is listening on, sorted. Empty is a real
    /// answer — a stdio server listens on nothing.
    pub listening_ports: Vec<u16>,
}

/// One process's listening TCP socket, as reported by the platform scan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessPort {
    pub pid: u32,
    pub port: u16,
    /// The interface the socket is bound to (`127.0.0.1`, `::1`, `*` for
    /// every interface). `None` when the node did not name one.
    pub address: Option<String>,
}

/// The running OpenCode background service, as recorded by the tool itself in
/// its state directory (`service.json`; `server.json` on dev builds).
///
/// The record is parsed from the file wholesale, but only `version`, `url`,
/// and `pid` are extracted. The sibling `password` field is a secret: it is
/// never extracted, retained, or logged, so it cannot reach the renderer by
/// construction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceInfo {
    pub version: Option<String>,
    pub url: Option<String>,
    pub pid: Option<u32>,
}

/// The group-level answer to "which ports are these processes listening on?".
///
/// `Checked` with an empty list is a real answer, not a gap: a stdio server
/// (`codex app-server`) listens on nothing, and the screen must say so
/// rather than imply a reading is missing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PortScan {
    Checked { listening: Vec<ProcessPort> },
    Unavailable { reason: String },
}

/// One labelled piece of a storage footprint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageRow {
    pub label: String,
    pub path: String,
    pub bytes: u64,
    pub file_count: u64,
}

/// A group's storage footprint, or the honest reason there is none.
///
/// The two states are distinct answers: a tool that has never created its
/// data directory is "absent", which must never render as `0 B` — that would
/// read as measured emptiness.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum StorageReport {
    Measured {
        total_bytes: u64,
        total_files: u64,
        rows: Vec<StorageRow>,
        /// Footprint the tool relocated outside the data directory through
        /// its own environment (`CODEX_SQLITE_HOME`, `OPENCODE_DB`). These
        /// bytes are deliberately **not** part of `total_bytes` — the total
        /// describes the walked root and nothing else.
        external_rows: Vec<StorageRow>,
    },
    Absent {
        reason: String,
    },
}

/// Everything the screen shows about one group of processes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessGroup {
    pub id: String,
    pub display_name: String,
    pub processes: Vec<ProcessSummary>,
    pub total_memory_bytes: u64,
    /// The group's summed CPU share, `None` when no member reported a sample.
    pub total_cpu_usage: Option<f32>,
    pub storage: StorageReport,
    /// Whether and where this group's processes are listening on TCP.
    pub ports: PortScan,
    /// The tool's self-recorded background service, attached only when its
    /// recorded pid is one of this group's live processes.
    pub service: Option<ServiceInfo>,
}

/// The whole read: one row per group, in the order the screen shows them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInsights {
    /// Epoch milliseconds.
    pub fetched_at: u64,
    pub groups: Vec<ProcessGroup>,
}

/// A renderer preference set.
///
/// Every field is optional: a missing document, a missing field, and "the user
/// never chose" are the same state. Adding a field later defaults old
/// documents rather than invalidating them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiState {
    /// The destination the renderer should reopen on, or none.
    ///
    /// Opaque here by design: the set of destinations belongs to the renderer's
    /// navigation model, and duplicating it in Rust would create a second list
    /// that can drift — the exact failure mode `OnboardingStep` already had
    /// when its two lists disagreed.
    pub last_route: Option<String>,
}

/// Largest accepted [`UiState::last_route`].
///
/// Routes are short fixed words; anything longer is not a route and must not
/// turn the store into a dumping ground.
pub const MAX_ROUTE_LEN: usize = 64;

impl UiState {
    /// Rejects a route value no renderer could have meant.
    ///
    /// The renderer re-validates on read as well — this bound is for storage,
    /// so a compromised renderer cannot persist unbounded strings.
    pub fn with_last_route(mut self, route: Option<String>) -> Self {
        self.last_route =
            route.filter(|value| !value.is_empty() && value.chars().count() <= MAX_ROUTE_LEN);
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    Direct,
    Homebrew,
}

pub const MINIMUM_MACOS_MAJOR: u32 = 14;
pub const MINIMUM_MACOS_VERSION: &str = "14.0";

/// One step of the system's own widget setup procedure.
///
/// The steps are specific to the running macOS release because the procedure
/// genuinely differs: on macOS 26+ a widget can also be added to the menu bar,
/// which did not exist before.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupStep {
    pub title: String,
    pub detail: String,
}

/// The system widget system for the current platform.
///
/// Serialised as a plain string so the client can render it without an enum
/// round-trip.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WidgetSystem {
    /// macOS WidgetKit.
    WidgetKit,
    /// No system widget mechanism is implemented for this platform yet.
    None,
}

/// Everything the setup guide renders.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemWidgetStatus {
    /// Whether a system widget can be used on this machine at all.
    pub supported: bool,
    pub system: WidgetSystem,
    /// The running macOS release, when the platform is macOS.
    pub os_version: Option<String>,
    pub minimum_version: String,
    /// Whether this build ships the extension source.
    pub extension_bundled: bool,
    /// Whether the extension is present inside the running bundle.
    ///
    /// `false` during `tauri dev`, which runs the raw binary with no `.app`
    /// around it. That is a fact about the build, not a failure.
    pub extension_present: bool,
    /// Whether a snapshot has been published for the widget to read.
    pub snapshot_written: bool,
    /// Whether WidgetKit reports a user-configured instance of this build's
    /// widget.
    ///
    /// `None` means the system query was unavailable; it is never treated as
    /// an answer that the widget is not configured.
    pub configured: Option<bool>,
    /// Every AgentGauge widget kind placed on this Mac.
    ///
    /// This build's own answer from WidgetCenter, plus the kinds a sibling
    /// build's widget left a fresh placement receipt for — receipts for this
    /// build's own kind are dropped once the query has answered, because
    /// WidgetCenter reports a removal immediately and the receipt outlives it by
    /// the whole freshness window. This is what the setup action keys off: a
    /// widget the user can see on screen must not be reported as needing setup,
    /// and a widget they removed must not keep the action away.
    pub placed_kinds: Vec<String>,
    /// Whether the widget can also live in the menu bar (macOS 26+).
    pub menu_bar_available: bool,
    /// The procedure, empty when there is nothing to do.
    pub setup: Vec<SetupStep>,
    /// Why the widget is unavailable. Present only when `supported` is false.
    pub reason: Option<String>,
}

impl SystemWidgetStatus {
    /// Detects the status of a specific build.
    ///
    /// Every input is injected so this is testable without a Mac, a bundle, or a
    /// home directory.
    pub fn detect(
        platform: &str,
        os_version: Option<&str>,
        extension_present: bool,
        snapshot_written: bool,
    ) -> Self {
        let is_macos = platform.eq_ignore_ascii_case("macos");
        let os = os_version.and_then(parse_version);
        let major = os.map(|(major, _)| major);

        let supported = is_macos && major.is_some_and(|m| m >= MINIMUM_MACOS_MAJOR);

        let mut reason = None;
        if !is_macos {
            reason = Some(
                "The system widget is implemented for macOS only. This build has no equivalent \
                 for your platform yet."
                    .to_string(),
            );
        } else if major.is_none() {
            reason = Some("Could not determine the macOS version.".to_string());
        } else if !supported {
            reason = Some(format!(
                "Desktop widgets need macOS {MINIMUM_MACOS_VERSION} or newer."
            ));
        }

        let menu_bar_available = major.is_some_and(|m| m >= 26);

        let setup = if supported {
            setup_steps(extension_present, snapshot_written, menu_bar_available)
        } else {
            Vec::new()
        };

        Self {
            supported,
            system: if is_macos {
                WidgetSystem::WidgetKit
            } else {
                WidgetSystem::None
            },
            os_version: os_version.map(str::to_string),
            minimum_version: MINIMUM_MACOS_VERSION.to_string(),
            extension_bundled: true,
            extension_present,
            snapshot_written,
            configured: None,
            placed_kinds: Vec::new(),
            menu_bar_available,
            setup,
            reason,
        }
    }
}

/// The setup procedure, worded to match what macOS actually shows.
fn setup_steps(extension_present: bool, snapshot_written: bool, menu_bar: bool) -> Vec<SetupStep> {
    let mut steps = Vec::new();

    if !extension_present {
        steps.push(SetupStep {
            title: "Open the packaged app, not the dev server".to_string(),
            detail: format!(
                "This executable has no app bundle around it, so it carries no widget \
                 extension and cannot detect one. Run `bun run build:mac` in `app/` and open \
                 {} — the build embeds the widget extension into the app.",
                "AgentGauge.app"
            ),
        });
        return steps;
    }

    steps.push(SetupStep {
        title: "Open the widget gallery".to_string(),
        detail: "Right-click the desktop and choose Edit Widgets. Notification Center works too: \
                 click the clock, then Add Widgets."
            .to_string(),
    });
    steps.push(SetupStep {
        title: "Find AgentGauge".to_string(),
        detail: "Search for “AgentGauge” in the gallery.".to_string(),
    });
    steps.push(SetupStep {
        title: "Choose a size and drag it in".to_string(),
        detail: if menu_bar {
            "Small, Medium and Large all show the 5-hour window and the weekly limit. On macOS 26 \
             or newer you can also add it to the menu bar from Control Center settings."
                .to_string()
        } else {
            "Small, Medium and Large all show the 5-hour window and the weekly limit.".to_string()
        },
    });

    if !snapshot_written {
        steps.push(SetupStep {
            title: "Refresh the reading".to_string(),
            detail: "The widget is showing its placeholder because no usage reading has been \
                     published yet. Open the app and refresh usage, then wait for the next widget \
                     refresh."
                .to_string(),
        });
    }

    steps
}

/// Parses `"14.0"` into `(14, 0)`.
///
/// Only the first two numeric components are considered, so a build suffix like
/// `"27.0.1"` does not fail to parse.
pub fn parse_version(version: &str) -> Option<(u32, u32)> {
    let mut parts = version.trim().split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts
        .next()
        .and_then(|p| p.parse::<u32>().ok())
        .unwrap_or(0);
    Some((major, minor))
}
