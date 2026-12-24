#!/usr/bin/env bash
# Moves the simulated clock forward to an instant: `advance.sh 2027-02-01T09:00:00Z`.
# Also `advance.sh +1d` / `+30d` / `+3600s` for a relative move.
# Writes libfaketime's relative format ("+<seconds>" from real time) to
# SIM_CLOCK_FILE atomically (temp file + rename in the same directory), and
# refuses any target earlier than the simulated now.
set -euo pipefail

# Called from a process that is itself under the fake clock (a probe), `date`
# here would read the fake time and every offset would compound. Re-exec with
# the preload stripped so "real now" is real.
if [[ "${LD_PRELOAD:-}" == *faketime* ]]; then
  exec env -u LD_PRELOAD -u FAKETIME_TIMESTAMP_FILE -u FAKETIME_NO_CACHE \
    -u FAKETIME_DONT_FAKE_MONOTONIC -u FAKETIME_DONT_RESET -u FAKETIME_SHARED \
    "$0" "$@"
fi

if [ "$#" -ne 1 ]; then
  echo "usage: $0 <ISO instant | +Nd | +Nh | +Ns>" >&2
  exit 2
fi

file="${SIM_CLOCK_FILE:-/tmp/sim-clock/faketime.rc}"
mkdir -p "$(dirname "$file")"

current=0
if [ -f "$file" ]; then
  raw="$(tr -d '[:space:]' <"$file")"
  if [[ "$raw" =~ ^\+([0-9]+)$ ]]; then
    current="${BASH_REMATCH[1]}"
  elif [ -n "$raw" ] && [ "$raw" != "+0" ]; then
    echo "advance.sh: $file holds '$raw', not a '+<seconds>' offset; refusing" >&2
    exit 1
  fi
fi

real_now="$(date -u +%s)"
sim_now=$((real_now + current))

arg="$1"
if [[ "$arg" =~ ^\+([0-9]+)([dhms]?)$ ]]; then
  n="${BASH_REMATCH[1]}"
  case "${BASH_REMATCH[2]}" in
    d) n=$((n * 86400)) ;;
    h) n=$((n * 3600)) ;;
    m) n=$((n * 60)) ;;
    *) ;;
  esac
  target=$((sim_now + n))
else
  if ! target="$(date -u -d "$arg" +%s 2>/dev/null)"; then
    echo "advance.sh: cannot parse '$arg' as a date" >&2
    exit 2
  fi
fi

if [ "$target" -lt "$sim_now" ]; then
  echo "advance.sh: refusing to move backward: simulated now is $(date -u -d "@$sim_now" +%FT%TZ), target $(date -u -d "@$target" +%FT%TZ)" >&2
  exit 1
fi

offset=$((target - real_now))
tmp="$(mktemp "$file.XXXXXX")"
echo "+$offset" >"$tmp"
chmod 0644 "$tmp"
mv -f "$tmp" "$file"
echo "sim clock: $(date -u -d "@$target" +%FT%TZ) (offset +${offset}s)"
