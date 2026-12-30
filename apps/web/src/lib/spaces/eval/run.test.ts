import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq, sql } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { entity, space } from '@spaces/db/schema'
import { PLACEMENT_MATERIAL_SLUG } from '@spaces/core/writes/attributes/values'
import { COMPANIES, SPACE_TREE } from '#/lib/seeds/demo'
import { NO_KEY_SENTENCE } from '#/lib/mcp/eval/keys'
import { EVAL_OWNER, seedEvalDatabaseProgram } from '#/lib/mcp/eval/seed'
import type { AiTarget } from '#/lib/ai/route'
import { placementEvalProgram } from './run'
import { reportLines } from './score'

/**
 * The placement eval on the demo data with a stand-in model: the walk goes
 * down to the deepest demo space, the decision answers `does` for every
 * space it is asked about. Every table is fingerprinted before and after,
 * so a write anywhere on the path fails the test.
 */

const usage = {
  inputTokens: {
    total: 40,
    noCache: 40,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
}

/** Walks by the first id of `walk` among a level's options; decides `does` for each space. */
function standIn(walk: ReadonlyArray<string>) {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-placer',
    doGenerate: (options) => {
      const asked = JSON.stringify(
        options.prompt.filter((m) => m.role === 'user'),
      )
      const numbered = [...asked.matchAll(/\\n(\d+)\. /g)].length
      const answer = asked.includes('Where does')
        ? {
            answers: Array.from({ length: numbered }, (_, i) => ({
              n: i + 1,
              pick: 'does',
            })),
          }
        : {
            picks: walk
              .filter((id) => asked.includes(id))
              .slice(0, 1)
              .map((id) => ({ pick: id, confidence: 0.9 })),
            reason: 'From the description.',
          }
      return Promise.resolve({
        content: [{ type: 'text', text: JSON.stringify(answer) }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage,
        warnings: [],
      })
    },
  })
}

/** Each table's row count and an order-free hash of its rows. */
async function fingerprint(): Promise<Map<string, string>> {
  const tables = await db.execute<{ schema: string; name: string }>(sql`
    select table_schema as schema, table_name as name
    from information_schema.tables
    where table_type = 'BASE TABLE'
      and table_schema not in ('pg_catalog', 'information_schema')
  `)
  const out = new Map<string, string>()
  for (const t of tables.rows) {
    const row = (
      await db.execute<{ n: string; h: string }>(sql`
        select count(*)::text as n,
               coalesce(sum(hashtextextended(x::text, 0)::numeric), 0)::text as h
        from ${sql.identifier(t.schema)}.${sql.identifier(t.name)} x
      `)
    ).rows.at(0)
    out.set(`${t.schema}.${t.name}`, `${row?.n ?? '?'}:${row?.h ?? '?'}`)
  }
  return out
}

async function spaceAt(path: string) {
  const row = (
    await db
      .select({ id: space.entityId })
      .from(space)
      .where(eq(space.path, path))
  ).at(0)
  if (row === undefined) throw new Error(`no space at ${path}`)
  return row.id
}

/** The demo tree's paths, root first, as the seed builds them. */
function demoPaths(): Array<string> {
  const paths = new Map<string, string>()
  for (const node of SPACE_TREE) {
    const parent = node.parent === null ? null : paths.get(node.parent)
    paths.set(node.slug, parent == null ? node.slug : `${parent}.${node.slug}`)
  }
  return SPACE_TREE.map((n) => paths.get(n.slug) ?? n.slug)
}

const DEEPEST = SPACE_TREE.at(-1)?.slug ?? ''
const route: AiTarget = { provider: 'anthropic', model: 'claude-haiku-4-5' }

let walk: Array<string> = []

beforeAll(async () => {
  await Effect.runPromise(seedEvalDatabaseProgram())
  // Deepest first: at each level the walk picks the one demo space offered.
  walk = await Promise.all(demoPaths().reverse().map(spaceAt))
})

const allNames = async () =>
  (
    await db
      .select({ name: entity.canonicalName })
      .from(entity)
      .where(sql`${entity.kind} in ('company', 'space')`)
  ).map((r) => r.name)

