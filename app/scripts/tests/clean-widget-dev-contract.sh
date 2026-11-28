#!/bin/bash
set -euo pipefail

script="$(cd "$(dirname "$0")/.." && pwd)/clean-widget-dev.sh"

grep -Fq '"$(uname -s)" != "Darwin"' "${script}"
grep -Fq "osascript -e 'tell application id" "${script}"
grep -Fq 'pkill -f "${dev_appex}/Contents/MacOS"' "${script}"
grep -Fq 'launchctl bootout "${launch_agent_domain}" "${plist}"' "${script}"
grep -Fq 'rm -rf "${dev_app_bundle}"' "${script}"
grep -Fq '"${support_dir}"/widget-*-dev.*' "${script}"
grep -Fq '"${support_dir}"/kickoff-dev.json' "${script}"
grep -Fq '"${support_dir}"/background-service-dev.lock' "${script}"
grep -Fq 'com.soumitrasaha.agentgauge.widgetdev' "${script}"
grep -Fq 'Remove Widget' "${script}"
grep -Fq 'macOS owns' "${script}"

line() {
  grep -nF "$1" "${script}" | head -1 | cut -d: -f1
}

stop="$(line 'Stopping the Dev app')"
plists="$(line 'Removing the Dev background LaunchAgents')"
bundle="$(line 'Removing the Dev app bundle')"
deregister="$(line 'Deregistering the Dev extension')"
data="$(line 'Removing Dev data files')"
dirs="$(line 'Removing the Dev log directory')"
verify="$(line 'Verifying no system trace')"
note="$(line 'One manual step remains')"

[ "${stop}" -lt "${plists}" ] || { echo 'processes must stop before the LaunchAgents are removed' >&2; exit 1; }
[ "${plists}" -lt "${bundle}" ] || { echo 'the LaunchAgents must go before the app bundle' >&2; exit 1; }
[ "${bundle}" -lt "${deregister}" ] || { echo 'pluginkit and LaunchServices deregistration must follow the bundle removal' >&2; exit 1; }
[ "${deregister}" -lt "${data}" ] || { echo 'deregistration must precede the data-file removal' >&2; exit 1; }
[ "${data}" -lt "${dirs}" ] || { echo 'the data files must go before the log directory and container' >&2; exit 1; }
[ "${dirs}" -lt "${verify}" ] || { echo 'the registry verification must follow every removal' >&2; exit 1; }
[ "${verify}" -lt "${note}" ] || { echo 'the manual placed-widget note must come last' >&2; exit 1; }

grep -Fq 'pluginkit -r "${dev_appex}"' "${script}"
grep -Fq 'lsregister -u "${dev_app_bundle}"' "${script}"
grep -Fq 'pluginkit -m -i "${dev_identifier}"' "${script}"
grep -Fq 'lsregister -dump' "${script}"

if grep -Fq 'com.soumitrasaha.agentgauge.background' "${script}"; then
  echo 'the cleanup must never name the production LaunchAgent label' >&2
  exit 1
fi

if grep -Fq 'pluginkit -e' "${script}"; then
  echo 'the cleanup must never change pluginkit user elections; macOS owns placement' >&2
  exit 1
fi

if grep -Fq 'lsregister -kill' "${script}"; then
  echo 'the cleanup must never kill the whole LaunchServices database' >&2
  exit 1
fi

for expansion in 'in "${plists[@]}"' 'in "${dev_data[@]}"'; do
  if grep -Fq "${expansion}" "${script}"; then
    echo 'bare empty-array expansion aborts under set -u on macOS bash 3.2' >&2
    exit 1
  fi
done

if grep -Eq 'kill(all)? -9|rm -rf /' "${script}"; then
  echo 'the script must not force-kill or remove anything outside its targets' >&2
  exit 1
fi
