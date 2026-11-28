#!/bin/bash
set -euo pipefail

script="$(cd "$(dirname "$0")/.." && pwd)/refresh-widgets.sh"

grep -Fq '"$(uname -s)" != "Darwin"' "${script}"
grep -Fq '"${HOME}/Applications" "/Applications"' "${script}"
grep -Fq "Print :CFBundleShortVersionString' \"\${app_plist}\"" "${script}"
grep -Fq "Print :CFBundleShortVersionString' \"\${appex_plist}\"" "${script}"
grep -Fq "Print :CFBundleIdentifier' \"\${appex_plist}\"" "${script}"
grep -Fq 'pluginkit -m -v -i "${widget_id}"' "${script}"
grep -Fq 'pkill -f "${appex}/Contents/MacOS"' "${script}"
grep -Fq 'killall chronod' "${script}"
grep -Fq 'pluginkit -a "${appex}"' "${script}"
grep -Fq 'previous production version' "${script}"

line() {
  grep -nF "$1" "${script}" | head -1 | cut -d: -f1
}

locate="$(line 'installed_bundle=""')"
read_state="$(line 'Previous production registration')"
kill_extension="$(line 'pkill -f "${appex}/Contents/MacOS"')"
restart_host="$(line 'killall chronod')"
register="$(line 'pluginkit -a "${appex}"')"
verify="$(line 'pluginkit does not register')"
match="$(line 'does not match the installed')"

[ "${locate}" -lt "${read_state}" ] || { echo 'the installed bundle must be located before reading its state' >&2; exit 1; }
[ "${read_state}" -lt "${kill_extension}" ] || { echo 'the previous production state must be reported before anything is restarted' >&2; exit 1; }
[ "${kill_extension}" -lt "${restart_host}" ] || { echo 'the extension must restart before the widget host' >&2; exit 1; }
[ "${restart_host}" -lt "${register}" ] || { echo 're-registration must follow the host restart' >&2; exit 1; }
[ "${register}" -lt "${verify}" ] || { echo 'the registration must be verified after it is re-created' >&2; exit 1; }
[ "${verify}" -lt "${match}" ] || { echo 'path verification must precede version verification' >&2; exit 1; }

if grep -Fq 'pluginkit -e' "${script}"; then
  echo 'the script must never change pluginkit user elections; macOS owns widget placement' >&2
  exit 1
fi

if grep -E '^registered_at=' "${script}" | grep -qvF '|| true'; then
  echo 'the pluginkit timestamp parse must tolerate a missing match under set -e' >&2
  exit 1
fi

if grep -Fq 'widgetdev' "${script}"; then
  echo 'the script must never touch the dev widget; its id is read from the installed appex' >&2
  exit 1
fi

if grep -Eq 'kill(all)? -9|rm -rf /' "${script}"; then
  echo 'the script must not force-kill or remove anything outside its targets' >&2
  exit 1
fi
