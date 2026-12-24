#!/usr/bin/env bash
# A throwaway Postgres 16 under the fake clock, for the experiments only.
#   pg.sh start | stop | psql [args...] | url
# Data in $SIM_PG_DIR (default /tmp/sim-clock/pgdata), port $SIM_PG_PORT
# (default 55432), trust auth on a local socket and 127.0.0.1, run as the
# `postgres` OS user (Postgres refuses root). Never the system instance.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
bin="${SIM_PG_BIN:-/usr/lib/postgresql/16/bin}"
dir="${SIM_PG_DIR:-/tmp/sim-clock/pgdata}"
port="${SIM_PG_PORT:-55432}"
top="$(dirname "$dir")"
sock="$top/pgsock"
log="$top/postgres.log"
as_pg() { runuser -u postgres -- "$@"; }

case "${1:-}" in
  start)
    mkdir -p "$top"
    chmod 0755 "$top"
    install -d -o postgres -g postgres -m 0755 "$sock"
    if [ ! -f "$dir/PG_VERSION" ]; then
      install -d -o postgres -g postgres -m 0700 "$dir"
      as_pg "$bin/initdb" -D "$dir" -U postgres --auth=trust -E UTF8 >/dev/null
      cat >>"$dir/postgresql.conf" <<CONF
listen_addresses = '127.0.0.1'
port = $port
unix_socket_directories = '$sock'
log_checkpoints = on
checkpoint_timeout = 30s
autovacuum_naptime = 1s
log_autovacuum_min_duration = 0
log_line_prefix = '%m [%p] %b '
CONF
    fi
    touch "$log"
    chown postgres "$log"
    # run.sh exports the preload, then runuser keeps the environment.
    SIM_CLOCK_NODE=preload "$here/run.sh" runuser -u postgres -- "$bin/pg_ctl" -D "$dir" -l "$log" -w start
    as_pg "$bin/psql" -h "$sock" -p "$port" -U postgres -qtAc \
      "select 1 from pg_roles where rolname='spaces'" | grep -q 1 ||
      as_pg "$bin/psql" -h "$sock" -p "$port" -U postgres -qc \
        "create role spaces login superuser"
    ;;
  stop)
    as_pg "$bin/pg_ctl" -D "$dir" -m fast -w stop
    ;;
  psql)
    shift
    as_pg "$bin/psql" -h "$sock" -p "$port" -U postgres "$@"
    ;;
  url)
    echo "postgresql://spaces@127.0.0.1:$port/${2:-postgres}"
    ;;
  *)
    echo "usage: $0 start|stop|psql [args]|url [db]" >&2
    exit 2
    ;;
esac
