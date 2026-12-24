#!/usr/bin/env bash
# Question 4 (and the session half of 5). The real app under a clock thirty
# days ahead: its own Postgres (pg.sh, separate data dir and port), the boot,
# the built server, `pnpm worker`, all under one fake clock file. Asks
# /api/health, signs up the first user, then jumps one day and asks again,
# then eight more days and asks whether the session survives.
#
# Needs `pnpm exec turbo run build --filter=@spaces/web` first. Throwaway
# secrets are generated into $work and never printed. SIM_CLOCK_NODE=import
# runs the hybrid: Postgres under libfaketime, Node under fake-date.mjs.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
work="${SIM_APP_DIR:-/tmp/sim-clock/app}"
port="${SIM_APP_PORT:-3955}"
pgport="${SIM_APP_PG_PORT:-55433}"

export SIM_CLOCK_FILE="$work/faketime.rc"
export SIM_PG_DIR="$work/pgdata"
export SIM_PG_PORT="$pgport"
mkdir -p "$work/data"
chmod 0755 "$work"
pids=()
cleanup() {
  for p in "${pids[@]}"; do kill -TERM -- "-$p" 2>/dev/null || true; done
  sleep 7
  for p in "${pids[@]}"; do kill -KILL -- "-$p" 2>/dev/null || true; done
  "$here/pg.sh" stop >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "+0" >"$SIM_CLOCK_FILE"
chmod 0644 "$SIM_CLOCK_FILE"
"$here/advance.sh" +30d
"$here/pg.sh" start >/dev/null
"$here/pg.sh" psql -qc "drop database if exists spaces_sim" -c "create database spaces_sim owner spaces"
"$here/pg.sh" psql -d spaces_sim -qc "create extension if not exists vector" 2>&1 | tail -1 || true
echo "postgres now(): $("$here/pg.sh" psql -tAc 'select now()')   real: $(date -u +%FT%TZ)"

export DATABASE_URL
DATABASE_URL="$("$here/pg.sh" url spaces_sim)"
export DATA_DIR="$work/data"
export APP_URL="http://localhost:$port"
export PORT="$port"
export NODE_ENV=production
[ -f "$work/auth.secret" ] || openssl rand -base64 32 >"$work/auth.secret"
export BETTER_AUTH_SECRET
BETTER_AUTH_SECRET="$(cat "$work/auth.secret")"

cd "$repo"
echo "--- boot"
# `pnpm db:migrate:run` (tsx src/db/boot.ts), not dist/boot.mjs: the bundle
# leaves bare imports the image's pruned node_modules resolves and a pnpm
# checkout's root does not.
"$here/run.sh" pnpm --filter @spaces/web db:migrate:run >"$work/boot.log" 2>&1 &&
  echo "boot exit 0" || echo "boot exit $?"
grep -E '\[(migrate|boot|data)\]' "$work/boot.log" | sed "s#$work#\$work#g" | cut -c1-160 | tail -8

echo "--- server and worker"
setsid "$here/run.sh" node apps/web/.output/server/index.mjs >"$work/server.log" 2>&1 &
pids+=("$!")
disown "$!"
setsid "$here/run.sh" pnpm worker >"$work/worker.log" 2>&1 &
pids+=("$!")
disown "$!"

health() {
  echo "[real $(date -u +%T)] GET /api/health -> $(curl -s -m 5 "http://localhost:$port/api/health" || echo 'no answer')"
}
for _ in $(seq 1 60); do
  grep -q 'heartbeat: role' "$work/worker.log" 2>/dev/null && break
  sleep 7
done
grep -E '^\[worker\] (pg-boss started|heartbeat)' "$work/worker.log" | cut -c1-120 || echo "(worker did not report a heartbeat; tail follows)"
sleep 3
health
echo "beat_at in db: $("$here/pg.sh" psql -d spaces_sim -tAc 'select beat_at from worker_heartbeat')"

echo "--- sign up the first user (setup token from DATA_DIR), then read the session"
# The token is minted when the setup gate first runs, i.e. on a page load.
curl -s -m 20 -o /dev/null "http://localhost:$port/setup" || true
token="$(cat "$DATA_DIR/setup-token")"
jar="$work/cookies.txt"
rm -f "$jar"
curl -s -m 10 -c "$jar" -H 'content-type: application/json' -H "origin: $APP_URL" \
  -H "x-setup-token: $token" -o /dev/null -w 'sign-up HTTP %{http_code}\n' \
  -d '{"email":"sim@example.com","password":"sim-clock-password-1","name":"Sim"}' \
  "http://localhost:$port/api/auth/sign-up/email"
session() {
  echo "[real $(date -u +%T)] get-session -> $(curl -s -m 5 -b "$jar" "http://localhost:$port/api/auth/get-session" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s||"null");console.log(j===null?"null (no session)":"session expiresAt="+j.session.expiresAt)})')"
}
session

echo "--- jump +1d"
"$here/advance.sh" +1d
health
sleep 20
health
session

echo "--- jump +8d (past a 7-day session)"
"$here/advance.sh" +8d
sleep 20
health
session

echo "--- errors in the server and worker logs (first 15)"
grep -iE 'error|fatal|unhandled|backwards|skew' "$work/server.log" "$work/worker.log" | sed "s#$work#\$work#g" | cut -c1-200 | head -15 || echo "none"
