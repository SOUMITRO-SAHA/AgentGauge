//! The interactive terminal application, on the Rust BetterTUI engine.
//!
//! One screen, five routes (Usage, Stats, Processes, Automation, Settings),
//! keyboard first. All reads run on a worker thread against the in-process
//! `Backend::call`, so the screen paints its loading
//! state immediately and a slow provider read never blocks input. Global
//! keys never depend on focus: `1`–`5` switch routes, `Ctrl+P` opens the
//! command palette, `r` refreshes, `?` explains the keys, `q` quits.
//! Quota-spending actions stay behind explicit confirmation — rollover
//! monitors may be toggled here (they send nothing); scheduled kickoff
//! opt-ins stay on the desktop's Automation screen, and this app says so.
//!
//! Rendering builds thin text/panel nodes directly on `bettertui_engine`
//! primitives (the published crate ships no widget kit). The body is
//! rebuilt per state change: a few dozen short-lived nodes per refresh is
//! far cheaper than the provider reads behind them.

use std::collections::HashMap;
use std::io::{Stdout, Write};
use std::sync::mpsc::{channel, Receiver, Sender, TryRecvError};
use std::sync::Arc;
use std::time::{Duration, Instant};

use bettertui_engine::engine::Engine;
use bettertui_engine::render::Renderer;
use bettertui_engine::taffy::{FlexDirection, LayoutProps, Sizing};
use bettertui_engine::tree::{Color, NodeId, NodeKind, Style};
use crossterm::event::{self, Event, KeyCode, KeyEventKind, KeyModifiers};
use crossterm::terminal;

use agentgauge_core::domain::{AccountUsage, ProviderKind, UsageSnapshot};
use agentgauge_core::dto::{
    AppInfo, AutomationState, KickoffOverview, OnboardingProgress, OnboardingStep,
    ProcessInsights,
};
use agentgauge_core::protocol::AppRequest;
use agentgauge_core::Backend;
use super::format::{format_usage_snapshot, process_lines, provider_label, stats_lines};

/// The five routes, in tab order.
const ROUTES: [Route; 5] = [
    Route::Usage,
    Route::Stats,
    Route::Processes,
    Route::Automation,
    Route::Settings,
];

const BASE_HINTS: &str = "1-5 routes · Ctrl+P palette · r refresh · ? help · q quit";
const PALETTE_HINTS: &str = "type to search · ↑↓ choose · enter run · esc close";
const CONFIRM_HINTS: &str = "y confirm · n cancel";

/// One screen of the app.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Route {
    Usage,
    Stats,
    Processes,
    Automation,
    Settings,
}

impl Route {
    fn label(self) -> &'static str {
        match self {
            Route::Usage => "Usage",
            Route::Stats => "Stats",
            Route::Processes => "Processes",
            Route::Automation => "Automation",
            Route::Settings => "Settings",
        }
    }

    fn from_index(index: usize) -> Option<Self> {
        ROUTES.get(index).copied()
    }
}

/// Line roles, mapped to theme tokens at render time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LineKind {
    Title,
    Muted,
    Body,
    Accent,
    Error,
    Blank,
}

/// A command for the worker thread.
enum Cmd {
    LoadUsage,
    LoadInfo,
    LoadAutomation,
    LoadProcesses,
    LoadStats(ProviderKind),
    LoadOnboarding,
    SetMonitor {
        kind: ProviderKind,
        enabled: bool,
    },
    SetOnboarding {
        step: OnboardingStep,
        dismissed: bool,
    },
}

/// A read result from the worker thread.
enum Msg {
    Usage(Vec<UsageSnapshot>),
    Info(Box<AppInfo>),
    Automation(Vec<AutomationState>, Box<KickoffOverview>),
    Processes(Box<ProcessInsights>),
    Stats(ProviderKind, Result<Box<AccountUsage>, String>),
    Onboarding(OnboardingProgress),
    Failed(String),
}

/// An action awaiting confirmation.
#[derive(Debug, Clone)]
enum ConfirmAction {
    ToggleMonitor { kind: ProviderKind, enabled: bool },
    FinishOnboarding,
    DismissOnboarding,
}

/// The open confirmation overlay's state.
#[derive(Debug, Clone)]
struct ConfirmState {
    prompt: String,
    action: ConfirmAction,
}

/// One command-palette entry.
#[derive(Debug, Clone)]
struct PaletteAction {
    id: &'static str,
    label: String,
    hint: String,
}

/// The open palette's state.
struct PaletteState {
    query: String,
    selected: usize,
}

impl PaletteState {
    fn new() -> Self {
        Self {
            query: String::new(),
            selected: 0,
        }
    }
}

/// The main-thread model: everything the screens render.
struct Model {
    route: Route,
    usage: Option<Vec<UsageSnapshot>>,
    info: Option<AppInfo>,
    automation: Option<Vec<AutomationState>>,
    kickoff: Option<KickoffOverview>,
    processes: Option<ProcessInsights>,
    stats: HashMap<ProviderKind, AccountUsage>,
    stats_provider: ProviderKind,
    stats_pending: bool,
    stats_chosen: bool,
    onboarding: Option<OnboardingProgress>,
    error: Option<String>,
    help: bool,
    palette: Option<PaletteState>,
    confirm: Option<ConfirmState>,
    light: bool,
    monitor_cursor: usize,
}

