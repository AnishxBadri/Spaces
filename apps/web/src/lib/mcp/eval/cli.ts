import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Effect, Schema } from 'effect'
import {
  prepareDatabase,
  resolveTestDatabaseUrl,
  truncatePublicTables,
  workerDatabaseUrl,
} from '@spaces/db/test-db'
import { NO_KEY_SENTENCE, keyFromEnv } from './keys'
import { outcomeLine, totalLine } from './score'
import { EvalSet } from './shape'

/**
 * `pnpm eval:mcp`: the server judged on a fixed set of questions.
 * - Default: the demo set, on a scratch database of its own (the test
 *   database's name with `_eval1`), emptied, migrated and seeded with the
 *   demo data each run, and never dropped. The dev database is never opened.
 * - `--set <file>` runs another set (a JSON array in `EvalSet`'s shape);
 *   `--database-url <url>` runs on that database as it is, as its first
 *   admin, with nothing seeded or migrated. `--only <n>` runs question n.
 * - Prints one line per question and the total, and writes every transcript
 *   under the data directory.
 * - `@spaces/db` opens its pool on `DATABASE_URL` when first imported, so
 *   everything that reaches it is imported after the database is chosen.
 */

const USAGE =
  'Usage: pnpm eval:mcp [--set <questions.json>] [--database-url <url>] [--only <n>]'

function fail(line: string, code: number): never {
  console.error(line)
  process.exit(code)
}

function parse() {
  try {
    return parseArgs({
      // pnpm passes the `--` it was given through to the script.
      args: process.argv.slice(2).filter((arg) => arg !== '--'),
      options: {
        set: { type: 'string' },
        'database-url': { type: 'string' },
        only: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }).values
  } catch (cause) {
    return fail(
      `${cause instanceof Error ? cause.message : String(cause)}\n${USAGE}`,
      2,
    )
  }
}

/** A path as the person typed it, from where they typed it, not from the package pnpm ran in. */
const fromCaller = (path: string) =>
  resolve(process.env.INIT_CWD ?? process.cwd(), path)

function readSet(path: string): EvalSet {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(fromCaller(path), 'utf8'))
  } catch (cause) {
    return fail(
      `Could not read ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
      2,
    )
  }
  const decoded = Schema.decodeUnknownExit(EvalSet)(raw)
  if (decoded._tag === 'Failure')
    return fail(`${path} is not a question set: ${String(decoded.cause)}`, 2)
  return decoded.value
}

/** A connection string without its password, for a line on screen. */
function redact(url: string): string {
  const parsed = new URL(url)
  if (parsed.password !== '') parsed.password = '***'
  return parsed.toString()
}

async function main() {
  const flags = parse()
  const own = flags['database-url']
  // Refused before any database is touched: with no database of the
  // person's own there is no route to fall back on, only a key.
  if (own === undefined && keyFromEnv(process.env) === null)
    fail(NO_KEY_SENTENCE, 1)
  const fileSet = flags.set === undefined ? null : readSet(flags.set)

  if (own === undefined) {
    const url = workerDatabaseUrl(
      resolveTestDatabaseUrl(process.env),
      'eval',
      1,
    )
    await prepareDatabase(url)
    const { db } = await import('@spaces/db')
    await truncatePublicTables((text) => db.$client.query(text))
    const { seedEvalDatabaseProgram } = await import('./seed')
    await Effect.runPromise(seedEvalDatabaseProgram())
  } else process.env.DATABASE_URL = own

  const { db } = await import('@spaces/db')
  const { EVAL_OWNER, workspaceOwnerProgram } = await import('./seed')
  const { keyedModel, routedModelProgram } = await import('./model')
  const { createApiTokenProgram, revokeApiTokenProgram } =
    await import('#/lib/tokens/store')
  const { connectEvalClient } = await import('./client')
  const { runQuestion } = await import('./run')
  const { dataDir } = await import('@spaces/core/writes/vault/key')

  const owner =
    own === undefined
      ? EVAL_OWNER
      : await Effect.runPromise(workspaceOwnerProgram())
  if (owner === null) fail('That database has no members to run as.', 2)
  const model =
    (own === undefined
      ? null
      : await Effect.runPromise(routedModelProgram(owner.id))) ??
    keyedModel(process.env)
  if (model === null) fail(NO_KEY_SENTENCE, 1)

  const set: EvalSet =
    fileSet ?? (await import('./demo-set').then(({ demoSet }) => demoSet()))
  const only = flags.only === undefined ? null : Number(flags.only)
  if (
    only !== null &&
    !(Number.isInteger(only) && only >= 1 && only <= set.length)
  )
    fail(`--only takes a question number from 1 to ${String(set.length)}.`, 2)
  const chosen = set
    .map((question, i) => ({ question, n: i + 1 }))
    .filter(({ n }) => only === null || n === only)

  const minted = await Effect.runPromise(
    createApiTokenProgram({
      userId: owner.id,
      name: `eval ${new Date().toISOString()}`,
    }),
  )
  const client = await connectEvalClient(minted.token)
  console.log(
    `${String(chosen.length)} question${chosen.length === 1 ? '' : 's'} from ${flags.set ?? 'the demo set'} on ${redact(process.env.DATABASE_URL ?? '')}, as ${owner.email}, asking ${model.label}`,
  )

  const transcripts = []
  try {
    for (const { question, n } of chosen) {
      const transcript = await runQuestion(client, model.model, question, n)
      console.log(outcomeLine(transcript.outcome))
      transcripts.push({ ...question, ...transcript })
    }
  } finally {
    await client.close()
    // The token was for this run alone; on someone's own database it
    // should not outlive it.
    await Effect.runPromise(
      revokeApiTokenProgram({ userId: owner.id, id: minted.id }),
    )
  }
  console.log(totalLine(transcripts.map((t) => t.outcome)))

  const folder = join(dataDir(), 'eval')
  mkdirSync(folder, { recursive: true })
  const file = join(
    folder,
    `mcp-${new Date().toISOString().replaceAll(':', '-')}.json`,
  )
  writeFileSync(
    file,
    `${JSON.stringify(
      { set: flags.set ?? 'demo', model: model.label, transcripts },
      null,
      2,
    )}\n`,
  )
  console.log(`Transcripts: ${file}`)
  await db.$client.end()
}

main().then(
  () => process.exit(0),
  (cause: unknown) => {
    console.error('[eval] failed', cause)
    process.exit(1)
  },
)
