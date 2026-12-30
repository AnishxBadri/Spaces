import { parseArgs } from 'node:util'
import { Effect } from 'effect'
import { NO_KEY_SENTENCE, keyFromEnv } from '#/lib/mcp/eval/keys'

/**
 * `pnpm eval:placement`: how often the app's placement agrees with the
 * filings people made, on the database `DATABASE_URL` names.
 * - Read-only: every connection it opens is `default_transaction_read_only`,
 *   so the database itself refuses a write, and the run makes none: no act
 *   step, no `ai_usage` row.
 * - The model is the first key the environment holds (as `eval:mcp`), with
 *   that provider's default model; with none it says so and exits 1.
 * - `--limit n` caps the companies; `--quiet` names no company or space.
 * - `@spaces/db` opens its pool when first imported, so everything that
 *   reaches it is imported after the session is made read-only.
 */

const USAGE = 'Usage: pnpm eval:placement [--limit <n>] [--quiet]'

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
        limit: { type: 'string' },
        quiet: { type: 'boolean', default: false },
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

/** A connection string without its password, for a line on screen. */
function redact(url: string): string {
  const parsed = new URL(url)
  if (parsed.password !== '') parsed.password = '***'
  return parsed.toString()
}

async function main() {
  const flags = parse()
  const key = keyFromEnv(process.env)
  if (key === null) fail(NO_KEY_SENTENCE, 1)
  const limit = flags.limit === undefined ? null : Number(flags.limit)
  if (limit !== null && !(Number.isInteger(limit) && limit >= 1))
    fail(`--limit takes a whole number of companies, 1 or more.\n${USAGE}`, 2)
  const url = process.env.DATABASE_URL ?? ''
  if (url === '') fail('DATABASE_URL names no database.', 2)

  // Every transaction on every pooled connection, the implicit one of each
  // statement included, is read-only: a write anywhere on the path fails.
  process.env.PGOPTIONS = [
    process.env.PGOPTIONS ?? '',
    '-c default_transaction_read_only=on',
  ]
    .join(' ')
    .trim()

  const { db } = await import('@spaces/db')
  const { PROVIDERS } = await import('#/lib/ai/providers/ids')
  const { keyedModel } = await import('#/lib/mcp/eval/model')
  const { workspaceOwnerProgram } = await import('#/lib/mcp/eval/seed')
  const { placementEvalProgram } = await import('./run')
  const { reportLines } = await import('./score')

  const keyed = keyedModel(process.env)
  if (keyed === null) fail(NO_KEY_SENTENCE, 1)
  const owner = await Effect.runPromise(workspaceOwnerProgram())
  if (owner === null) fail('That database has no members to run as.', 2)

  const report = await Effect.runPromise(
    placementEvalProgram({
      memberId: owner.id,
      model: keyed.model,
      route: {
        provider: key.provider,
        model: PROVIDERS[key.provider].defaultModel,
      },
      limit,
    }),
  )
  for (const line of reportLines(report, {
    quiet: flags.quiet,
    heading: { database: redact(url), model: keyed.label },
  }))
    console.log(line)
  await db.$client.end()
}

main().then(
  () => process.exit(0),
  (cause: unknown) => {
    console.error('[eval] failed', cause)
    process.exit(1)
  },
)