impl Model {
    fn new() -> Self {
        Self {
            route: Route::Usage,
            usage: None,
            info: None,
            automation: None,
            kickoff: None,
            processes: None,
            stats: HashMap::new(),
            stats_provider: ProviderKind::Codex,
            stats_pending: false,
            stats_chosen: false,
            onboarding: None,
            error: None,
            help: false,
            palette: None,
            confirm: None,
            light: false,
            monitor_cursor: 0,
        }
    }

    fn connected(&self) -> bool {
        self.usage.is_some() || self.info.is_some()
    }

    fn palette_actions(&self) -> Vec<PaletteAction> {
        let mut actions = ROUTES
            .iter()
            .map(|route| PaletteAction {
                id: match route {
                    Route::Usage => "go-usage",
                    Route::Stats => "go-stats",
                    Route::Processes => "go-processes",
                    Route::Automation => "go-automation",
                    Route::Settings => "go-settings",
                },
                label: format!("Go to {}", route.label()),
                hint: "navigation".to_string(),
            })
            .collect::<Vec<_>>();
        actions.push(PaletteAction {
            id: "refresh-usage",
            label: "Refresh usage".to_string(),
            hint: "read".to_string(),
        });
        actions.push(PaletteAction {
            id: "refresh-all",
            label: "Refresh everything".to_string(),
            hint: "read".to_string(),
        });
        actions.push(PaletteAction {
            id: "toggle-theme",
            label: "Toggle theme".to_string(),
            hint: "appearance · Ctrl+T".to_string(),
        });
        actions.push(PaletteAction {
            id: "help",
            label: "Help".to_string(),
            hint: "keys".to_string(),
        });
        actions.push(PaletteAction {
            id: "quit",
            label: "Quit".to_string(),
            hint: "q".to_string(),
        });
        if let Some(monitors) = &self.automation {
            for monitor in monitors {
                let verb = if monitor.running { "Stop" } else { "Start" };
                actions.push(PaletteAction {
                    id: "toggle-monitor",
                    label: format!(
                        "{verb} the {} rollover monitor",
                        provider_label(monitor.kind)
                    ),
                    hint: format!("automation:{}", monitor.kind.as_str()),
                });
            }
        }
        actions.push(PaletteAction {
            id: "onboarding-finish",
            label: "Finish the first-run flow".to_string(),
            hint: "onboarding".to_string(),
        });
        actions.push(PaletteAction {
            id: "onboarding-dismiss",
            label: "Dismiss the first-run flow for now".to_string(),
            hint: "onboarding".to_string(),
        });
        actions
    }

    fn filtered_actions(&self) -> Vec<PaletteAction> {
        let Some(palette) = &self.palette else {
            return Vec::new();
        };
        let needle = palette.query.trim().to_lowercase();
        self.palette_actions()
            .into_iter()
            .filter(|action| {
                needle.is_empty()
                    || action.label.to_lowercase().contains(&needle)
                    || action.hint.to_lowercase().contains(&needle)
                    || action.id.contains(&needle)
            })
            .collect()
    }
}

/// The two themes. Colour is never the only signal: freshness and state
/// words ride beside every bar.
#[derive(Debug, Clone, Copy)]
struct Theme {
    background: Color,
    text: Color,
    muted: Color,
    accent: Color,
    error: Color,
}

impl Theme {
    fn dark() -> Self {
        Self {
            background: Color::rgb(17, 19, 24),
            text: Color::rgb(230, 233, 240),
            muted: Color::rgb(139, 147, 167),
            accent: Color::rgb(125, 211, 252),
            error: Color::rgb(252, 165, 165),
        }
    }

    fn light() -> Self {
        Self {
            background: Color::rgb(248, 250, 252),
            text: Color::rgb(15, 23, 42),
            muted: Color::rgb(100, 116, 139),
            accent: Color::rgb(2, 132, 199),
            error: Color::rgb(185, 28, 28),
        }
    }

    fn style(self, kind: LineKind) -> Style {
        let mut style = Style::new();
        style = match kind {
            LineKind::Title => style.fg(self.text).bold(true),
            LineKind::Accent => style.fg(self.accent).bold(true),
            LineKind::Muted => style.fg(self.muted),
            LineKind::Error => style.fg(self.error).bold(true),
            LineKind::Body | LineKind::Blank => style.fg(self.text),
        };
        style
    }
}

/// The terminal host: engine, renderer, and the fixed chrome nodes.
struct Host {
    engine: Engine,
    renderer: Renderer,
    out: Stdout,
    header: NodeId,
    tabs: NodeId,
    body: NodeId,
    footer: NodeId,
    width: u16,
    height: u16,
}

