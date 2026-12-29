import { describe, expect, it } from 'vitest'
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core'
import * as schema from './schema'
import { ENTITY_REFS } from './entity-refs'
import type { EntityRef } from './entity-refs'

function schemaTables(): Array<PgTable> {
  return Object.values<unknown>(schema).filter(
    (t): t is PgTable => t instanceof PgTable,
  )
}

/**
 * Discover every column that references an entity, from drizzle's own FK
 * metadata. Direct: target is entity.id. One step removed: target is a side
 * table's entity_id PK (note, space, document, ...). A side table's own
 * single-column PK is excluded — that row *is* the entity. A table keyed by
 * an entity id that is not a kind's side table (state held per record) is a
 * reference like any other.
 */
function entityRefColumnsFromSchema(): Set<string> {
  const tables = schemaTables()
  const entityName = getTableConfig(schema.entity).name
  const kinds = new Set<string>(schema.entityKind.enumValues)

  // side tables: a kind's table whose single-column PK is an FK to entity.id
  const sideTables = new Set<string>()
  for (const t of tables) {
    const c = getTableConfig(t)
    if (!kinds.has(c.name)) continue
    const pkCols = c.columns.filter((col) => col.primary)
    if (pkCols.length !== 1) continue
    const pk = pkCols[0]
    const fk = c.foreignKeys.find((f) =>
      f.reference().columns.some((col) => col.name === pk.name),
    )
    if (fk && getTableConfig(fk.reference().foreignTable).name === entityName)
      sideTables.add(c.name)
  }

  const out = new Set<string>()
  for (const t of tables) {
    const c = getTableConfig(t)
    const singlePk =
      sideTables.has(c.name) &&
      c.columns.filter((col) => col.primary).length === 1
        ? c.columns.find((col) => col.primary)
        : undefined
    for (const fk of c.foreignKeys) {
      const r = fk.reference()
      const target = getTableConfig(r.foreignTable).name
      const targetsEntity =
        target === entityName ||
        (sideTables.has(target) && r.foreignColumns.every((fc) => fc.primary))
      if (!targetsEntity) continue
      for (const col of r.columns) {
        if (singlePk && col.name === singlePk.name) continue
        out.add(`${c.name}.${col.name}`)
      }
    }
  }
  return out
}

/**
 * Every uuid or uuid[] column with no foreign key that is not its table's
 * single-column primary key: the columns the FK diff above cannot see. Each
 * could hold an entity id, so each must be claimed by a `noFk` entry or by
 * `NOT_ENTITY_IDS`.
 */
function unreferencedUuidColumns(): Set<string> {
  const out = new Set<string>()
  for (const t of schemaTables()) {
    const c = getTableConfig(t)
    const withFk = new Set(
      c.foreignKeys.flatMap((fk) =>
        fk.reference().columns.map((col) => col.name),
      ),
    )
    const pks = c.columns.filter((col) => col.primary)
    for (const col of c.columns) {
      if (!col.getSQLType().startsWith('uuid')) continue
      if (withFk.has(col.name)) continue
      if (pks.length === 1 && pks[0] === col) continue
      out.add(`${c.name}.${col.name}`)
    }
  }
  return out
}

/**
 * uuid columns with no foreign key that are deliberately not ENTITY_REFS
 * entries, each with the reason it never holds an entity id or is never
 * repointed. A new FK-less uuid column fails the test until it is either a
 * `noFk` entry or named here.
 */
const NOT_ENTITY_IDS: Readonly<Record<string, string>> = {
  'ai_usage.job_run_id':
    'a job_run id (the worker attempt that made the call), not an entity',
  'investment.batch_id':
    'the import batch that appended the cheque: a bulk-void handle, not an entity',
  'mark.batch_id':
    'the import batch that appended the mark: a bulk-void handle, not an entity',
  'distribution.batch_id':
    'the import batch that appended the row: a bulk-void handle, not an entity',
  'mcp_call.touches':
    'entity ids kept as call-log history: a merged record is resolved through merged_into_id at read, so nothing repoints a row; the log is pruned after 90 days',
  'mcp_call.wrote_id':
    'polymorphic by wrote_kind (a task, note or proposal id), written for the call log and never read back as a reference; history, like touches',
}

/** The `del` vocabulary, as `DeleteStrategy` spells it. */
const DELETE_KINDS = new Set(['cascade', 'block', 'orphan', 'none'])

const refName = (r: EntityRef) =>
  `${getTableConfig(r.table).name}.${r.column.name}`

