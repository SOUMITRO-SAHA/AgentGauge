#!/usr/bin/env bash

set -euo pipefail

WIDGET_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INTENT="$WIDGET_DIR/Sources/RefreshWidgetIntent.swift"
VIEW="$WIDGET_DIR/Sources/UsageWidget.swift"
ENTITLEMENTS="$WIDGET_DIR/Resources/AIStatsWidget.entitlements"

grep -Fq 'WidgetRefreshRequest' "$INTENT"
grep -Fq 'invalidatableContent()' "$VIEW"
# A timed-out intent may only write its failure when nobody answered it and
# no newer tap replaced its request — otherwise its write clobbers the
# host's success (or the newer tap's pending state) and the widget shows a
# failure that never happened. The definition plus both guarded writes
# (timeout and error paths) must be present.
guard_uses="$(grep -Fc 'mayWriteTimeoutFailure' "$INTENT" || true)"
if [ "$guard_uses" -lt 3 ]; then
  printf 'timeout failure writes must go through mayWriteTimeoutFailure (found %s)\n' "$guard_uses" >&2
  exit 1
fi
grep -Fq 'currentRequestID' "$INTENT"
if grep -Eq 'com.apple.security.network.client|files.absolute-path' "$ENTITLEMENTS"; then
  printf 'widget must not gain network or CLI access\n' >&2
  exit 1
fi
