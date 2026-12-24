#!/usr/bin/env bash
# Question 5, TLS. curl and Node's fetch to a real HTTPS host under offsets
# of 0, +30d, +400d and +4000d, on a clock file of its own (so it never moves the
# shared one). Behind an intercepting proxy the certificate checked is the
# proxy's, so the first lines print which leaf curl verified and its window.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
host="${1:-registry.npmjs.org}"
export SIM_CLOCK_FILE="${SIM_CLOCK_FILE_TLS:-/tmp/sim-clock/tls.rc}"
echo "+0" >"$SIM_CLOCK_FILE"

echo "leaf certificate curl verifies for $host (real clock):"
curl -sv -o /dev/null -m 15 "https://$host/" 2>&1 | grep -E '^\*  (subject|issuer|start date|expire date):' || echo "(curl could not connect)"

prev=0
for days in 0 20 30 400; do
  [ "$days" -gt "$prev" ] && "$here/advance.sh" "+$((days - prev))d" >/dev/null
  prev="$days"
  echo "--- offset +${days}d: date=$("$here/run.sh" date -u +%FT%TZ)"
  echo "curl:  $("$here/run.sh" curl -sS -o /dev/null -m 15 -w 'HTTP %{http_code}' "https://$host/" 2>&1 | head -c 200)"
  echo "node (libfaketime): $(NODE_NO_WARNINGS=1 NODE_USE_ENV_PROXY=1 "$here/run.sh" node -e "fetch('https://$host/').then(r=>console.log('HTTP',r.status),e=>console.log('error:',e.cause?.code??'',e.cause?.message??e.message))" 2>&1 | head -c 200)"
  echo "node (fake-date.mjs): $(SIM_CLOCK_NODE=import NODE_NO_WARNINGS=1 NODE_USE_ENV_PROXY=1 "$here/run.sh" node -e "fetch('https://$host/').then(r=>console.log('HTTP',r.status,'Date',new Date().toISOString()),e=>console.log('error:',e.cause?.code??'',e.cause?.message??e.message))" 2>&1 | head -c 200)"
done
echo "+0" >"$SIM_CLOCK_FILE"
