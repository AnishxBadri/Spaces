import { appendFileSync, cpSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from 'pg'
import { PgBoss } from 'pg-boss'
import type { Owner } from './admin.ts'

/**
 * The simulation: one instance of the app with its worker, every outside
 * service answered by the repo's provider fakes, and a world file that says
 * what those services do. A spec appends a line (mail arrives, an event is
 * put on the calendar, a file lands in Drive), runs the job that would have
 * come due, waits for the queues to empty and looks at the app.
 *
 * Like the rest of this package it imports nothing internal: plugins are
 * installed by copying their built files, rows are written by SQL, and a job
 * is sent through pg-boss as the schedule would send it.
 */

const REPO = fileURLToPath(new URL('../../../', import.meta.url))

/** The fund every simulation run is: invented, as everything in it is. */
export const SIM_OWNER: Owner = {
  workspace: 'Northlight Ventures',
  name: 'Arjun Mehta',
  email: 'arjun@northlight.example',
  password: 'northlight simulation',
}

/** The plugins the simulation installs, by the directory under `plugins/`. */
export const SIM_PLUGINS = [
  'gmail',
  'google-calendar',
  'google-drive',
  'granola',
  'fathom',
  'apollo',
  'exa',
] as const

export type SimPlugin = (typeof SIM_PLUGINS)[number]

/** The Google product a plugin's connection is for, and the scopes it asks. */
const GOOGLE: {
  readonly [plugin in SimPlugin]?: {
    readonly product: string
    readonly scopes: ReadonlyArray<string>
  }
} = {
  gmail: {
    product: 'gmail',
    scopes: ['openid', 'email', 'gmail.readonly', 'gmail.send'],
  },
  'google-calendar': {
    product: 'calendar',
    scopes: ['openid', 'email', 'calendar.events.readonly'],
  },
  'google-drive': {
    product: 'drive',
    scopes: ['openid', 'email', 'drive.file', 'drive.readonly'],
  },
}

/** A plugin's built manifest; throws naming the build step when it is not there. */
function builtVersion(plugin: SimPlugin): string {
  const file = join(REPO, 'plugins', plugin, 'dist', 'manifest.json')
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new Error(
      `[sim] ${file} is missing. Run the suite as \`pnpm sim\` from the repo root — turbo builds the plugins first.`,
    )
  }
  const version: unknown =
    typeof manifest === 'object' && manifest !== null
      ? Reflect.get(manifest, 'version')
      : undefined
  if (typeof version !== 'string')
    throw new Error(`[sim] ${file} names no version`)
  return version
}

/**
 * Place each plugin's built bundle under the instance's DATA_DIR as the
 * installer leaves it (`plugins/<id>/current`, unpinned), and give each a
 * live row. The Google plugins are bound to a connection of `ownerEmail`'s,
 * made `connectedAt`: sync is forward-only, so a connection made in the past
 * is what lets a world's history in. Call before the worker starts.
 */
export async function installPlugins(input: {
  readonly dataDir: string
  readonly databaseUrl: string
  readonly ownerEmail: string
  readonly connectedAt: Date
}): Promise<void> {
  for (const plugin of SIM_PLUGINS) {
    const dir = join(input.dataDir, 'plugins', plugin, 'current')
    mkdirSync(dir, { recursive: true })
    for (const file of ['bundle.mjs', 'manifest.json'])
      cpSync(join(REPO, 'plugins', plugin, 'dist', file), join(dir, file))
  }
  await withDb(input.databaseUrl, async (client) => {
    const owner = (
      await client.query<{ id: string }>(
        'select id from "user" where email = $1',
        [input.ownerEmail],
      )
    ).rows.at(0)?.id
    if (owner === undefined) throw new Error('[sim] the owner does not exist')
    for (const plugin of SIM_PLUGINS) {
      const google = GOOGLE[plugin]
      const connectionId =
        google === undefined
          ? null
          : ((
              await client.query<{ id: string }>(
                `insert into account_connection
                   (user_id, provider, product, external_email, tokens_enc, scopes, created_at)
                 values ($1, 'google', $2, $3, '\\x00'::bytea, $4, $5)
                 returning id`,
                [
                  owner,
                  google.product,
                  input.ownerEmail,
                  google.scopes,
                  input.connectedAt,
                ],
              )
            ).rows.at(0)?.id ?? null)
      await client.query(
        `insert into integration (capability_id, version, enabled, connection_id)
         values ($1, $2, true, $3)`,
        [plugin, builtVersion(plugin), connectionId],
      )
    }
  })
}

