#!/usr/bin/env bash
# Runs a command under the simulated clock. The clock is a libfaketime
# offset file ("+<seconds>"): every process reading it sees real time plus the
# same offset, so processes started at different moments agree, and a move
# made by advance.sh reaches running processes on their next clock read.
#
#   SIM_CLOCK_FILE   the timestamp file (default /tmp/sim-clock/faketime.rc)
#   SIM_CLOCK_MONO   "real" (default) keeps CLOCK_MONOTONIC on real time, so
#                    timers fire on real time; "fake" lets libfaketime shift it
#   FAKETIME_LIB     an explicit path to libfaketime(MT).so.1
#   SIM_CLOCK_NODE   "preload" (default): libfaketime for everything;
#                    "import": no LD_PRELOAD, Node gets fake-date.mjs through
#                    NODE_OPTIONS instead, so only JavaScript's Date moves
#                    (TLS, timers and non-Node children stay on real time)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <command...>" >&2
  exit 2
fi

file="${SIM_CLOCK_FILE:-/tmp/sim-clock/faketime.rc}"
if [ ! -f "$file" ]; then
  mkdir -p "$(dirname "$file")"
  echo "+0" >"$file"
  chmod 0644 "$file"
fi

if [ "${SIM_CLOCK_NODE:-preload}" = "import" ]; then
  export SIM_CLOCK_FILE="$file"
  export NODE_OPTIONS="--import=file://$here/fake-date.mjs${NODE_OPTIONS:+ $NODE_OPTIONS}"
  exec "$@"
fi

find_lib() {
  if [ -n "${FAKETIME_LIB:-}" ]; then
    echo "$FAKETIME_LIB"
    return
  fi
  # The MT build is the pthread-safe one; Node and Postgres both use threads.
  local c
  for c in \
    /usr/lib/x86_64-linux-gnu/faketime/libfaketimeMT.so.1 \
    /usr/lib/aarch64-linux-gnu/faketime/libfaketimeMT.so.1 \
    /usr/local/lib/faketime/libfaketimeMT.so.1 \
    /usr/lib/faketime/libfaketimeMT.so.1 \
    /opt/homebrew/lib/faketime/libfaketime.1.dylib; do
    if [ -f "$c" ]; then
      echo "$c"
      return
    fi
  done
  c="$(find /usr/lib /usr/local/lib -name 'libfaketimeMT.so*' 2>/dev/null | head -1 || true)"
  [ -z "$c" ] && c="$(find /usr/lib /usr/local/lib -name 'libfaketime.so*' 2>/dev/null | head -1 || true)"
  echo "$c"
}

lib="$(find_lib)"
if [ -z "$lib" ] || [ ! -f "$lib" ]; then
  echo "run.sh: libfaketime not found (apt-get install -y faketime, or set FAKETIME_LIB)" >&2
  exit 1
fi

export LD_PRELOAD="$lib${LD_PRELOAD:+:$LD_PRELOAD}"
export FAKETIME_TIMESTAMP_FILE="$file"
# Re-read the file on every clock call, so a move is seen at once.
export FAKETIME_NO_CACHE=1
if [ "${SIM_CLOCK_MONO:-real}" = "real" ]; then
  export FAKETIME_DONT_FAKE_MONOTONIC=1
else
  unset FAKETIME_DONT_FAKE_MONOTONIC
fi
# A child that forks or execs keeps the clock but must not reset its start.
export FAKETIME_DONT_RESET=1

exec "$@"
