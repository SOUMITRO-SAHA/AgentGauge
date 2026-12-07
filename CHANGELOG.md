# Changelog

All notable changes to AgentGauge are documented in this file.

## Unreleased

### Added

- **Getting started docs:** [`docs/getting-started.md`](docs/getting-started.md)
  covers GitHub release install, local `build:install`, macOS Gatekeeper
  expectations for ad-hoc-signed builds, and a coding-agent setup playbook.
  The README links install paths and agent handoff instructions.
- **Antigravity CLI integration:** `agy` is detected like the other harnesses
  (`--version`, with `AGENTGAUGE_ANTIGRAVITY_PATH` override); its quota windows
  are read from its own documented `/usage` command (an internal command that
  consumes no quota); its local session record supplies Stats session
  statistics (sessions per day, with no token or cost figures, because
  Antigravity records no token counts locally); the Processes screen tracks
  `agy` processes and the `~/.gemini` footprint; and the desktop widget renders
  Antigravity's per-family quota pools from widget snapshot v3, which upgrades
  earlier snapshots in place.
- `bun run widget:refresh`: restarts the installed widget's extension process
  and the widget host so placed widgets render the installed binary.
  `bun run build:install` runs it automatically after installing.
- `bun run widget:dev:clean`: clears the AgentGauge Dev widget build
  completely — the Dev app, its background LaunchAgent, extension processes,
  `-dev` data files, log directory, sandbox container contents, and its
  pluginkit/LaunchServices registrations. The production install is untouched;
  a placed Dev widget is removed by hand (macOS owns placement).
- **Antigravity automation monitor:** the Automation screen gains a
  monitor-only Antigravity card (shown while the CLI is detected) with the
  same persisted start/stop choice and rollover acknowledgement as the other
  subs, driven by the soonest reset across its quota groups. Unused windows'
  rolling-horizon creep is not reported as a rollover, and no "Hi" is ever
  sent for Antigravity — checks read the internal `/usage` command and spend
  no quota.

### Fixed

- Returning users no longer see the onboarding flow on every app launch. The
  gate now keeps onboarding hidden while persisted progress is loading or if
  the read fails, and shows it only once the stored state confirms a first
  run. Regression coverage pins both the completed-user startup and the
  failed-read case.
- An app reinstall now reaches the placed desktop widgets: the previous
  extension process kept serving the old binary at the same bundle path, and
  pluginkit kept its stale registration, so widgets showed readings from
  before the update.
- The Antigravity `/usage` subprocess read is bounded past process exit (a
  descendant holding stdout could previously stall it indefinitely), parses
  RFC3339 fractional seconds and numeric reset-time offsets, answers an
  absent session record as empty rather than failed, and no longer panics on
  non-ASCII values in third-party summary databases.
- Widget manual refresh no longer reports phantom failures: the host answers
  every well-formed refresh request (including stale ones) and logs each
  outcome, a timed-out widget intent cannot overwrite the host's late
  success or a newer tap, and snapshot publishes only ask WidgetKit to
  reload when the quotas actually changed.
