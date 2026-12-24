#!/usr/bin/env bash
# Question 1. Runs probe-node.mjs under libfaketime with monotonic real and
# monotonic faked, then under the fake-date.mjs fallback, jumping +1d at ~2.5s and +30d at ~5.5s.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
export SIM_CLOCK_FILE="${SIM_CLOCK_FILE:-/tmp/sim-clock/probe-node.rc}"

for mode in preload:real preload:fake import:real; do
  node_mode="${mode%%:*}"
  mono="${mode##*:}"
  echo "=== SIM_CLOCK_NODE=$node_mode SIM_CLOCK_MONO=$mono (real start $(date -u +%FT%TZ))"
  echo "+0" >"$SIM_CLOCK_FILE"
  SIM_CLOCK_NODE="$node_mode" SIM_CLOCK_MONO="$mono" "$here/run.sh" node "$here/probe-node.mjs" &
  pid=$!
  sleep 2.5
  "$here/advance.sh" +1d | sed 's/^/[advance] /'
  sleep 3
  "$here/advance.sh" +30d | sed 's/^/[advance] /'
  wait "$pid" || echo "node exited $?"
done
echo "+0" >"$SIM_CLOCK_FILE"
