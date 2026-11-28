#!/bin/bash
#
# Refreshes the OS-registered production widget so placed desktop widgets
# render the installed extension instead of a stale one.
#
# Replacing ~/Applications/AgentGauge.app on disk does not update the widgets
# macOS has already placed: the running AIStatsWidget extension process keeps
# serving the previous binary at the same path, and pluginkit keeps its old
# registration when the bundle id and version are unchanged. This script
# verifies the previous production state, restarts the stale extension and
# the widget host, re-registers the extension, and verifies the registration
# matches the installed bundle afterwards.
#
# Usage: refresh-widgets.sh [previous-version]
# The optional argument is the version the installer replaced, for the
# previous → new report.
#
# macOS owns widget placement: this script never touches pluginkit user
# elections, never adds or removes widgets, and never disturbs the separate
# dev widget — the widget id is always read from the installed appex.

set -euo pipefail

app_dirs=("${HOME}/Applications" "/Applications")
previous_version="${1:-}"

if [ "$(uname -s)" != "Darwin" ]; then
  printf 'This refresh supports macOS only.\n' >&2
  exit 1
fi

installed_bundle=""
for directory in "${app_dirs[@]}"; do
  if [ -d "${directory}/AgentGauge.app" ]; then
    installed_bundle="${directory}/AgentGauge.app"
    break
  fi
done

if [ -z "${installed_bundle}" ]; then
  printf 'No installed AgentGauge.app was found in %s or %s.\n' "${app_dirs[0]}" "${app_dirs[1]}" >&2
  printf 'Install one first with: bun run build:install\n' >&2
  exit 1
fi

app_plist="${installed_bundle}/Contents/Info.plist"
appex="${installed_bundle}/Contents/PlugIns/AIStatsWidget.appex"
appex_plist="${appex}/Contents/Info.plist"
if [ ! -f "${appex_plist}" ]; then
  printf 'The installed app carries no AIStatsWidget.appex at %s.\n' "${appex}" >&2
  exit 1
fi

app_version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${app_plist}")"
appex_version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${appex_plist}")"
widget_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${appex_plist}")"

printf '==> Installed app %s, widget extension %s (%s)\n' "${app_version}" "${appex_version}" "${widget_id}"

registration="$(pluginkit -m -v -i "${widget_id}" 2>/dev/null | grep -F "${appex}" | head -1 || true)"
if [ -n "${registration}" ]; then
  registered_version="$(printf '%s' "${registration}" | sed -E 's/.*\(([^)]*)\).*/\1/')"
  registered_path="$(printf '%s' "${registration}" | awk '{print $NF}')"
  # A failed match must not abort the refresh under set -e.
  registered_at="$(printf '%s' "${registration}" | grep -oE '[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9:]{8} (\+|-)[0-9]{4}' || true)"
  registered_at="${registered_at:-an unknown time}"
  printf '==> Previous production registration: version %s at %s (registered %s)\n' "${registered_version}" "${registered_path}" "${registered_at}"
else
  registered_version=""
  registered_path=""
  printf '==> Previous production registration: none found for %s\n' "${widget_id}"
fi

printf '==> Restarting stale widget extension processes\n'
pkill -f "${appex}/Contents/MacOS" 2>/dev/null || true

if pgrep -x chronod >/dev/null 2>&1; then
  printf '==> Restarting the widget host (chronod)\n'
  killall chronod 2>/dev/null || true
fi

printf '==> Re-registering %s with pluginkit\n' "${appex}"
pluginkit -a "${appex}"

printf '==> Waiting for pluginkit to settle\n'
sleep 3

verified_registration="$(pluginkit -m -v -i "${widget_id}" 2>/dev/null | grep -F "${appex}" | head -1 || true)"
if [ -z "${verified_registration}" ]; then
  printf 'pluginkit does not register %s after the refresh; the placed widgets may not update.\n' "${widget_id}" >&2
  exit 1
fi
verified_path="$(printf '%s' "${verified_registration}" | awk '{print $NF}')"
verified_version="$(printf '%s' "${verified_registration}" | sed -E 's/.*\(([^)]*)\).*/\1/')"

if [ "${verified_path}" != "${appex}" ]; then
  printf 'pluginkit registers %s, not the installed %s.\n' "${verified_path}" "${appex}" >&2
  exit 1
fi
if [ "${verified_version}" != "${appex_version}" ]; then
  printf 'pluginkit registered version %s does not match the installed %s.\n' "${verified_version}" "${appex_version}" >&2
  exit 1
fi

if [ -n "${previous_version}" ] && [ "${previous_version}" != "${appex_version}" ]; then
  printf '==> Widget updated: previous production version %s → %s\n' "${previous_version}" "${appex_version}"
elif [ -n "${registered_version}" ] && [ "${registered_version}" != "${appex_version}" ]; then
  printf '==> Widget updated: registered version %s → %s\n' "${registered_version}" "${appex_version}"
else
  printf '==> Widget verified at version %s; the extension restart delivers the installed binary to placed widgets\n' "${appex_version}"
fi
printf 'Done. Placed widgets pick up the new timeline on their next reload.\n'
