# sim-clock: running the stack under a clock we move

Can Node, Postgres, pg-boss and the built app run under a wall clock that we
move forward on demand? Mostly yes, with libfaketime. The exception is TLS to
real hosts: libfaketime moves OpenSSL's clock too. The fallback for that case
is in this directory and has been tried.

Everything here was run on Linux (Ubuntu 24.04 container), Node v22.24.0,
PostgreSQL 16.16, libfaketime 0.9.10 (`apt-get install -y faketime`), pg-boss
12.26.3 (the version in `apps/worker/package.json` and
`packages/core/package.json`). Every output block below was pasted from a real
run. None of it is reconstructed.

## How to use

```sh
scripts/sim-clock/advance.sh +30d             # or an ISO instant: 2027-02-01T09:00:00Z
scripts/sim-clock/run.sh node server.mjs      # any command, under the clock
scripts/sim-clock/pg.sh start                 # a throwaway Postgres 16 under the clock (:55432)
scripts/sim-clock/advance.sh +1d              # every running process sees it at its next clock read
```

- **The clock file** is `$SIM_CLOCK_FILE` (default `/tmp/sim-clock/faketime.rc`).
  It holds libfaketime's relative format, `+<seconds>`: real time plus a
  shared offset. Processes started at different moments therefore agree,
  which the absolute `@<date>` format does not give you, because that format
  counts from each process's own start. `advance.sh` writes the file
  atomically (temp file then `rename`). It refuses to move behind the
  simulated now, and it re-execs itself without the preload when a faked
  process calls it.
- **`run.sh`** sets `LD_PRELOAD` to `libfaketimeMT.so.1`, found under the
  usual multiarch paths, then by `find`, or taken from `FAKETIME_LIB`. It also
  sets `FAKETIME_TIMESTAMP_FILE`, `FAKETIME_NO_CACHE=1` and
  `FAKETIME_DONT_RESET=1`. By default it sets `FAKETIME_DONT_FAKE_MONOTONIC=1`.
  `SIM_CLOCK_MONO=fake` drops that. `SIM_CLOCK_NODE=import` is the fallback:
  no preload, and Node gets `--import fake-date.mjs`, which moves only
  JavaScript's `Date`. `pg.sh` always uses libfaketime.
- **Probes**, one per question:
  - Q1: `probe-node.sh` (runs `probe-node.mjs`)
  - Q2: `pg.sh start && probe-postgres.sh`
  - Q3: `pg.sh start && probe-pgboss.sh` (runs `probe-pgboss.mjs`, about 4 minutes)
  - Q4 and Q5 (sessions): `probe-app.sh`, after
    `pnpm exec turbo run build --filter=@spaces/web`. It brings up its own
    Postgres on :55433 under `/tmp/sim-clock/app` and tears down everything
    it started.
  - Q5 (TLS): `probe-tls.sh [host]`
- **Recommended setup for a simulated world:** start Postgres with
  `pg.sh start`. Run the server and the worker with
  `SIM_CLOCK_NODE=import run.sh …` if they must reach real HTTPS hosts, or
  with plain `run.sh …` if every outbound call is faked. Keep monotonic real.

## Q1. Node 22: does `Date.now()` follow the file; do timers fire on real time?

**VERDICT: yes.** `Date` follows the file within the same second, with no
restart. With `FAKETIME_DONT_FAKE_MONOTONIC=1`, `setTimeout` and `setInterval`
fire on real time. Without it, a jump fires every timer due before the new
time at the next wake, all at once.

`scripts/sim-clock/probe-node.sh`. `realΔ` comes from `/proc/uptime`, which
libfaketime does not intercept. `monoΔ` is `performance.now()`. The probe
moves the clock +1d at about 2.5s and +30d at about 5.5s.