describe('the placement eval', () => {
  it('scores the demo pins, writes nothing, and counts every call', async () => {
    const before = await fingerprint()
    const model = standIn(walk)
    const report = await Effect.runPromise(
      placementEvalProgram({
        memberId: EVAL_OWNER.id,
        model,
        route,
        limit: null,
      }),
    )
    const after = await fingerprint()
    expect(after).toEqual(before)

    // Every demo company is pinned and has a description, so each is asked.
    expect(report.results.map((r) => r.kind)).toEqual(
      COMPANIES.map(() => 'asked'),
    )
    // Its own pin is not hidden from it: the deepest demo space is a
    // candidate for the companies a person filed there.
    const deepest = walk.at(0)
    for (const r of report.results)
      if (r.kind === 'asked') expect(r.candidates).toEqual([deepest])

    const hits = COMPANIES.filter((c) => c.space === DEEPEST).length
    const total = COMPANIES.length
    const ratio = `${String(hits)}/${String(total)}`
    const lines = reportLines(report, {
      quiet: false,
      heading: { database: 'the test database', model: 'mock' },
    })
    expect(lines).toContain(
      `Companies: ${String(total)} asked · 0 skipped for nothing to read · 0 not asked`,
    )
    expect(
      lines.some((l) => l.startsWith(`Shortlist recall: ${ratio} (`)),
    ).toBe(true)
    expect(
      lines.some(
        (l) =>
          l.startsWith(`Agreement: ${ratio} (`) && l.includes(`· ${ratio} (`),
      ),
    ).toBe(true)

    // The usage printed is every call the model was asked, none recorded.
    const calls = model.doGenerateCalls.length
    expect(calls).toBeGreaterThan(0)
    expect(report.usage).toEqual({
      calls,
      tokensIn: 40 * calls,
      tokensOut: 5 * calls,
      tokensCached: 0,
    })
    expect(lines.at(-1)).toBe(
      `Usage: ${String(calls)} calls · ${String(40 * calls)} tokens in (0 cached) · ${String(5 * calls)} out · no ai_usage row written`,
    )
  })

  it('--quiet names no company or space', async () => {
    const report = await Effect.runPromise(
      placementEvalProgram({
        memberId: EVAL_OWNER.id,
        model: standIn(walk),
        route,
        limit: null,
      }),
    )
    const loud = reportLines(report, {
      quiet: false,
      heading: { database: 'the test database', model: 'mock' },
    }).join('\n')
    const quiet = reportLines(report, {
      quiet: true,
      heading: { database: 'the test database', model: 'mock' },
    }).join('\n')
    const names = await allNames()
    expect(names.some((n) => loud.includes(n))).toBe(true)
    for (const n of names) expect(quiet).not.toContain(n)
  })

  it('skips a company with nothing to read, and --limit caps the companies', async () => {
    const first = COMPANIES.at(0)
    if (first === undefined) throw new Error('the demo seed has no company')
    await db
      .update(entity)
      .set({
        values: sql`${entity.values} - ${PLACEMENT_MATERIAL_SLUG}::text`,
      })
      .where(
        and(eq(entity.kind, 'company'), eq(entity.canonicalName, first.name)),
      )
    const before = await fingerprint()
    const report = await Effect.runPromise(
      placementEvalProgram({
        memberId: EVAL_OWNER.id,
        model: standIn(walk),
        route,
        limit: null,
      }),
    )
    expect(await fingerprint()).toEqual(before)
    expect(
      report.results.filter((r) => r.kind === 'nothing_to_read'),
    ).toHaveLength(1)
    expect(
      reportLines(report, {
        quiet: true,
        heading: { database: 'the test database', model: 'mock' },
      }),
    ).toContain(
      `Companies: ${String(COMPANIES.length - 1)} asked · 1 skipped for nothing to read · 0 not asked`,
    )

    const capped = await Effect.runPromise(
      placementEvalProgram({
        memberId: EVAL_OWNER.id,
        model: standIn(walk),
        route,
        limit: 1,
      }),
    )
    expect(capped.results).toHaveLength(1)
  })
})

describe('pnpm eval:placement', () => {
  it('says there is no key and exits 1, before opening any database', () => {
    const cli = fileURLToPath(new URL('./cli.ts', import.meta.url))
    const tsx = fileURLToPath(
      new URL('../../../../node_modules/.bin/tsx', import.meta.url),
    )
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env))
      if (v !== undefined && !k.endsWith('_API_KEY')) env[k] = v
    env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/none'
    const ran = spawnSync(tsx, [cli, '--quiet'], { env, encoding: 'utf8' })
    expect(ran.status).toBe(1)
    expect(ran.stderr.trim()).toBe(NO_KEY_SENTENCE)
    expect(ran.stdout).toBe('')
  }, 60_000)
})