export async function withDb<T>(
  connectionString: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

/** One line of the world file: a provider, what it does, and when. */
export type WorldLine = {
  /** `http` is what a keyed provider (an enricher, a search) answers one request. */
  readonly provider:
    'gmail' | 'calendar' | 'granola' | 'fathom' | 'drive' | 'http' | 'web'
  readonly op: string
  /** A mailbox or calendar line's member address; the owner's when absent. */
  readonly account?: string
  /** ISO 8601; due at once when absent. */
  readonly at?: string
  readonly [field: string]: unknown
}

/** Append lines to the world file; the fakes take them at their next request. */
export function appendWorld(
  file: string,
  lines: ReadonlyArray<WorldLine>,
): void {
  appendFileSync(
    file,
    lines.map((line) => `${JSON.stringify(line)}\n`).join(''),
  )
}

/**
 * A one-page PDF saying `lines`, as text: the fakes carry a file's content as
 * a string, so the bytes have to be ASCII, and an uncompressed PDF is. Real
 * enough for the extractor to read the words back.
 */
export function textPdf(lines: ReadonlyArray<string>): string {
  const safe = (line: string) =>
    line.replace(/[^\x20-\x7e]/g, ' ').replace(/([\\()])/g, '\\$1')
  const content = [
    'BT /F1 12 Tf 72 720 Td 16 TL',
    ...lines.map((line) => `(${safe(line)}) Tj T*`),
    'ET',
  ].join('\n')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets: Array<number> = []
  objects.forEach((body, index) => {
    offsets.push(out.length)
    out += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets)
    out += `${String(offset).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return out
}

/** Jobs that are queued, waiting on a retry or running, and due by now. */
const PENDING = `select count(*)::int as n from pgboss.job
  where state in ('created', 'retry', 'active') and start_after <= now()`

/**
 * Send one job to a queue, as its schedule would, then wait for every queue
 * to empty: a sync fans out into extraction, embedding and summaries, and
 * the app is only worth looking at once those have run too.
 */
export async function runJob(
  databaseUrl: string,
  queue: string,
  data: object = {},
  timeoutMs?: number,
): Promise<void> {
  const boss = new PgBoss({
    connectionString: databaseUrl,
    schema: 'pgboss',
    schedule: false,
    supervise: false,
  })
  boss.on('error', (error: Error) => console.error('[sim] pg-boss', error))
  await boss.start()
  try {
    const id = await boss.send(queue, data)
    if (id === null) throw new Error(`[sim] ${queue} refused the job`)
  } finally {
    await boss.stop({ graceful: false })
  }
  await settle(databaseUrl, timeoutMs)
}

/** A job run that did not succeed, as its `job_run` row says. */
export type FailedRun = {
  readonly queue: string
  readonly status: string
  readonly error: string | null
}

/** Every job run so far that failed: a journey that expects none asserts this is empty. */
export function failedRuns(databaseUrl: string): Promise<Array<FailedRun>> {
  return withDb(
    databaseUrl,
    async (client) =>
      (
        await client.query<FailedRun>(
          `select queue, status::text as status, error from job_run
            where status = 'failed' order by started_at`,
        )
      ).rows,
  )
}

/** Wait until no due job is queued or running, seen empty twice in a row. */
export async function settle(
  databaseUrl: string,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let quiet = 0
  await withDb(databaseUrl, async (client) => {
    for (;;) {
      const pending =
        (await client.query<{ n: number }>(PENDING)).rows.at(0)?.n ?? 0
      quiet = pending === 0 ? quiet + 1 : 0
      if (quiet >= 2) return
      if (Date.now() > deadline) {
        const left = await client.query<{ name: string; state: string }>(
          `select name, state from pgboss.job
            where state in ('created', 'retry', 'active') and start_after <= now()
            order by name limit 20`,
        )
        throw new Error(
          `[sim] the queues did not empty within ${timeoutMs}ms: ${left.rows
            .map((r) => `${r.name} (${r.state})`)
            .join(', ')}`,
        )
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  })
}