impl Host {
    fn new() -> Option<Self> {
        terminal::enable_raw_mode().ok()?;
        let mut out = std::io::stdout();
        let _ = out.write_all(b"\x1b[?1049h\x1b[?25l");
        let _ = out.flush();
        let (width, height) = terminal::size().unwrap_or((80, 24));
        let mut engine = Engine::new();
        let root = engine.arena().root();
        engine.set_layout(
            root,
            LayoutProps {
                width: Some(Sizing::Percent(1.0)),
                height: Some(Sizing::Percent(1.0)),
                ..LayoutProps::default()
            },
        );
        let header = add_text(
            &mut engine,
            root,
            "AgentGauge",
            Style::new().fg(Color::rgb(125, 211, 252)).bold(true),
        );
        let tabs = add_text(&mut engine, root, "", Style::new());
        let body = engine.create_node(NodeKind::Box);
        engine.set_layout(
            body,
            LayoutProps {
                direction: FlexDirection::Column,
                width: Some(Sizing::Percent(1.0)),
                flex_grow: 1.0,
                flex_shrink: 1.0,
                ..LayoutProps::default()
            },
        );
        let _ = engine.append_child(root, body);
        let footer = add_text(&mut engine, root, BASE_HINTS, Style::new());
        Some(Self {
            engine,
            renderer: Renderer::new(width, height),
            out,
            header,
            tabs,
            body,
            footer,
            width,
            height,
        })
    }

    fn shutdown(&mut self) {
        let _ = self.out.write_all(b"\x1b[?1049l\x1b[?25h");
        let _ = self.out.flush();
        let _ = terminal::disable_raw_mode();
    }

    fn draw_themed(
        &mut self,
        theme: Theme,
        header: &str,
        tabs: &str,
        footer: &str,
        lines: &[(String, LineKind)],
    ) {
        self.renderer.set_background_color(theme.background);
        self.engine.set_text(self.header, header.to_string());
        self.engine.set_text(self.tabs, tabs.to_string());
        self.engine.set_text(self.footer, footer.to_string());
        let old: Vec<NodeId> = self
            .engine
            .arena()
            .children(self.body)
            .into_iter()
            .collect();
        for child in old {
            self.engine.remove_node(child);
        }
        for (text, kind) in lines {
            if *kind == LineKind::Blank {
                add_text(&mut self.engine, self.body, "", theme.style(LineKind::Body));
            } else {
                add_text(
                    &mut self.engine,
                    self.body,
                    text.clone(),
                    theme.style(*kind),
                );
            }
        }
        self.engine.begin_frame();
        self.engine.commit_frame();
        let frame = self.renderer.render_full(self.engine.arena_mut());
        if !frame.output_data.is_empty() {
            let _ = self.out.write_all(&frame.output_data);
            let _ = self.out.flush();
        }
    }

    fn resize(&mut self, width: u16, height: u16) {
        self.width = width;
        self.height = height;
        self.renderer.resize(width, height);
        let root = self.engine.arena().root();
        self.engine.set_layout(
            root,
            LayoutProps {
                width: Some(Sizing::Percent(1.0)),
                height: Some(Sizing::Percent(1.0)),
                ..LayoutProps::default()
            },
        );
    }
}

fn add_text(
    engine: &mut Engine,
    parent: NodeId,
    content: impl Into<String>,
    style: Style,
) -> NodeId {
    let id = engine.create_node(NodeKind::Text);
    engine.set_layout(
        id,
        LayoutProps {
            direction: FlexDirection::Column,
            width: Some(Sizing::Percent(1.0)),
            height: Some(Sizing::Points(1.0)),
            flex_shrink: 0.0,
            ..LayoutProps::default()
        },
    );
    engine.set_style(id, style);
    engine.set_text(id, content);
    let _ = engine.append_child(parent, id);
    id
}

