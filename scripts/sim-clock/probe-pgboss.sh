#!/usr/bin/env bash
# Question 3. A fresh `pgboss_probe` database on the pg.sh instance, then
# probe-pgboss.mjs under the same fake clock. About five minutes, real.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
"$here/pg.sh" psql -qc "drop database if exists pgboss_probe" -c "create database pgboss_probe owner spaces"
SIM_PG_URL="$("$here/pg.sh" url pgboss_probe)" "$here/run.sh" node "$here/probe-pgboss.mjs"
