#!/usr/bin/env bash
# SessionStart hook (.claude/settings.json): brings up what the gates need in a
# Claude Code cloud session. A local session exits at once, since it has
# docker-compose.dev.yml. Running services do not survive between cloud
# sessions, so this runs on every start and is idempotent.
set -euo pipefail
[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
cd "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel)}"

# Runs a command as the cluster's own superuser, which peer auth admits with no
# password. Root has no need of sudo and an image may not carry it.
as_postgres() {
  if [ "$(id -u)" -eq 0 ]; then
    runuser -u postgres -- "$@"
  else
    sudo -u postgres "$@"
  fi
}

# Postgres with pgvector >= 0.8: lib/context/similar.ts sets
# hnsw.iterative_scan, which older pgvector rejects. Ubuntu 24.04's own
# postgresql-16-pgvector is older, so prefer the image CI and dev use, and
# fall back to the preinstalled Postgres with pgvector from apt.postgresql.org
# (installed by the environment's setup script).
if ! pg_isready -h localhost -p 5432 -q 2>/dev/null; then
  if docker info >/dev/null 2>&1; then
    docker start spaces-pg >/dev/null 2>&1 ||
      docker run -d --name spaces-pg -p 5432:5432 \
        -e POSTGRES_USER=spaces -e POSTGRES_PASSWORD=spaces -e POSTGRES_DB=spaces \
        pgvector/pgvector:pg17 >/dev/null
  else
    if [ "$(id -u)" -eq 0 ]; then service postgresql start; else sudo service postgresql start; fi
  fi
  for _ in $(seq 1 30); do
    pg_isready -h localhost -p 5432 -q && break
    sleep 1
  done
fi

# The role and the database are a separate step from starting the server: the
# environment may hand over a cluster that is already up and still empty, and
# the gates connect as `spaces` either way. The container makes both itself, so
# this only acts where the role cannot log in.
SPACES_URL="postgresql://spaces:spaces@localhost:5432/spaces"
if ! psql "$SPACES_URL" -qtc "select 1" >/dev/null 2>&1; then
  as_postgres psql -qtc "select 1 from pg_roles where rolname = 'spaces'" | grep -q 1 ||
    as_postgres psql -qc "create role spaces login superuser password 'spaces'"
  # An existing role may carry another password; the gates assume this one.
  as_postgres psql -qc "alter role spaces login superuser password 'spaces'"
  as_postgres psql -qtc "select 1 from pg_database where datname = 'spaces'" | grep -q 1 ||
    as_postgres createdb -O spaces spaces
fi

# Fail here, by name, rather than in a search test's EXPLAIN an hour later.
VECTOR_VERSION="$(psql "$SPACES_URL" -qAtc "select default_version from pg_available_extensions where name = 'vector'")"
case "$VECTOR_VERSION" in
  "") echo "[cloud-session-start] pgvector is not installed on this Postgres; the gates need 0.8 or newer" >&2 && exit 1 ;;
  0.[0-7] | 0.[0-7].*) echo "[cloud-session-start] pgvector $VECTOR_VERSION is too old; the gates need 0.8 or newer" >&2 && exit 1 ;;
esac

corepack enable >/dev/null 2>&1 || true
pnpm install --frozen-lockfile