function registryColumns(): Set<string> {
  return new Set(ENTITY_REFS.filter((r) => !r.noFk).map(refName))
}

/** The entries the FK diff cannot discover, asserted by hand. */
function noFkColumns(): Set<string> {
  return new Set(ENTITY_REFS.filter((r) => r.noFk).map(refName))
}

describe('ENTITY_REFS', () => {
  it('lists every FK column that references an entity, and nothing else', () => {
    const fromSchema = entityRefColumnsFromSchema()
    const fromRegistry = registryColumns()
    const missing = [...fromSchema].filter((k) => !fromRegistry.has(k)).sort()
    const stale = [...fromRegistry].filter((k) => !fromSchema.has(k)).sort()
    expect(
      missing,
      `columns referencing an entity with no ENTITY_REFS entry — merge and the assembler would miss them`,
    ).toEqual([])
    expect(stale, `ENTITY_REFS entries whose column no longer exists`).toEqual(
      [],
    )
  })

  it('claims every uuid column without a foreign key', () => {
    const fromSchema = unreferencedUuidColumns()
    const claimed = new Set([...noFkColumns(), ...Object.keys(NOT_ENTITY_IDS)])
    const unclaimed = [...fromSchema].filter((k) => !claimed.has(k)).sort()
    expect(
      unclaimed,
      `uuid columns with no foreign key, neither a noFk ENTITY_REFS entry nor in NOT_ENTITY_IDS — an entity id here is one merge and delete silently miss`,
    ).toEqual([])
    const stale = Object.keys(NOT_ENTITY_IDS)
      .filter((k) => !fromSchema.has(k))
      .sort()
    expect(
      stale,
      `NOT_ENTITY_IDS entries whose column no longer exists or now has a foreign key`,
    ).toEqual([])
    const both = Object.keys(NOT_ENTITY_IDS)
      .filter((k) => noFkColumns().has(k))
      .sort()
    expect(both, `columns both in NOT_ENTITY_IDS and ENTITY_REFS`).toEqual([])
  })

  it('has unique keys and one column per entry', () => {
    const keys = ENTITY_REFS.map((r) => r.key)
    expect(new Set(keys).size).toBe(keys.length)
    const cols = [...registryColumns(), ...noFkColumns()]
    expect(new Set(cols).size).toBe(ENTITY_REFS.length)
  })

  it('keeps the hand-asserted no-FK columns real and FK-less', () => {
    // A `noFk` column that gains a foreign key belongs to the FK diff; one
    // that disappears would be a registry entry walking a missing column.
    const fromSchema = unreferencedUuidColumns()
    const stale = [...noFkColumns()].filter((k) => !fromSchema.has(k)).sort()
    expect(
      stale,
      `noFk ENTITY_REFS entries whose column is gone, not uuid, or now has a foreign key`,
    ).toEqual([])
  })

  it('makes every entry declare what delete does with it', () => {
    // A `del` the type system never saw — a hand-written entry, a merge from
    // an older branch — reaches the delete executor as `undefined` and falls
    // through its switch, leaving the rows dangling. Named keys, because the
    // point is to say which entry to go and fix.
    const undeclared = ENTITY_REFS.filter((r) => {
      const del: unknown = r.del
      return (
        typeof del !== 'object' ||
        del === null ||
        !('kind' in del) ||
        !DELETE_KINDS.has(String(del.kind))
      )
    }).map((r) => r.key)
    expect(
      undeclared,
      `ENTITY_REFS entries with no \`del\` strategy — deleteEntity would walk past these rows`,
    ).toEqual([])
  })

  it('makes a refusal say why, and only nulls nullable columns', () => {
    for (const r of ENTITY_REFS) {
      // The reason is what the caller is told when the delete is refused, so
      // an empty one is a refusal nobody can act on.
      if (r.del.kind === 'block') expect(r.del.reason.length).toBeGreaterThan(0)
      // `orphan` writes NULL into the column. On a NOT NULL column that is a
      // constraint violation at delete time rather than a design choice.
      if (r.del.kind === 'orphan') expect(r.column.notNull).toBe(false)
    }
  })

  it('never lets a merge-only column pretend to be context, or vice versa', () => {
    // Every entry states both consumers; `context: null` is a choice.
    for (const r of ENTITY_REFS) {
      expect(r.merge.kind).toBeTruthy()
      expect(r).toHaveProperty('context')
    }
  })
})