```
=== SIM_CLOCK_NODE=preload SIM_CLOCK_MONO=real (real start 2026-12-24T22:39:41Z)
start            date=2026-12-24T22:39:41.401Z wallΔ=0.0s realΔ=0.0s monoΔ=0.0s
interval#1       date=2026-12-24T22:39:42.403Z wallΔ=1.0s realΔ=1.0s monoΔ=1.0s
interval#2       date=2026-12-24T22:39:43.405Z wallΔ=2.0s realΔ=2.0s monoΔ=2.0s
[advance] sim clock: 2026-12-25T22:39:43Z (offset +86400s)
timeout 3s       date=2026-12-25T22:39:44.403Z wallΔ=86403.0s realΔ=3.0s monoΔ=3.0s
interval#3       date=2026-12-25T22:39:44.404Z wallΔ=86403.0s realΔ=3.0s monoΔ=3.0s
interval#4       date=2026-12-25T22:39:45.406Z wallΔ=86404.0s realΔ=4.0s monoΔ=4.0s
interval#5       date=2026-12-25T22:39:46.406Z wallΔ=86405.0s realΔ=5.0s monoΔ=5.0s
[advance] sim clock: 2027-01-24T22:39:46Z (offset +2678400s)
interval#6       date=2027-01-24T22:39:47.408Z wallΔ=2678406.0s realΔ=6.0s monoΔ=6.0s
interval#7       date=2027-01-24T22:39:48.408Z wallΔ=2678407.0s realΔ=7.0s monoΔ=7.0s
interval#8       date=2027-01-24T22:39:49.410Z wallΔ=2678408.0s realΔ=8.0s monoΔ=8.0s
end              date=2027-01-24T22:39:49.410Z wallΔ=2678408.0s realΔ=8.0s monoΔ=8.0s
=== SIM_CLOCK_NODE=preload SIM_CLOCK_MONO=fake (real start 2026-12-24T22:39:49Z)
start            date=2026-12-24T22:39:49.438Z wallΔ=0.0s realΔ=0.0s monoΔ=0.0s
interval#1       date=2026-12-24T22:39:50.441Z wallΔ=1.0s realΔ=1.0s monoΔ=1.0s
interval#2       date=2026-12-24T22:39:51.443Z wallΔ=2.0s realΔ=2.0s monoΔ=2.0s
[advance] sim clock: 2026-12-25T22:39:51Z (offset +86400s)
timeout 3s       date=2026-12-25T22:39:52.441Z wallΔ=86403.0s realΔ=3.0s monoΔ=86403.0s
interval#3       date=2026-12-25T22:39:52.441Z wallΔ=86403.0s realΔ=3.0s monoΔ=86403.0s
timeout 1h       date=2026-12-25T22:39:52.442Z wallΔ=86403.0s realΔ=3.0s monoΔ=86403.0s
interval#4       date=2026-12-25T22:39:53.442Z wallΔ=86404.0s realΔ=4.0s monoΔ=86404.0s
interval#5       date=2026-12-25T22:39:54.443Z wallΔ=86405.0s realΔ=5.0s monoΔ=86405.0s
[advance] sim clock: 2027-01-24T22:39:54Z (offset +2678400s)
interval#6       date=2027-01-24T22:39:55.444Z wallΔ=2678406.0s realΔ=6.0s monoΔ=2678406.0s
interval#7       date=2027-01-24T22:39:56.445Z wallΔ=2678407.0s realΔ=7.0s monoΔ=2678407.0s
interval#8       date=2027-01-24T22:39:57.447Z wallΔ=2678408.0s realΔ=8.0s monoΔ=2678408.0s
end              date=2027-01-24T22:39:57.447Z wallΔ=2678408.0s realΔ=8.0s monoΔ=2678408.0s
=== SIM_CLOCK_NODE=import SIM_CLOCK_MONO=real (real start 2026-12-24T22:39:57Z)
start            date=2026-12-24T22:39:57.473Z wallΔ=0.0s realΔ=0.0s monoΔ=0.0s
interval#1       date=2026-12-24T22:39:58.479Z wallΔ=1.0s realΔ=1.0s monoΔ=1.0s
interval#2       date=2026-12-24T22:39:59.480Z wallΔ=2.0s realΔ=2.0s monoΔ=2.0s
[advance] sim clock: 2026-12-25T22:39:59Z (offset +86400s)
timeout 3s       date=2026-12-25T22:40:00.476Z wallΔ=86403.0s realΔ=3.0s monoΔ=3.0s
interval#3       date=2026-12-25T22:40:00.480Z wallΔ=86403.0s realΔ=3.0s monoΔ=3.0s
interval#4       date=2026-12-25T22:40:01.481Z wallΔ=86404.0s realΔ=4.0s monoΔ=4.0s
interval#5       date=2026-12-25T22:40:02.482Z wallΔ=86405.0s realΔ=5.0s monoΔ=5.0s
[advance] sim clock: 2027-01-24T22:40:02Z (offset +2678400s)
interval#6       date=2027-01-24T22:40:03.484Z wallΔ=2678406.0s realΔ=6.0s monoΔ=6.0s
interval#7       date=2027-01-24T22:40:04.484Z wallΔ=2678407.0s realΔ=7.0s monoΔ=7.0s
interval#8       date=2027-01-24T22:40:05.486Z wallΔ=2678408.0s realΔ=8.0s monoΔ=8.0s
end              date=2027-01-24T22:40:05.486Z wallΔ=2678408.0s realΔ=8.0s monoΔ=8.0s
```

