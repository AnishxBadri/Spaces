#!/usr/bin/env bash
# Question 2. Postgres (started by pg.sh under the fake clock) against forward
# jumps of one day and thirty days: does now() follow, does the server keep
# working, what does its log say. Leaves the clock where it moved it.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
log="$(dirname "${SIM_PG_DIR:-/tmp/sim-clock/pgdata}")/postgres.log"
q() { "$here/pg.sh" psql -d postgres -tAc "$1"; }

pid="$(head -1 "${SIM_PG_DIR:-/tmp/sim-clock/pgdata}/postmaster.pid")"
echo "postmaster $pid preload: $(tr '\0' '\n' </proc/"$pid"/environ | grep -E '^(LD_PRELOAD|FAKETIME_[A-Z_]+)=' | tr '\n' ' ')"
mark="$(wc -l <"$log")"

q "create table if not exists probe_t(id serial primary key, at timestamptz default now(), pad text)"
step() {
  echo "--- $1   real=$(date -u +%FT%TZ)"
  q "select 'now()='||now()||'  clock_timestamp()='||clock_timestamp()"
  q "insert into probe_t(pad) select repeat('x',200) from generate_series(1,20000); delete from probe_t where id % 2 = 0; select 'rows='||count(*) from probe_t"
}
step "before"
"$here/advance.sh" +1d
sleep 2
step "after +1d"
"$here/advance.sh" +30d
sleep 2
step "after +30d"
q "checkpoint"
q "vacuum analyze probe_t"
echo "--- waiting 40s real for autovacuum, the 30s checkpoint timer and stats"
sleep 40
q "select 'autovacuum='||coalesce(last_autovacuum::text,'never')||' autoanalyze='||coalesce(last_autoanalyze::text,'never')||' vacuum='||coalesce(last_vacuum::text,'never') from pg_stat_user_tables where relname='probe_t'"
q "select 'checkpoints_timed='||checkpoints_timed||' req='||checkpoints_req||' stats_reset='||stats_reset from pg_stat_bgwriter"
q "select 'backends='||count(*) from pg_stat_activity"
echo "--- server log since this probe started (filtered: LOG checkpoint/autovacuum lines and any WARNING/ERROR/FATAL/PANIC)"
tail -n +"$((mark + 1))" "$log" | grep -E 'WARNING|ERROR|FATAL|PANIC|backwards|checkpoint (starting|complete)|automatic (vacuum|analyze)' | cut -c1-220 | tail -30
echo "--- count of WARNING|ERROR|FATAL|PANIC|backwards lines: $(tail -n +"$((mark + 1))" "$log" | grep -cE 'WARNING|ERROR|FATAL|PANIC|backwards' || true)"
