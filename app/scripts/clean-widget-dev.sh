#!/bin/bash
#
# Completely clears the AgentGauge Dev widget build after testing: the Dev
# app, its extension processes, its background LaunchAgents, its data files,
# its log directory, and its sandbox container.
#
# A Dev session leaves all of that behind, and a placed Dev widget whose
# worker is gone keeps rendering stale readings with "Refresh failed". This
# command removes everything the dev build created; the production install
# is never touched (production files never carry the -dev suffix, and the
# production label and container are name-scoped out).
#
# macOS owns widget placement: a Dev widget already placed on the desktop
# cannot be removed by this command — remove it by hand (long-press the
# widget, Remove Widget).

set -euo pipefail

dev_app_bundle="$(cd "$(dirname "$0")/.." && pwd)/src-tauri/target/debug/bundle/macos/AgentGauge Widget Dev.app"
dev_appex="${dev_app_bundle}/Contents/PlugIns/AIStatsWidget.appex"
dev_identifier="com.soumitrasaha.agentgauge.widgetdev"
launch_agent_dir="${HOME}/Library/LaunchAgents"
launch_agent_domain="gui/$(id -u)"
support_dir="${HOME}/Library/Application Support/AgentGauge"
dev_labels=(
  "com.soumitrasaha.agentgauge.widgetdev.background"
  "com.soumitrasaha.agentgauge.widgetdev.refresh"
  "com.soumitrasaha.agentgauge.widgetdev.kickoff"
)

if [ "$(uname -s)" != "Darwin" ]; then
  printf 'This cleanup supports macOS only.\n' >&2
  exit 1
fi

removed=""

record() {
  removed="${removed}  $1"$'\n'
}

printf '==> Stopping the Dev app and its extension\n'
if pgrep -f "${dev_app_bundle}/Contents/MacOS" >/dev/null 2>&1; then
  osascript -e 'tell application id "'"${dev_identifier}"'" to quit' >/dev/null 2>&1 || true
fi
pkill -f "${dev_appex}/Contents/MacOS" 2>/dev/null || true

printf '==> Removing the Dev background LaunchAgents\n'
shopt -s nullglob
plists=("${launch_agent_dir}"/com.soumitrasaha.agentgauge.widgetdev*.plist)
for plist in ${plists[@]+"${plists[@]}"}; do
  label="${plist##*/}"
  label="${label%.plist}"
  if launchctl print "${launch_agent_domain}/${label}" >/dev/null 2>&1; then
    launchctl bootout "${launch_agent_domain}" "${plist}" || true
  fi
  rm "${plist}"
  record "LaunchAgent ${label}"
done

printf '==> Removing the Dev app bundle\n'
if [ -d "${dev_app_bundle}" ]; then
  rm -rf "${dev_app_bundle}"
  record "App bundle ${dev_app_bundle}"
fi

printf '==> Deregistering the Dev extension from pluginkit and LaunchServices\n'
pluginkit -r "${dev_appex}" 2>/dev/null || true
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "${dev_app_bundle}" 2>/dev/null || true

printf '==> Removing Dev data files\n'
dev_data=("${support_dir}"/widget-*-dev.* "${support_dir}"/kickoff-dev.json "${support_dir}"/background-service-dev.lock)
for file in ${dev_data[@]+"${dev_data[@]}"}; do
  rm -f "${file}"
  record "Data ${file##*/}"
done
shopt -u nullglob

printf '==> Removing the Dev log directory and sandbox container\n'
for directory in \
  "${HOME}/Library/Application Support/${dev_identifier}" \
  "${HOME}/Library/Containers/${dev_identifier}.widget"; do
  [ -d "${directory}" ] || continue
  if rm -rf "${directory}" 2>/dev/null; then
    record "Directory ${directory}"
  elif [ -d "${directory}/Data" ] && rm -rf "${directory}/Data" 2>/dev/null; then
    record "Contents of ${directory} (the system-managed container skeleton stays)"
  else
    printf 'Could not remove %s; delete it by hand with Full Disk Access if you want it gone.\n' "${directory}"
  fi
done

if [ -n "${removed}" ]; then
  printf '==> Removed:\n%s' "${removed}"
else
  printf '==> Nothing to remove; the dev build was already clear.\n'
fi

printf '==> Verifying no system trace of the dev widget remains\n'
if [ -n "$(pluginkit -m -i "${dev_identifier}" 2>/dev/null || true)" ]; then
  printf 'pluginkit still lists %s; reopen the widget gallery to refresh its list.\n' "${dev_identifier}" >&2
  exit 1
fi
ls_traces="$(/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -dump 2>/dev/null | grep -ic widgetdev || true)"
if [ "${ls_traces}" -ne 0 ]; then
  printf 'LaunchServices still lists the dev app; reopen the widget gallery to refresh its list.\n' >&2
  exit 1
fi
printf 'Verified: pluginkit and LaunchServices carry no dev widget trace.\n'

printf '==> One manual step remains: remove the placed AgentGauge Dev widget by hand\n'
printf '    (long-press the widget on the desktop, then Remove Widget) — macOS owns\n'
printf '    placement, so no command can do it. Until then it renders stale data.\n'
printf 'Done. The dev build is cleared; the production install is untouched.\n'