- **Monotonic real (the default in `run.sh`):** the interval keeps its 1s
  real cadence across both jumps. The 3s timeout fires at 3s real. The 1h
  timeout never fires.
- **Monotonic faked:** `performance.now()` jumps with the wall clock. At the
  next wake, the 1h timeout fires 3s into the run. The interval does not
  replay 86 400 ticks; it runs once, then resumes its 1s cadence. Anything
  that measures elapsed time with `performance.now()` or `hrtime` sees the
  jump, so libuv timers and pg-boss's `setInterval` loops behave as if a day
  passed. That is rarely wanted, which is why monotonic stays real.
- **The `fake-date.mjs` fallback** behaves like monotonic real.

Caveats:

- `FAKETIME_NO_CACHE=1` means a `stat`/`read` of the file on every clock call
  under libfaketime. The cost was not measured.
- `fake-date.mjs` re-reads the file at most every 200ms, so a move can take up
  to 200ms to show.

## Q2. Postgres under the fake clock

**VERDICT: yes.** `now()` and `clock_timestamp()` follow +1d and +30d jumps
on a running server. Inserts, deletes, `CHECKPOINT`, `VACUUM`, autovacuum,
autoanalyze and the timed checkpoint keep working. The log has no
WARNING/ERROR/FATAL/PANIC and nothing about time going backwards.

`scripts/sim-clock/pg.sh start && scripts/sim-clock/probe-postgres.sh`. Before
this ran, the shared clock file sat at `+0`.

```
postmaster 19583 preload: FAKETIME_NO_CACHE=1 FAKETIME_SHARED=/faketime_sem_19580 /faketime_shm_19580 FAKETIME_DONT_RESET=1 LD_PRELOAD=/usr/lib/x86_64-linux-gnu/faketime/libfaketimeMT.so.1 FAKETIME_TIMESTAMP_FILE=/tmp/sim-clock/faketime.rc FAKETIME_DONT_FAKE_MONOTONIC=1
CREATE TABLE
--- before   real=2026-12-24T22:34:04Z
now()=2026-12-24 22:34:04.220861+00  clock_timestamp()=2026-12-24 22:34:04.221268+00
INSERT 0 20000
DELETE 10000
rows=10000
sim clock: 2026-12-25T22:34:04Z (offset +86400s)
--- after +1d   real=2026-12-24T22:34:06Z
now()=2026-12-25 22:34:06.298189+00  clock_timestamp()=2026-12-25 22:34:06.298579+00
INSERT 0 20000
DELETE 10000
rows=20000
sim clock: 2027-01-24T22:34:06Z (offset +2678400s)
--- after +30d   real=2026-12-24T22:34:08Z
now()=2027-01-24 22:34:08.389297+00  clock_timestamp()=2027-01-24 22:34:08.389681+00
INSERT 0 20000
DELETE 10000
rows=30000
CHECKPOINT
VACUUM
--- waiting 40s real for autovacuum, the 30s checkpoint timer and stats
autovacuum=2027-01-24 22:34:07.059474+00 autoanalyze=2027-01-24 22:34:07.080423+00 vacuum=2027-01-24 22:34:08.495136+00
checkpoints_timed=1 req=1 stats_reset=2026-12-24 22:33:44.997372+00
backends=6
--- server log since this probe started (filtered: LOG checkpoint/autovacuum lines and any WARNING/ERROR/FATAL/PANIC)
2026-12-25 22:34:05.048 UTC [19689] autovacuum worker LOG:  automatic vacuum of table "postgres.public.probe_t": index scans: 1
2026-12-25 22:34:05.061 UTC [19689] autovacuum worker LOG:  automatic analyze of table "postgres.public.probe_t"
2027-01-24 22:34:07.059 UTC [19729] autovacuum worker LOG:  automatic vacuum of table "postgres.public.probe_t": index scans: 1
2027-01-24 22:34:07.080 UTC [19729] autovacuum worker LOG:  automatic analyze of table "postgres.public.probe_t"
2027-01-24 22:34:08.458 UTC [19584] checkpointer LOG:  checkpoint starting: immediate force wait time
2027-01-24 22:34:08.469 UTC [19584] checkpointer LOG:  checkpoint complete: wrote 1522 buffers (9.3%); 0 WAL file(s) added, 0 removed, 1 recycled; write=0.008 s, sync=0.002 s, total=0.011 s; sync files=61, longest=0.001
2027-01-24 22:34:38.499 UTC [19584] checkpointer LOG:  checkpoint starting: time
--- count of WARNING|ERROR|FATAL|PANIC|backwards lines: 0
```

