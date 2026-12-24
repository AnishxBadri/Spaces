// Question 3: pg-boss (the worker's copy, at its defaults as the worker
// starts it) on the fake-clock Postgres, with this process under the same
// clock. Run through probe-pgboss.sh, which hands over SIM_PG_URL. The probe
// moves the clock itself with advance.sh, forward only, and prints what each
// queue holds after each move. It takes about five minutes of real time,
// because pg-boss's cron monitor (30s) and supervisor (60s) run on real
// setInterval timers.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const here = new URL('.', import.meta.url).pathname
const require = createRequire(
  new URL('../../apps/worker/package.json', import.meta.url),
)
const { PgBoss } = await import(pathToFileURL(require.resolve('pg-boss')).href)

const url = process.env.SIM_PG_URL
if (!url) throw new Error('SIM_PG_URL is required (probe-pgboss.sh sets it)')

const real0 = performance.now()
const t = () => `[sim ${new Date().toISOString()}]`
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const advance = (to) =>
  console.log(
    t(),
    execFileSync(`${here}advance.sh`, [to], { encoding: 'utf8' }).trim(),
  )

// Exactly as apps/worker/src/index.ts constructs it: defaults everywhere else.
const boss = new PgBoss({ connectionString: url, schema: 'pgboss' })
boss.on('error', (err) => console.log(t(), 'pg-boss error:', err.message))
boss.on('warning', (w) => console.log(t(), 'pg-boss warning:', w.message))
await boss.start()
const db = boss.getDb()
const sql = async (text) => (await db.executeSql(text)).rows

const queues = [
  'probe-cron',
  'probe-work',
  'probe-later',
  'probe-idle',
  'probe-active',
  'probe-done',
]
for (const q of queues) await boss.createQueue(q)

const fired = []
await boss.work('probe-cron', async (jobs) => {
  for (const j of jobs) fired.push(new Date().toISOString())
  console.log(t(), `cron job fired (${String(fired.length)} so far)`)
})
const worked = []
await boss.work('probe-work', async ([job]) => {
  worked.push(job.data.tag)
  console.log(t(), `worked probe-work ${job.data.tag}`)
})
await boss.work('probe-later', async ([job]) => {
  console.log(t(), `worked probe-later ${job.data.tag}`)
})
await boss.schedule('probe-cron', '*/15 * * * *', undefined, { tz: 'Etc/UTC' })

await boss.send('probe-work', { tag: 'A (before any jump)' })
const later = {
  seconds: await boss.send(
    'probe-later',
    { tag: 'L1 startAfter 3600 (seconds: SQL now()+interval)' },
    { startAfter: 3600 },
  ),
  date: await boss.send(
    'probe-later',
    { tag: 'L2 startAfter Date(+1h) (JS Date)' },
    { startAfter: new Date(Date.now() + 3_600_000) },
  ),
}
// Queued with nothing working it: keep_until = start_after + 14 days.
const idle = await boss.send('probe-idle', { tag: 'I' })
// Fetched and never completed: active, expire_seconds 15 min.
await boss.send('probe-active', { tag: 'X' })
const [active] = await boss.fetch('probe-active')
// Completed: deleted deleteAfterSeconds (7 days) after completed_on.
await boss.send('probe-done', { tag: 'D' })
const [done] = await boss.fetch('probe-done')
await boss.complete('probe-done', done.id)

const report = async (label) => {
  const rows = await sql(
    `select name, state, count(*)::int as n from pgboss.job where name like 'probe-%' group by 1, 2 order by 1, 2`,
  )
  const realS = ((performance.now() - real0) / 1000).toFixed(0)
  console.log(`\n== ${label}  ${t()} (≈${realS}s real since start)`)
  console.log(
    '   jobs by queue/state:',
    rows.map((r) => `${r.name}:${r.state}=${String(r.n)}`).join(' '),
  )
  console.log(`   cron fired: ${String(fired.length)} ${fired.join(' ')}`)
  console.log(`   probe-work worked: ${worked.join(' | ')}`)
  for (const [k, id] of Object.entries(later)) {
    const j = await boss.getJobById('probe-later', id)
    console.log(
      `   later ${k}: ${j ? `${j.state} startAfter=${j.startAfter.toISOString()}` : 'GONE'}`,
    )
  }
  const i = await boss.getJobById('probe-idle', idle)
  console.log(
    `   idle job: ${i ? `${i.state} keepUntil=${i.keepUntil.toISOString()}` : 'GONE (deleted)'}`,
  )
  const a = await boss.getJobById('probe-active', active.id)
  console.log(
    `   active job: ${a ? `${a.state} retryCount=${String(a.retryCount)}` : 'GONE (deleted)'}`,
  )
  const d = await boss.getJobById('probe-done', done.id)
  console.log(
    `   completed job: ${d ? `${d.state} completedOn=${d.completedOn.toISOString()}` : 'GONE (deleted)'}`,
  )
}

await sleep(10_000)
await report('baseline, no jump')

advance('+1d')
await boss.send('probe-work', { tag: 'B (after +1d)' })
// Past the 30s cron monitor and the 60s supervisor, twice over.
await sleep(75_000)
await report('75s real after +1d')

// Land 20s before a quarter hour, so a */15 boundary passes in real time.
const now = new Date()
const next = new Date(now)
next.setUTCSeconds(0, 0)
next.setUTCMinutes(Math.floor(now.getUTCMinutes() / 15) * 15 + 15)
advance(new Date(next.getTime() - 20_000).toISOString())
await sleep(70_000)
await report('70s real after landing 20s before a */15 boundary')

advance('+30d')
await boss.send('probe-work', { tag: 'C (after +30d)' })
await sleep(75_000)
await report('75s real after +30d')

const warnings = await sql(
  `select type, message, created_on from pgboss.warning order by created_on`,
).catch((err) => [{ type: 'n/a', message: err.message, created_on: '' }])
console.log(
  '\n   pgboss.warning rows:',
  warnings.length === 0
    ? 'none'
    : warnings.map((w) => `${w.type}: ${w.message}`).join(' | '),
)
await boss.stop({ graceful: true, wait: true })
console.log(t(), 'stopped')