/// Wraps one logical line to the terminal width (character approximation;
/// the engine's own text wrapping handles anything wider than this).
fn wrap_line(text: &str, width: usize) -> Vec<String> {
    if width == 0 || text.chars().count() <= width {
        return vec![text.to_string()];
    }
    let mut lines = Vec::new();
    let mut current = String::new();
    let mut current_len = 0usize;
    for word in text.split(' ') {
        let word_len = word.chars().count();
        if current_len > 0 && current_len + 1 + word_len > width {
            lines.push(current);
            current = String::new();
            current_len = 0;
        }
        if !current.is_empty() {
            current.push(' ');
            current_len += 1;
        }
        current.push_str(word);
        current_len += word_len;
    }
    if !current.is_empty() || lines.is_empty() {
        lines.push(current);
    }
    lines
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn screen_lines(model: &Model, width: u16) -> Vec<(String, LineKind)> {
    let width = usize::from(width.max(20));
    let mut raw: Vec<(String, LineKind)> = Vec::new();
    if model.help {
        for line in [
            "Keyboard",
            "  1–5        switch screen",
            "  Ctrl+P     command palette",
            "  r          refresh",
            "  ?          this help",
            "  q          quit (Ctrl+C also quits)",
            "  ←/→        Stats: switch provider · Automation: ↑/↓ choose monitor, t toggles (asks first)",
            "  Ctrl+T     toggle theme",
        ] {
            raw.push((line.to_string(), LineKind::Body));
        }
        return wrap_all(raw, width);
    }
    if let Some(palette) = &model.palette {
        raw.push((
            format!("Type a command… {}", palette.query),
            LineKind::Title,
        ));
        raw.push((String::new(), LineKind::Blank));
        for (index, action) in model.filtered_actions().iter().enumerate() {
            let marker = if index == palette.selected {
                "❯"
            } else {
                " "
            };
            raw.push((
                format!("{marker} {} — {}", action.label, action.hint),
                if index == palette.selected {
                    LineKind::Accent
                } else {
                    LineKind::Body
                },
            ));
        }
        return wrap_all(raw, width);
    }
    match model.route {
        Route::Usage => usage_lines(model, &mut raw),
        Route::Stats => stats_lines_screen(model, &mut raw),
        Route::Processes => processes_lines(model, &mut raw),
        Route::Automation => automation_lines_screen(model, &mut raw),
        Route::Settings => settings_lines(model, &mut raw),
    }
    if let Some(confirm) = &model.confirm {
        let mut prefixed = vec![
            (confirm.prompt.clone(), LineKind::Accent),
            (
                "Press y to confirm, n to cancel.".to_string(),
                LineKind::Muted,
            ),
            (String::new(), LineKind::Blank),
        ];
        prefixed.extend(raw);
        raw = prefixed;
    }
    if let Some(error) = &model.error {
        raw.insert(0, (error.clone(), LineKind::Error));
        raw.insert(1, (String::new(), LineKind::Blank));
    }
    wrap_all(raw, width)
}

fn wrap_all(lines: Vec<(String, LineKind)>, width: usize) -> Vec<(String, LineKind)> {
    let mut out = Vec::new();
    for (text, kind) in lines {
        if kind == LineKind::Blank {
            out.push((text, kind));
            continue;
        }
        for wrapped in wrap_line(&text, width) {
            out.push((wrapped, kind));
        }
    }
    out
}

fn usage_lines(model: &Model, raw: &mut Vec<(String, LineKind)>) {
    let Some(snapshots) = &model.usage else {
        raw.push(("Reading usage…".to_string(), LineKind::Muted));
        return;
    };
    let now = now_secs();
    for snapshot in snapshots {
        for line in format_usage_snapshot(snapshot, now) {
            raw.push((line, LineKind::Body));
        }
        raw.push((String::new(), LineKind::Blank));
    }
}

fn stats_lines_screen(model: &Model, raw: &mut Vec<(String, LineKind)>) {
    let provider = model.stats_provider;
    match model.stats.get(&provider) {
        Some(usage) => {
            for line in stats_lines(provider, usage) {
                raw.push((line, LineKind::Body));
            }
            raw.push((
                format!(
                    "←/→ switch provider. Full tables: agentgauge stats --provider {}",
                    provider.as_str()
                ),
                LineKind::Muted,
            ));
        }
        None => {
            let state = if model.stats_pending {
                "Reading"
            } else {
                "No activity read yet for"
            };
            raw.push((
                format!("{state} {} account activity…", provider_label(provider)),
                LineKind::Muted,
            ));
        }
    }
}

fn processes_lines(model: &Model, raw: &mut Vec<(String, LineKind)>) {
    let Some(report) = &model.processes else {
        raw.push(("Reading processes…".to_string(), LineKind::Muted));
        return;
    };
    for line in process_lines(report) {
        raw.push((line, LineKind::Body));
    }
}

fn automation_lines_screen(model: &Model, raw: &mut Vec<(String, LineKind)>) {
    let (Some(monitors), Some(kickoff)) = (&model.automation, &model.kickoff) else {
        raw.push(("Reading rollover monitors…".to_string(), LineKind::Muted));
        return;
    };
    raw.push((
        "Rollover monitors (send nothing; they watch reset windows)".to_string(),
        LineKind::Title,
    ));
    for (index, monitor) in monitors.iter().enumerate() {
        let marker = if index == model.monitor_cursor {
            "❯"
        } else {
            " "
        };
        raw.push((
            format!(
                "{marker} {:<12} {}",
                monitor.kind.as_str(),
                if monitor.running {
                    "running"
                } else {
                    "stopped"
                }
            ),
            if index == model.monitor_cursor {
                LineKind::Accent
            } else {
                LineKind::Body
            },
        ));
    }
    raw.push((String::new(), LineKind::Blank));
    raw.push((
        "Scheduled kickoff (sends one prompt per window; opt-in only)".to_string(),
        LineKind::Title,
    ));
    for subscription in &kickoff.subscriptions {
        raw.push((
            format!(
                "  {:<12} {}",
                subscription.kind.as_str(),
                if subscription.enabled {
                    format!(
                        "enabled ({})",
                        if subscription.effective_model.is_empty() {
                            "default model"
                        } else {
                            subscription.effective_model.as_str()
                        }
                    )
                } else {
                    "disabled".to_string()
                }
            ),
            LineKind::Body,
        ));
    }
    raw.push((String::new(), LineKind::Blank));
    raw.push((
        "Toggle a monitor: ↑/↓ choose, then t (asks before persisting). Kickoff opt-ins stay on the desktop's Automation screen: a scheduled prompt spends quota."
            .to_string(),
        LineKind::Muted,
    ));
}

fn settings_lines(model: &Model, raw: &mut Vec<(String, LineKind)>) {
    match &model.info {
        Some(info) => {
            raw.push((
                format!(
                    "AgentGauge {} · {}/{} · {}",
                    info.app_version,
                    info.os,
                    info.arch,
                    info.os_version.as_deref().unwrap_or("unknown OS version")
                ),
                LineKind::Title,
            ));
            raw.push((
                format!("Repository: {}", info.links.repository),
                LineKind::Body,
            ));
        }
        None => raw.push(("Reading build facts…".to_string(), LineKind::Muted)),
    }
    raw.push((String::new(), LineKind::Blank));
    raw.push((
        "The macOS system widget is placed from the system's own widget gallery; its status lives in the desktop app's Settings screen."
            .to_string(),
        LineKind::Muted,
    ));
    match &model.onboarding {
        Some(progress) => {
            raw.push((
                format!(
                    "First-run flow: {} (step {} of {})",
                    if progress.dismissed || !progress.visible {
                        "finished or dismissed"
                    } else {
                        "in progress"
                    },
                    progress.index + 1,
                    progress.total
                ),
                LineKind::Body,
            ));
            raw.push((
                "Finish or dismiss it from the command palette (Ctrl+P, search \"onboarding\")."
                    .to_string(),
                LineKind::Muted,
            ));
        }
        None => raw.push(("First-run flow: unknown".to_string(), LineKind::Muted)),
    }
}

fn tabs_line(model: &Model) -> String {
    ROUTES
        .iter()
        .map(|route| {
            if *route == model.route {
                format!("▶{}◀", route.label())
            } else {
                route.label().to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("   ")
}

fn header_line(model: &Model) -> String {
    let version = model
        .info
        .as_ref()
        .map(|info| info.app_version.as_str())
        .unwrap_or("");
    if model.connected() {
        format!("AgentGauge  ● connected  ·  v{version}")
    } else {
        "AgentGauge  connecting…".to_string()
    }
}

fn footer_line(model: &Model) -> String {
    if model.confirm.is_some() {
        CONFIRM_HINTS.to_string()
    } else if model.palette.is_some() {
        PALETTE_HINTS.to_string()
    } else if model.help {
        "esc close help · q quit".to_string()
    } else {
        BASE_HINTS.to_string()
    }
}

const ALL_KINDS: [ProviderKind; 5] = [
    ProviderKind::Codex,
    ProviderKind::Zai,
    ProviderKind::Minimax,
    ProviderKind::Kimi,
    ProviderKind::Antigravity,
];

fn cycle_provider(current: ProviderKind, forward: bool) -> ProviderKind {
    let index = ALL_KINDS
        .iter()
        .position(|kind| *kind == current)
        .unwrap_or(0);
    let next = if forward {
        (index + 1) % ALL_KINDS.len()
    } else {
        (index + ALL_KINDS.len() - 1) % ALL_KINDS.len()
    };
    ALL_KINDS[next]
}

/// Runs the worker loop: every read goes through `commands::handle`.
fn run_worker(backend: Arc<dyn Backend>, cmds: Receiver<Cmd>, msgs: Sender<Msg>) {
    while let Ok(cmd) = cmds.recv() {
        let msg = match cmd {
            Cmd::LoadUsage => match backend.call(&AppRequest::ReadUsage) {
                Ok(agentgauge_core::protocol::AppResponse::Usage { snapshots }) => {
                    Msg::Usage(snapshots)
                }
                Ok(_) => Msg::Failed("unexpected usage response".to_string()),
                Err(error) => Msg::Failed(error.message),
            },
            Cmd::LoadInfo => match backend.call(&AppRequest::AppInfo) {
                Ok(agentgauge_core::protocol::AppResponse::AppInfo { info }) => {
                    Msg::Info(Box::new(info))
                }
                Ok(_) => Msg::Failed("unexpected app-info response".to_string()),
                Err(error) => Msg::Failed(error.message),
            },
            Cmd::LoadAutomation => {
                let monitors = backend.call(&AppRequest::AutomationState);
                let kickoff = backend.call(&AppRequest::KickoffState);
                match (monitors, kickoff) {
                    (
                        Ok(agentgauge_core::protocol::AppResponse::Automation { monitors }),
                        Ok(agentgauge_core::protocol::AppResponse::Kickoff { state }),
                    ) => Msg::Automation(monitors, Box::new(state)),
                    (Err(error), _) => Msg::Failed(error.message),
                    (_, Err(error)) => Msg::Failed(error.message),
                    _ => Msg::Failed("unexpected automation response".to_string()),
                }
            }
            Cmd::LoadProcesses => match backend.call(&AppRequest::ProcessInsights) {
                Ok(agentgauge_core::protocol::AppResponse::ProcessInsights { insights }) => {
                    Msg::Processes(Box::new(insights))
                }
                Ok(_) => Msg::Failed("unexpected process response".to_string()),
                Err(error) => Msg::Failed(error.message),
            },
            Cmd::LoadStats(kind) => {
                match backend.call(&AppRequest::ReadAccountUsage { provider: kind }) {
                    Ok(agentgauge_core::protocol::AppResponse::AccountUsage { usage }) => {
                        Msg::Stats(kind, Ok(Box::new(usage)))
                    }
                    Ok(_) => Msg::Stats(kind, Err("unexpected stats response".to_string())),
                    Err(error) => Msg::Stats(kind, Err(error.message)),
                }
            }
            Cmd::LoadOnboarding => match backend.call(&AppRequest::OnboardingProgress) {
                Ok(agentgauge_core::protocol::AppResponse::Onboarding { progress }) => {
                    Msg::Onboarding(progress)
                }
                Ok(_) => Msg::Failed("unexpected onboarding response".to_string()),
                Err(error) => Msg::Failed(error.message),
            },
            Cmd::SetMonitor { kind, enabled } => {
                let request = if enabled {
                    AppRequest::StartAutomation { kind }
                } else {
                    AppRequest::StopAutomation { kind }
                };
                match backend.call(&request) {
                    Ok(agentgauge_core::protocol::AppResponse::Automation { monitors }) => {
                        match backend.call(&AppRequest::KickoffState) {
                            Ok(agentgauge_core::protocol::AppResponse::Kickoff { state }) => {
                                Msg::Automation(monitors, Box::new(state))
                            }
                            _ => Msg::Failed(
                                "monitor changed but state could not be re-read".to_string(),
                            ),
                        }
                    }
                    Ok(_) => Msg::Failed("unexpected automation response".to_string()),
                    Err(error) => Msg::Failed(error.message),
                }
            }
            Cmd::SetOnboarding { step, dismissed } => {
                match backend.call(&AppRequest::SetOnboardingStep { step, dismissed }) {
                    Ok(agentgauge_core::protocol::AppResponse::Onboarding { progress }) => {
                        Msg::Onboarding(progress)
                    }
                    Ok(_) => Msg::Failed("unexpected onboarding response".to_string()),
                    Err(error) => Msg::Failed(error.message),
                }
            }
        };
        if msgs.send(msg).is_err() {
            return;
        }
    }
}

/// Runs the interactive application until the user quits.
pub fn run_tui(backend: Arc<dyn Backend>) -> i32 {
    let Some(mut host) = Host::new() else {
        eprintln!("agentgauge: the interactive interface needs a terminal.");
        return 1;
    };
    let (cmd_tx, cmd_rx) = channel::<Cmd>();
    let (msg_tx, msg_rx) = channel::<Msg>();
    let worker_state = Arc::clone(&backend);
    std::thread::spawn(move || run_worker(worker_state, cmd_rx, msg_tx));

    let mut model = Model::new();
    let _ = cmd_tx.send(Cmd::LoadUsage);
    let _ = cmd_tx.send(Cmd::LoadInfo);
    let mut dirty = true;
    let mut last_refresh = Instant::now();

    let code = 'main: loop {
        match event::poll(Duration::from_millis(100)) {
            Ok(true) => match event::read() {
                Ok(Event::Key(key)) if key.kind == KeyEventKind::Press => {
                    if handle_key(&mut model, &cmd_tx, key.code, key.modifiers) {
                        break 'main 0;
                    }
                    dirty = true;
                }
                Ok(Event::Resize(width, height)) => {
                    host.resize(width, height);
                    dirty = true;
                }
                Err(_) => std::thread::sleep(Duration::from_millis(100)),
                _ => {}
            },
            Ok(false) => {}
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
        loop {
            match msg_rx.try_recv() {
                Ok(msg) => {
                    apply_msg(&mut model, &cmd_tx, msg);
                    dirty = true;
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => break 'main 1,
            }
        }
        if last_refresh.elapsed() >= Duration::from_secs(30) {
            last_refresh = Instant::now();
            let _ = cmd_tx.send(Cmd::LoadUsage);
            dirty = true;
        }
        if dirty {
            dirty = false;
            let theme = if model.light {
                Theme::light()
            } else {
                Theme::dark()
            };
            let header = header_line(&model);
            let tabs = tabs_line(&model);
            let footer = footer_line(&model);
            let lines = screen_lines(&model, host.width);
            host.draw_themed(theme, &header, &tabs, &footer, &lines);
        }
    };
    host.shutdown();
    code
}

fn apply_msg(model: &mut Model, cmd_tx: &Sender<Cmd>, msg: Msg) {
    match msg {
        Msg::Usage(snapshots) => {
            let first_live = snapshots
                .iter()
                .find(|snapshot| {
                    snapshot.freshness != agentgauge_core::domain::Freshness::Unavailable
                })
                .map(|snapshot| snapshot.provider);
            model.usage = Some(snapshots);
            model.error = None;
            if model.route == Route::Stats
                && !model.stats_chosen
                && !model.stats.contains_key(&model.stats_provider)
                && !model.stats_pending
            {
                if let Some(kind) = first_live {
                    model.stats_provider = kind;
                    model.stats_chosen = true;
                }
                model.stats_pending = true;
                let _ = cmd_tx.send(Cmd::LoadStats(model.stats_provider));
            }
        }
        Msg::Info(info) => model.info = Some(*info),
        Msg::Automation(monitors, kickoff) => {
            model.automation = Some(monitors);
            model.kickoff = Some(*kickoff);
        }
        Msg::Processes(report) => model.processes = Some(*report),
        Msg::Stats(kind, Ok(usage)) => {
            model.stats_pending = false;
            model.stats.insert(kind, *usage);
        }
        Msg::Stats(_, Err(message)) => {
            model.stats_pending = false;
            model.error = Some(message);
        }
        Msg::Onboarding(progress) => model.onboarding = Some(progress),
        Msg::Failed(message) => model.error = Some(message),
    }
}

fn navigate(model: &mut Model, cmd_tx: &Sender<Cmd>, route: Route) {
    model.route = route;
    model.error = None;
    match route {
        Route::Processes if model.processes.is_none() => {
            let _ = cmd_tx.send(Cmd::LoadProcesses);
        }
        Route::Automation if model.automation.is_none() => {
            let _ = cmd_tx.send(Cmd::LoadAutomation);
        }
        Route::Stats => {
            if model.stats.is_empty() && !model.stats_chosen {
                if let Some(usage) = &model.usage {
                    if let Some(first_live) = usage
                        .iter()
                        .find(|snapshot| {
                            snapshot.freshness != agentgauge_core::domain::Freshness::Unavailable
                        })
                        .map(|snapshot| snapshot.provider)
                    {
                        model.stats_provider = first_live;
                        model.stats_chosen = true;
                    }
                }
            }
            if !model.stats.contains_key(&model.stats_provider) && !model.stats_pending {
                model.stats_pending = true;
                let _ = cmd_tx.send(Cmd::LoadStats(model.stats_provider));
            }
        }
        Route::Settings if model.onboarding.is_none() => {
            let _ = cmd_tx.send(Cmd::LoadOnboarding);
            let _ = cmd_tx.send(Cmd::LoadInfo);
        }
        _ => {}
    }
}

fn confirm_monitor(model: &mut Model, kind: ProviderKind) {
    let running = model
        .automation
        .as_ref()
        .and_then(|monitors| monitors.iter().find(|m| m.kind == kind))
        .map(|monitor| monitor.running)
        .unwrap_or(false);
    let verb = if running { "Stop" } else { "Start" };
    model.confirm = Some(ConfirmState {
        prompt: format!(
            "{verb} the {} rollover monitor? It watches reset windows and sends nothing.",
            provider_label(kind)
        ),
        action: ConfirmAction::ToggleMonitor {
            kind,
            enabled: !running,
        },
    });
}

fn execute_action(model: &mut Model, cmd_tx: &Sender<Cmd>, action: &PaletteAction) -> bool {
    match action.id {
        "go-usage" => navigate(model, cmd_tx, Route::Usage),
        "go-stats" => navigate(model, cmd_tx, Route::Stats),
        "go-processes" => navigate(model, cmd_tx, Route::Processes),
        "go-automation" => navigate(model, cmd_tx, Route::Automation),
        "go-settings" => navigate(model, cmd_tx, Route::Settings),
        "refresh-usage" => {
            let _ = cmd_tx.send(Cmd::LoadUsage);
        }
        "refresh-all" => {
            let _ = cmd_tx.send(Cmd::LoadUsage);
            let _ = cmd_tx.send(Cmd::LoadAutomation);
            let _ = cmd_tx.send(Cmd::LoadProcesses);
            let _ = cmd_tx.send(Cmd::LoadInfo);
        }
        "toggle-theme" => model.light = !model.light,
        "help" => model.help = !model.help,
        "quit" => return true,
        "toggle-monitor" => {
            if let Some(kind) = provider_from_hint(&action.hint) {
                confirm_monitor(model, kind);
            }
        }
        "onboarding-finish" => {
            model.confirm = Some(ConfirmState {
                prompt: "Mark the first-run flow finished?".to_string(),
                action: ConfirmAction::FinishOnboarding,
            });
        }
        "onboarding-dismiss" => {
            model.confirm = Some(ConfirmState {
                prompt: "Dismiss the first-run flow for now?".to_string(),
                action: ConfirmAction::DismissOnboarding,
            });
        }
        _ => {}
    }
    false
}

fn provider_from_hint(hint: &str) -> Option<ProviderKind> {
    let kind = hint.strip_prefix("automation:")?;
    ALL_KINDS
        .iter()
        .copied()
        .find(|candidate| candidate.as_str() == kind)
}

/// Handles one key press. Returns true when the app should quit.
fn handle_key(
    model: &mut Model,
    cmd_tx: &Sender<Cmd>,
    code: KeyCode,
    modifiers: KeyModifiers,
) -> bool {
    let ctrl = modifiers.contains(KeyModifiers::CONTROL);
    if ctrl && code == KeyCode::Char('c') {
        return true;
    }
    if model.confirm.is_some() {
        match code {
            KeyCode::Char('y') | KeyCode::Char('Y') | KeyCode::Enter => {
                let confirm = model.confirm.take().expect("confirm open");
                match confirm.action {
                    ConfirmAction::ToggleMonitor { kind, enabled } => {
                        let _ = cmd_tx.send(Cmd::SetMonitor { kind, enabled });
                    }
                    ConfirmAction::FinishOnboarding => {
                        let _ = cmd_tx.send(Cmd::SetOnboarding {
                            step: OnboardingStep::Done,
                            dismissed: false,
                        });
                    }
                    ConfirmAction::DismissOnboarding => {
                        let step = model
                            .onboarding
                            .as_ref()
                            .map(|progress| progress.step)
                            .unwrap_or(OnboardingStep::Welcome);
                        let _ = cmd_tx.send(Cmd::SetOnboarding {
                            step,
                            dismissed: true,
                        });
                    }
                }
            }
            KeyCode::Char('n') | KeyCode::Char('N') | KeyCode::Esc => {
                model.confirm = None;
            }
            _ => {}
        }
        return false;
    }
    if model.palette.is_some() {
        match code {
            KeyCode::Esc => model.palette = None,
            KeyCode::Enter => {
                let actions = model.filtered_actions();
                let selected = actions
                    .get(model.palette.as_ref().expect("palette").selected)
                    .cloned();
                model.palette = None;
                if let Some(action) = selected {
                    if execute_action(model, cmd_tx, &action) {
                        return true;
                    }
                }
            }
            KeyCode::Up => {
                let palette = model.palette.as_mut().expect("palette");
                palette.selected = palette.selected.saturating_sub(1);
            }
            KeyCode::Down => {
                let count = model.filtered_actions().len();
                let palette = model.palette.as_mut().expect("palette");
                if count > 0 && palette.selected + 1 < count {
                    palette.selected += 1;
                }
            }
            KeyCode::Backspace => {
                if let Some(palette) = model.palette.as_mut() {
                    palette.query.pop();
                    palette.selected = 0;
                }
            }
            KeyCode::Char(ch) if !ctrl => {
                if let Some(palette) = model.palette.as_mut() {
                    palette.query.push(ch);
                    palette.selected = 0;
                }
            }
            _ => {}
        }
        return false;
    }
    if ctrl && code == KeyCode::Char('p') {
        model.palette = Some(PaletteState::new());
        return false;
    }
    if ctrl && code == KeyCode::Char('t') {
        model.light = !model.light;
        return false;
    }
    match code {
        KeyCode::Char('q') if !ctrl => true,
        KeyCode::Char('?') => {
            model.help = !model.help;
            false
        }
        KeyCode::Esc if model.help => {
            model.help = false;
            false
        }
        KeyCode::Char(ch @ '1'..='5') if !ctrl => {
            if let Some(route) = Route::from_index((ch as usize) - ('1' as usize)) {
                navigate(model, cmd_tx, route);
            }
            false
        }
        KeyCode::Char('r') if !ctrl => {
            let _ = cmd_tx.send(Cmd::LoadUsage);
            match model.route {
                Route::Processes => {
                    let _ = cmd_tx.send(Cmd::LoadProcesses);
                }
                Route::Automation => {
                    let _ = cmd_tx.send(Cmd::LoadAutomation);
                }
                Route::Settings => {
                    let _ = cmd_tx.send(Cmd::LoadInfo);
                    let _ = cmd_tx.send(Cmd::LoadOnboarding);
                }
                Route::Stats => {
                    model.stats_pending = true;
                    let _ = cmd_tx.send(Cmd::LoadStats(model.stats_provider));
                }
                Route::Usage => {}
            }
            false
        }
        KeyCode::Left if model.route == Route::Stats => {
            model.error = None;
            model.stats_chosen = true;
            model.stats_provider = cycle_provider(model.stats_provider, false);
            if !model.stats.contains_key(&model.stats_provider) {
                model.stats_pending = true;
                let _ = cmd_tx.send(Cmd::LoadStats(model.stats_provider));
            }
            false
        }
        KeyCode::Right if model.route == Route::Stats => {
            model.error = None;
            model.stats_chosen = true;
            model.stats_provider = cycle_provider(model.stats_provider, true);
            if !model.stats.contains_key(&model.stats_provider) {
                model.stats_pending = true;
                let _ = cmd_tx.send(Cmd::LoadStats(model.stats_provider));
            }
            false
        }
        KeyCode::Up if model.route == Route::Automation => {
            model.monitor_cursor = model.monitor_cursor.saturating_sub(1);
            false
        }
        KeyCode::Down if model.route == Route::Automation => {
            let count = model.automation.as_ref().map_or(0, Vec::len);
            if count > 0 && model.monitor_cursor + 1 < count {
                model.monitor_cursor += 1;
            }
            false
        }
        KeyCode::Char('t') if !ctrl && model.route == Route::Automation => {
            if let Some(monitors) = &model.automation {
                if let Some(monitor) = monitors.get(model.monitor_cursor) {
                    let kind = monitor.kind;
                    confirm_monitor(model, kind);
                }
            }
            false
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_wrap_to_the_terminal_width() {
        let wrapped = wrap_line("one two three four five", 11);
        assert!(wrapped.iter().all(|line| line.chars().count() <= 11));
        assert!(wrapped.len() >= 2);
    }

    #[test]
    fn tabs_mark_only_the_active_route() {
        let mut model = Model::new();
        let tabs = tabs_line(&model);
        assert!(tabs.contains("▶Usage◀"));
        assert_one_active(&tabs);
        model.route = Route::Automation;
        let tabs = tabs_line(&model);
        assert!(tabs.contains("▶Automation◀"));
        assert_one_active(&tabs);
    }

    fn assert_one_active(tabs: &str) {
        assert_eq!(tabs.matches('▶').count(), 1);
    }

    #[test]
    fn palette_filter_is_case_insensitive_substring() {
        let mut model = Model::new();
        model.palette = Some(PaletteState {
            query: "MONITOR".to_string(),
            selected: 0,
        });
        assert!(model.filtered_actions().is_empty());
        model.automation = Some(vec![]);
        model.palette = Some(PaletteState {
            query: "quit".to_string(),
            selected: 0,
        });
        let filtered = model.filtered_actions();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].id, "quit");
    }

    #[test]
    fn provider_cycling_wraps_both_ways() {
        assert_eq!(
            cycle_provider(ProviderKind::Codex, false),
            ProviderKind::Antigravity
        );
        assert_eq!(
            cycle_provider(ProviderKind::Antigravity, true),
            ProviderKind::Codex
        );
    }
}