Over the whole of that instance's life (Q2 and Q3, 193 log lines),
`grep -E 'WARNING|ERROR|FATAL|PANIC|backwards' /tmp/sim-clock/postgres.log`
found one line. It came from my own first start attempt (a socket directory
that `postgres` could not write), not from the clock:

```
2026-12-24 22:33:45.337 UTC [19520] postmaster FATAL:  could not create lock file "/tmp/sim-clock/.s.PGSQL.55432.lock": Permission denied
```

Caveats:

- **Timer cadence stays real.** `checkpoints_timed=1` after about 40s real
  with `checkpoint_timeout=30s`. The checkpointer, autovacuum naptime and
  stats run on the latch and monotonic timeouts, so a jump does not trigger
  them early.
- **`stats_reset` keeps the real-clock time of the first start** (`initdb`
  ran unfaked). Harmless.
- **Never move the clock backwards** under a live data directory; the
  scripts refuse to. Only forward moves were tested.

## Q3. pg-boss (12.26.3) on that Postgres, with Node under the same clock

**VERDICT: partly.** `send`, `work` and `startAfter` behave correctly. A
`*/15` cron does not catch up: a one-day jump fires **zero** jobs at the jump
and **one** at the next quarter-hour boundary, never 96. The housekeeping does
act on the jumped clock. After +1d, an active job past its 15-minute expiry
went to `retry`. After +30d, the 24-hour maintenance deleted every job older
than its retention, **including still-queued `created` and `retry` jobs**.

How pg-boss uses the clock (read from
`node_modules/.pnpm/pg-boss@12.26.3/.../dist`):

- **Real-time `setInterval` timers (Node monotonic):**
  - the cron monitor, `cronMonitorIntervalSeconds` 30
  - the clock-skew check, `clockMonitorIntervalSeconds` 600
  - the supervisor, `superviseIntervalSeconds` 60
  - the work poll, `pollingIntervalSeconds` 2, plus the `__pgboss__send-it`
    worker every 5s
- **Gates the supervisor checks against SQL `now()`:**
  - monitor and expiry: `trySetQueueMonitorTime`, 60s
  - deletion: `trySetQueueDeletionTime`, `maintenanceIntervalSeconds` =
    24h
  - So the first supervisor tick after a big jump runs both.
- **Cron decision (`Timekeeper.shouldSendIt`)** uses JS
  `Date.now() + clockSkew`, where `clockSkew` = SQL `now()` − JS `Date.now()`.
  It sends only if the previous cron instant is less than 60s ago. That is
  why there is no catch-up.
- **Everything else runs on SQL `now()`:**
  - `start_after <= now()` on fetch
  - `started_on + expire_seconds < now()` for expiry
  - `heartbeat_on + heartbeat_seconds < now()`
  - `completed_on + deletion_seconds < now()`, and
    `state < 'active' AND keep_until < now()` for deletion
  - `keep_until = start_after + retention` (14 days by default)
- **`startAfter` given as seconds** becomes SQL `now() + interval`. Given as
  a `Date`, it is the JS value.

`scripts/sim-clock/pg.sh start && scripts/sim-clock/probe-pgboss.sh`. The
`PgBoss` is constructed as `apps/worker/src/index.ts` does it
(`{ connectionString, schema: 'pgboss' }`, defaults otherwise). The schedule
is `boss.schedule(q, '*/15 * * * *', undefined, { tz: 'Etc/UTC' })`, as in
`apps/worker/src/schedules.ts`. The probe started with the shared clock
already at +32d: Q2 left it at +31d, and a first run that died on the
`advance.sh` bug (see Q5) added a day.

```
[sim 2027-01-25T22:38:26.163Z] worked probe-work A (before any jump)

== baseline, no jump  [sim 2027-01-25T22:38:36.172Z] (≈10s real since start)
   jobs by queue/state: probe-active:active=1 probe-done:completed=1 probe-idle:created=1 probe-later:created=2 probe-work:completed=1
   cron fired: 0
   probe-work worked: A (before any jump)
   later seconds: created startAfter=2027-01-25T23:38:26.161Z
   later date: created startAfter=2027-01-25T23:38:26.162Z
   idle job: created keepUntil=2027-02-08T22:38:26.165Z
   active job: active retryCount=0
   completed job: completed completedOn=2027-01-25T22:38:26.169Z
[sim 2027-01-25T22:38:36.175Z] sim clock: 2027-01-26T22:38:36Z (offset +2851200s)
[sim 2027-01-26T22:38:38.145Z] worked probe-later L1 startAfter 3600 (seconds: SQL now()+interval)
[sim 2027-01-26T22:38:38.147Z] worked probe-work B (after +1d)
[sim 2027-01-26T22:38:40.147Z] worked probe-later L2 startAfter Date(+1h) (JS Date)

== 75s real after +1d  [sim 2027-01-26T22:39:51.197Z] (≈85s real since start)
   jobs by queue/state: probe-active:retry=1 probe-done:completed=1 probe-idle:created=1 probe-later:completed=2 probe-work:completed=2
   cron fired: 0
   probe-work worked: A (before any jump) | B (after +1d)
   later seconds: completed startAfter=2027-01-25T23:38:26.161Z
   later date: completed startAfter=2027-01-25T23:38:26.162Z
   idle job: created keepUntil=2027-02-08T22:38:26.165Z
   active job: retry retryCount=0
   completed job: completed completedOn=2027-01-25T22:38:26.169Z
[sim 2027-01-26T22:39:51.198Z] sim clock: 2027-01-26T22:44:40Z (offset +2851489s)
[sim 2027-01-26T22:45:45.208Z] cron job fired (1 so far)

== 70s real after landing 20s before a */15 boundary  [sim 2027-01-26T22:45:50.218Z] (≈155s real since start)
   jobs by queue/state: probe-active:retry=1 probe-cron:completed=1 probe-done:completed=1 probe-idle:created=1 probe-later:completed=2 probe-work:completed=2
   cron fired: 1 2027-01-26T22:45:45.208Z
   probe-work worked: A (before any jump) | B (after +1d)
   later seconds: completed startAfter=2027-01-25T23:38:26.161Z
   later date: completed startAfter=2027-01-25T23:38:26.162Z
   idle job: created keepUntil=2027-02-08T22:38:26.165Z
   active job: retry retryCount=0
   completed job: completed completedOn=2027-01-25T22:38:26.169Z
[sim 2027-01-26T22:45:50.220Z] sim clock: 2027-02-25T22:45:50Z (offset +5443489s)
[sim 2027-02-25T22:45:51.215Z] worked probe-work C (after +30d)

== 75s real after +30d  [sim 2027-02-25T22:47:05.241Z] (≈230s real since start)
   jobs by queue/state: probe-work:completed=1
   cron fired: 1 2027-01-26T22:45:45.208Z
   probe-work worked: A (before any jump) | B (after +1d) | C (after +30d)
   later seconds: GONE
   later date: GONE
   idle job: GONE (deleted)
   active job: GONE (deleted)
   completed job: GONE (deleted)

   pgboss.warning rows: none
[sim 2027-02-25T22:47:05.257Z] stopped
exit 0
```

Caveats:

- **The +30d deletion is a race,** and a real one for a simulated world:
  - The completed job is deleted because `completed_on + 7d < now()`.
  - The `created` and `retry` jobs are deleted because
    `keep_until < now()`.
  - `probe-idle` had no worker. A queue with a live worker would most likely
    fetch its job (2s poll) before the supervisor's next tick (≤60s), but that
    was not tested.
  - The app's own queues set their own `retentionSeconds` and
    `expireInSeconds` in places, and those were not individually checked.
- **The active job's move to `retry` is expiry,** decided by SQL `now()`.
  With `heartbeatSeconds: 60`, as the worker sets on long queues, any active
  job would also fail by heartbeat at the first supervisor tick after any
  jump longer than 60s.
- **A schedule that should have fired during the skipped interval is lost,**
  not replayed. A world that needs "the nightly job ran" has to land the
  clock just before the instant and let real time cross it, as the third
  step of the probe does.
- **No `clock skew` warning was recorded** (`pgboss.warning rows: none`):
  Node and Postgres read the same file, so their skew stays near zero.
- **pg-boss under the `fake-date.mjs` fallback was not run.** By the reading
  above it should behave the same: JS and SQL still agree through
  `clockSkew`.

## Q4. The real app under a clock thirty days ahead

**VERDICT: yes.**

- **Setup:** the boot, the built server
  (`node apps/web/.output/server/index.mjs`) and `pnpm worker` all ran under
  libfaketime 30 days ahead, against their own Postgres, also under
  libfaketime.
- **Health:** `/api/health` answered `db: ok`, `worker: ok`.
- **After a further +1d:** health read `stale` (`lastBeatSeconds: 86408`)
  until the next 15s beat, then `ok` again.
- **Fallback:** the same run under the hybrid (`SIM_CLOCK_NODE=import`) also
  passed.

How "worker ok" is decided (`packages/db/src/heartbeat.ts`):

- The worker writes its `worker_heartbeat.beat_at` from JS `new Date()`
  every 15s (`BEAT_EVERY_MS`), on a real-time `setInterval`.
- The route compares that with its own JS `new Date()`, so both ends are
  Node clocks.
- A beat is stale once it is more than 60s old (`STALE_AFTER`).

Required env, all generated or pointed at scratch by `probe-app.sh` and never
printed:

- `DATABASE_URL`: the throwaway instance, trust auth
- `BETTER_AUTH_SECRET`: `openssl rand -base64 32` into a scratch file
- `DATA_DIR`: scratch
- `APP_URL`
- `PORT`

`scripts/sim-clock/probe-app.sh` (libfaketime for everything). The script also
signs up the first user, using the setup token in `DATA_DIR`, so it can test
session expiry for Q5:

```
sim clock: 2027-01-23T22:46:32Z (offset +2592000s)
NOTICE:  database "spaces_sim" does not exist, skipping
postgres now(): 2027-01-23 22:46:33.559256+00   real: 2026-12-24T22:46:33Z
--- boot
boot exit 0
[boot] external origin http://localhost:3955 · cookies secure: no · presign origin http://localhost:3955
[data] DATA_DIR resolved to $work/data
[migrate] up to date
--- server and worker
[worker] pg-boss started
[worker] heartbeat: role 'worker' instance 'worker' pid 32619
[real 22:46:45] GET /api/health -> {"status":"ok","db":"ok","worker":{"status":"ok","lastBeatSeconds":8},"degradedPlugins":[]}
beat_at in db: 2027-01-23 22:46:37.826+00
--- sign up the first user (setup token from DATA_DIR), then read the session
sign-up HTTP 200
[real 22:46:45] get-session -> session expiresAt=2027-01-30T22:46:45.632Z
--- jump +1d
sim clock: 2027-01-24T22:46:45Z (offset +2678400s)
[real 22:46:45] GET /api/health -> {"status":"ok","db":"ok","worker":{"status":"stale","lastBeatSeconds":86408},"degradedPlugins":[]}
[real 22:47:05] GET /api/health -> {"status":"ok","db":"ok","worker":{"status":"ok","lastBeatSeconds":13},"degradedPlugins":[]}
[real 22:47:05] get-session -> session expiresAt=2027-01-31T22:47:05.722Z
--- jump +8d (past a 7-day session)
sim clock: 2027-02-01T22:47:05Z (offset +3369600s)
[real 22:47:25] GET /api/health -> {"status":"ok","db":"ok","worker":{"status":"ok","lastBeatSeconds":3},"degradedPlugins":[]}
[real 22:47:25] get-session -> null (no session)
--- errors in the server and worker logs (first 15)
none
exit 0
```

The same run under the hybrid,
`SIM_CLOCK_NODE=import scripts/sim-clock/probe-app.sh` (Postgres under
libfaketime, Node under `fake-date.mjs`):

```
sim clock: 2027-01-23T22:45:21Z (offset +2592000s)
NOTICE:  database "spaces_sim" does not exist, skipping
postgres now(): 2027-01-23 22:45:21.869955+00   real: 2026-12-24T22:45:21Z
--- boot
boot exit 0
[boot] external origin http://localhost:3955 · cookies secure: no · presign origin http://localhost:3955
[data] DATA_DIR resolved to $work/data
[migrate] up to date
--- server and worker
[worker] pg-boss started
[worker] heartbeat: role 'worker' instance 'worker' pid 32068
[real 22:45:33] GET /api/health -> {"status":"ok","db":"ok","worker":{"status":"ok","lastBeatSeconds":8},"degradedPlugins":[]}
beat_at in db: 2027-01-23 22:45:26.466+00
--- sign up the first user (setup token from DATA_DIR), then read the session
sign-up HTTP 200
[real 22:45:34] get-session -> session expiresAt=2027-01-30T22:45:34.205Z
--- jump +1d
sim clock: 2027-01-24T22:45:34Z (offset +2678400s)
[real 22:45:34] GET /api/health -> {"status":"ok","db":"ok","worker":{"status":"ok","lastBeatSeconds":8},"degradedPlugins":[]}
[real 22:45:54] GET /api/health -> {"status":"ok","db":"ok","worker":{"status":"ok","lastBeatSeconds":13},"degradedPlugins":[]}
[real 22:45:54] get-session -> session expiresAt=2027-01-31T22:45:54.310Z
--- jump +8d (past a 7-day session)
sim clock: 2027-02-01T22:45:54Z (offset +3369600s)
[real 22:46:14] GET /api/health -> {"status":"ok","db":"ok","worker":{"status":"ok","lastBeatSeconds":3},"degradedPlugins":[]}
[real 22:46:14] get-session -> null (no session)
--- errors in the server and worker logs (first 15)
none
./probe-app.sh: line 24: 32012 Killed                  setsid "$here/run.sh" node apps/web/.output/server/index.mjs > "$work/server.log" 2>&1
exit 0
```

Caveats:

- **The bundled boot (`node apps/web/dist/boot.mjs …`, as
  `docker/entrypoint.sh` runs it) fails from a pnpm checkout**, and the
  clock has nothing to do with it. The error is
  `Cannot find package 'tldts' imported from …/apps/web/dist/boot.mjs`: the
  bundle leaves bare imports that the image's pruned `node_modules`
  resolves. The probe runs `pnpm --filter @spaces/web db:migrate:run`
  (`tsx src/db/boot.ts`) instead.
- **`stale` right after a jump is expected.** The 15s beat had not run yet.
  In the hybrid run, the first post-jump read still said `ok` (8s): it landed
  inside `fake-date.mjs`'s 200ms re-read window. Under either route, wait at
  least one beat (15s real) after a move before asserting health.
- **Only health, sign-up and session reads were exercised.** No page or
  server function beyond the setup gate, and no job beyond the scheduled
  ones the worker registers.

## Q5. What breaks, and the fallback

**VERDICT: partly.** TLS to real hosts through this environment's egress
proxy breaks at +30d under libfaketime, and the fallback fixes it. Sessions
expire on the simulated clock, which is correct behaviour but something a
world script must plan for. Everything else that broke was in the harness
and is fixed.

### TLS

`scripts/sim-clock/probe-tls.sh` (its own clock file, so the shared one never
moves backwards):

```
leaf certificate curl verifies for registry.npmjs.org (real clock):
*  subject: CN=*.npmjs.org
*  start date: Dec 24 04:50:21 2026 GMT
*  expire date: Jan 23 04:51:21 2027 GMT
*  issuer: O=Anthropic; CN=Egress Gateway SDS Issuing CA (production)
--- offset +0d: date=2026-12-24T22:40:12Z
curl:  HTTP 200
node (libfaketime): HTTP 200
node (fake-date.mjs): HTTP 200 Date 2026-12-24T22:40:12.564Z
--- offset +20d: date=2027-01-13T22:40:12Z
curl:  HTTP 200
node (libfaketime): HTTP 200
node (fake-date.mjs): HTTP 200 Date 2027-01-13T22:40:12.772Z
--- offset +30d: date=2027-01-23T22:40:12Z
curl:  curl: (60) SSL certificate problem: certificate has expired
node (libfaketime): error: CERT_HAS_EXPIRED certificate has expired
node (fake-date.mjs): HTTP 200 Date 2027-01-23T22:40:12.950Z
--- offset +400d: date=2028-01-28T22:40:12Z
curl:  curl: (60) SSL certificate problem: certificate has expired
node (libfaketime): error: CERT_HAS_EXPIRED certificate has expired
node (fake-date.mjs): HTTP 200 Date 2028-01-28T22:40:13.133Z
```

- **Why +30d fails here:** the egress proxy re-signs every host with a leaf
  valid for exactly 30 days, `start date: Dec 24 04:50` to
  `expire date: Jan 23 04:51`. The fake +30d lands past it.
- **On a direct connection** the limit is the real host's certificate:
  commonly 90 days or less for Let's Encrypt, so +30d is often fine and +90d
  often is not. Not tested here: this container has no direct egress.
- **libfaketime gives OpenSSL the fake clock** for curl and for Node
  (`CERT_HAS_EXPIRED`).
- **Under `fake-date.mjs`, Node's TLS passes at +30d and +400d** while `Date`
  reads 2027 and 2028. OpenSSL reads the real `time()`, since nothing is
  preloaded.

### Sessions and cookies

From the Q4 output above, Better Auth defaults (7-day session,
`updateAge` 1 day):

- The session made at sim 2027-01-23 expires 2027-01-30.
- After +1d, `get-session` refreshed it to expire 2027-01-31.
- After +8d it returns `null`.

A simulated world that jumps more than 7 days logs everyone out, which is
correct behaviour. A world script has to sign in again after a long move.
JWTs were not tested: the app's sessions are database rows, not JWTs. Any
`exp` claim compared against `Date.now()` behaves the same way.

### Other things observed

- **Calling `advance.sh` from a faked process compounded the offset.** The
  probe ran it from Node under the preload, so `date` inside it read the fake
  clock, an ISO target became a backward move, and `advance.sh` refused it.
  The first Q3 run died there. Fixed: `advance.sh` now re-execs itself
  without the preload.
- **The heartbeat reads `stale` until the next beat** after any jump longer
  than 60s (Q4).
- **pg-boss:** no cron catch-up, expiry on jump, and retention deletion on a
  jump of 14 days or more (Q3).

### The fallback (tried)

`fake-date.mjs`, loaded with
`SIM_CLOCK_NODE=import run.sh <node command>`:

- It replaces `globalThis.Date` with a `Proxy` that adds the file's offset to
  `Date.now()`, `new Date()` and bare `Date()`.
- `instanceof Date` still holds, and every other static is the original.
- Postgres stays under libfaketime (`pg.sh` forces it).

Evidence:

- Q1 third block: Date follows, and timers run on real time.
- Q4 hybrid run: health ok, session expiry the same.
- TLS block above: real hosts reachable at +400d.

Limits:

- Only JavaScript's `Date` moves. Native addons, `child_process` children
  that are not Node (`date`, `curl`), `fs` mtimes and `process.hrtime` stay
  real.
- A `Date` captured before the preload runs cannot exist (it loads first),
  but a library that caches `Date.now` at import would still get the fake
  one.

## What is unproven

- **Backward moves:** not tried. The scripts refuse them by design.
- **Long runs:** each probe ran for minutes, not hours or days of real time
  under a moved clock.
- **The rest of the app under a moved clock:** no app job queue other than
  the scheduled core ones was observed. Not observed either: plugin
  schedules, mail polling, feed polling against real hosts, or embeddings.
  The AI and HTTPS lanes would hit the TLS limit under the pure-libfaketime
  route.
- **pg-boss with a live worker on a queue across a +14d jump:** the
  fetch-versus-deletion race was not measured.
- **pg-boss and the worker's plugin host** under the `fake-date.mjs` fallback
  (only health, the heartbeat and sessions ran there).
- **`docker compose` / the image under libfaketime:** not tried (no daemon
  used). The preload would have to be in the image or bind-mounted, and the
  image's bundled `boot.mjs` path was not exercised.
- **macOS:** not tried. libfaketime on macOS uses `DYLD_INSERT_LIBRARIES` and
  does not affect SIP-protected binaries; `run.sh` lists the Homebrew dylib
  path but sets only `LD_PRELOAD`. On a Mac, use the `fake-date.mjs` route
  for Node.
- **Performance cost of `FAKETIME_NO_CACHE=1`:** not measured.
