import { Effect } from 'effect'
import { inArray, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { db } from '@spaces/db'
import { user } from '@spaces/db/schema/auth'
import { attribute, entity, integration, objectDef } from '@spaces/db/schema'
import { taskEntity } from '@spaces/db/schema/tasks'
import { CORE_OBJECTS } from '@spaces/core/attributes/registry'
import { jsonRecord, jsonString } from '@spaces/core/json'
import type { Json } from '@spaces/core/json'
import { sinceRemoved } from '@spaces/core/plugins/registry'
import { sensitivityFor } from '@spaces/core/writes/ai/sensitivity-for'
import { filedInSpaceSql } from '@spaces/core/writes/read/in-space-sql'
import type { SpaceScope } from '@spaces/core/writes/read/in-space-sql'
import { canReadNoteSql } from '@spaces/core/writes/read/search'
import {
  McpToolQueryFailed,
  McpToolRefused,
  resolveEntityRefProgram,
} from '@spaces/core/writes/read/record'
import { appOrigin, recordUrl } from './record-url'
import { resolveSpaceProgram } from './tools-read'
import type { SpaceCondition } from './tools-read'
import { shiftUtcDay, utcToday } from './tools-agenda'
import { pageMore, pageWindow } from './paging'
import type { PageInput, PageMore, PageWindow } from './paging'

/**
 * `list_changes`: what happened across the fund since a day, read from the
 * two tables History reads (`activity` for the macro verbs, `attribute_event`
 * for values) plus a task's `done_at`, the one change neither table holds.
 * - A burst of value changes on one record by one actor through one door,
 *   each within a minute of the last, is one change naming its fields.
 * - A note's or a file's name appears only where canRead lets the token's
 *   owner read it; a sensitive record is named and its change is not told.
 */

/**
 * At most this many changes per answer, and the default page; `total`
 * counts them all.
 */
export const CHANGES_MAX = 100

/** How far back `since` may reach, in days. */
export const CHANGES_DAYS_BACK = 90

/** Consecutive value changes this close together fold into one change. */
const BURST_GAP = '1 minute'

type Reader = { id: string }

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new McpToolQueryFailed({ cause }),
  })

/** A record a review or change tool names, with its page. */
export type NamedRecord = {
  id: string
  name: string
  url: string | null
  /** Named only: what was done to it or proposed for it is withheld. */
  sensitive: boolean
}

/**
 * Each id's name, page and whether it is sensitive, read live through
 * `sensitivityFor` as every egress does. An id with no row is left out.
 */
export const namedRecordsProgram = Effect.fn('namedRecordsProgram')(function* (
  ids: ReadonlyArray<string>,
): Effect.fn.Return<Map<string, NamedRecord>, McpToolQueryFailed> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return new Map()
  const rows = yield* query(() =>
    db
      .select({
        id: entity.id,
        name: entity.canonicalName,
        kind: entity.kind,
        objectSlug: objectDef.slug,
      })
      .from(entity)
      .leftJoin(objectDef, sql`${objectDef.id} = ${entity.objectId}`)
      .where(inArray(entity.id, unique)),
  )
  const verdicts = yield* Effect.forEach(
    rows,
    (r) =>
      sensitivityFor(r.id).pipe(
        Effect.map((s) => s.sensitivity === 'sensitive'),
        // A record gone between the two reads reveals nothing.
        Effect.catchTag('SensitivityEntityNotFound', () =>
          Effect.succeed(false),
        ),
        Effect.mapError((cause) => new McpToolQueryFailed({ cause })),
      ),
    { concurrency: 8 },
  )
  const origin = appOrigin()
  return new Map(
    rows.map((r, i) => [
      r.id,
      {
        id: r.id,
        name: r.name,
        url: recordUrl(r, origin),
        sensitive: verdicts[i] === true,
      },
    ]),
  )
})

/** Who did something, by name: a person, a plugin, else Spaces itself. */
export const actorNamesProgram = Effect.fn('actorNamesProgram')(function* () {
  const [users, plugins] = yield* Effect.all([
    query(() => db.select({ id: user.id, name: user.name }).from(user)),
    query(() =>
      db
        .select({
          id: integration.id,
          capabilityId: integration.capabilityId,
          manifest: integration.manifest,
          removedAt: integration.removedAt,
        })
        .from(integration),
    ),
  ])
  return {
    users: new Map(users.map((u) => [u.id, u.name])),
    integrations: new Map(
      plugins.map((p) => [
        p.id,
        sinceRemoved(
          jsonString(jsonRecord(p.manifest).name) ?? p.capabilityId,
          p.removedAt,
        ),
      ]),
    ),
  }
})

/**
 * The object row `od` the entity row `e` belongs to: its own object, or for
 * a core record (which carries none) the core object of its kind.
 */
export const objectOfEntitySql = (e: SQL, od: SQL): SQL =>
  sql`(${od}.id = ${e}.object_id or (${e}.object_id is null and ${od}.slug = case ${e}.kind ${sql.join(
    Object.entries(CORE_OBJECTS).map(
      ([kind, o]) => sql`when ${kind} then ${o.slug}`,
    ),
    sql` `,
  )} end))`

/** `a`, `a and b`, `a, b and c`. */
export const joinWords = (words: ReadonlyArray<string>): string =>
  words.length <= 1
    ? (words.at(0) ?? '')
    : `${words.slice(0, -1).join(', ')} and ${words.at(-1) ?? ''}`

// ---------------------------------------------------------------------------

export type ListChangesInput = PageInput & {
  readonly since: string
  readonly space?: SpaceCondition | undefined
  readonly record?: string | undefined
}

export type Change = {
  at: string
  /** Who made it; null when nothing recorded who (a task marked done). */
  who: string | null
  /** One sentence saying what happened. */
  what: string
  record: NamedRecord
  /** The other records the sentence names: a space, a deal, a note, a file. */
  others: Array<NamedRecord>
}

export type ListChangesAnswer = PageMore & {
  since: string
  total: number
  /** Whether more changes matched than this page lists. */
  cut: boolean
  changes: Array<Change>
}

/** The macro verbs that count as a change, as History words them. */
const CHANGE_VERBS = [
  'record.created',
  'company.created',
  'person.created',
  'deal.created',
  'space.tagged',
  'space.untagged',
  'note.created',
  'document.filed',
  'document.kept',
] as const

const SPACE_VERBS = ['space.tagged', 'space.untagged'] as const

type ChangeRow = {
  source: 'activity' | 'values' | 'task'
  at: string
  subject_id: string
  actor_type: string | null
  actor_id: string | null
  integration_id: string | null
  verb: string
  object_id: string | null
  /** The object, a note or a file, may be read by the owner. */
  object_readable: boolean | null
  object_name: string | null
  fields: Json
  task: string | null
  /** The row's own id: for a task, the task's. */
  row_key: string
  total: number
}

const verbList = (verbs: ReadonlyArray<string>): SQL =>
  sql.join(
    verbs.map((v) => sql`${v}`),
    sql`, `,
  )

/**
 * What a change's record must be: a live record (never a note or a file,
 * whose own changes are told on the record they are filed on), the one
 * asked about, and filed in the space asked about.
 */
const subjectOk = (
  subject: SQL,
  record: string | null,
  at: SpaceScope | null,
  orSpace: SQL | null = null,
): SQL => {
  const live = sql`exists (select 1 from entity se where se.id = ${subject} and se.kind not in ('note', 'document') and se.merged_into_id is null)`
  const one = record === null ? sql`true` : sql`${subject} = ${record}::uuid`
  const inSpace =
    at === null
      ? sql`true`
      : orSpace === null
        ? filedInSpaceSql(subject, at)
        : sql`(${filedInSpaceSql(subject, at)} or ${orSpace})`
  return sql`(${live} and ${one} and ${inSpace})`
}

const isoOf = (col: SQL): SQL =>
  sql`to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`

/**
 * The changes since `from`, newest first with the row's own id last, one
 * page of them with the total. A page past the end has no row to carry it.
 */
const changeRowsProgram = (
  reader: Reader,
  from: string,
  record: string | null,
  at: SpaceScope | null,
  page: PageWindow,
) => {
  // A filing or a removal also counts in the space it names: a record taken
  // out of the space is no longer filed there.
  const objectInSpace =
    at === null
      ? null
      : at.includeDescendants
        ? sql`(a.verb in (${verbList(SPACE_VERBS)}) and exists (select 1 from space os where os.entity_id = a.object_entity_id and os.path <@ ${at.path}::ltree))`
        : sql`(a.verb in (${verbList(SPACE_VERBS)}) and a.object_entity_id = ${at.id}::uuid)`
  const since = sql`${`${from}T00:00:00Z`}::timestamptz`
  return query(async () => {
    const res = await db.execute<ChangeRow>(sql`
      with changes as (
        select 'activity' as source, a.at, a.subject_entity_id as subject_id,
          null::text as actor_type, a.actor_id,
          a.meta ->> 'integrationId' as integration_id, a.verb,
          a.object_entity_id as object_id,
          (select ${canReadNoteSql(reader.id)} from entity e where e.id = a.object_entity_id) as object_readable,
          (select e.canonical_name from entity e where e.id = a.object_entity_id) as object_name,
          null::jsonb as fields, null::text as task, a.id::text as row_key
        from activity a
        where a.at >= ${since}
          and a.verb in (${verbList(CHANGE_VERBS)})
          and ${subjectOk(sql`a.subject_entity_id`, record, at, objectInSpace)}
        union all
        select 'values', max(b.at), b.entity_id, b.actor_type::text, b.actor_id,
          b.actor_ref::text, 'values', null::uuid, null::boolean, null::text,
          jsonb_agg(jsonb_build_object(
            'slug', b.attr_slug, 'name', b.name, 'from', b."from", 'to', b."to",
            'options', b.options
          ) order by b.at, b.id),
          null::text, min(b.id::text)
        from (
          select g.*, sum(g.starts) over (
            partition by g.entity_id, g.actor_type, g.actor_id, g.actor_ref, g.source
            order by g.at, g.id
          ) as burst
          from (
            select ae.id, ae.entity_id, ae.attr_slug, ae."from", ae."to",
              ae.actor_type, ae.actor_id, ae.actor_ref, ae.source, ae.at,
              coalesce(atr.name, ae.attr_slug) as name,
              atr.options -> 'options' as options,
              case when ae.at - lag(ae.at) over (
                partition by ae.entity_id, ae.actor_type, ae.actor_id, ae.actor_ref, ae.source
                order by ae.at, ae.id
              ) <= interval '${sql.raw(BURST_GAP)}' then 0 else 1 end as starts
            from attribute_event ae
            left join lateral (
              select a.name, a.options
              from ${entity} ve
              join ${objectDef} od on ${objectOfEntitySql(sql`ve`, sql`od`)}
              join ${attribute} a on a.object_id = od.id and a.slug = ae.attr_slug
              where ve.id = ae.entity_id
              limit 1
            ) atr on true
            where ae.at >= ${since}
              and ${subjectOk(sql`ae.entity_id`, record, at)}
          ) g
        ) b
        group by b.entity_id, b.actor_type, b.actor_id, b.actor_ref, b.source, b.burst
        union all
        select * from (
          select distinct on (t.id) 'task', t.done_at, te.entity_id,
            null::text, null::text, null::text, 'task.done', null::uuid,
            null::boolean, null::text, null::jsonb, t.content, t.id::text
          from task t
          join task_entity te on te.task_id = t.id
          where t.done_at >= ${since}
            and ${subjectOk(sql`te.entity_id`, record, at)}
          order by t.id, te.entity_id
        ) done
      )
      select source, ${isoOf(sql`at`)} as at, subject_id, actor_type, actor_id,
        integration_id, verb, object_id, object_readable, object_name, fields,
        task, row_key, (count(*) over ())::int as total
      from changes
      order by changes.at desc, subject_id, row_key
      limit ${page.limit} offset ${page.offset}
    `)
    return res.rows
  })
}

/** A stored value as words: a select's or status's label, else the value. */
function valueWords(value: Json, options: Json): string {
  if (value === null) return 'nothing'
  if (typeof value === 'string') {
    const hit = (Array.isArray(options) ? options : []).find(
      (o) => jsonString(jsonRecord(o).id) === value,
    )
    return (
      (hit === undefined ? null : jsonString(jsonRecord(hit).label)) ?? value
    )
  }
  return JSON.stringify(value)
}

/** What a burst of value changes did, after its actor's name. */
function valuesWords(fields: Json, record: string): string {
  const changes = (Array.isArray(fields) ? fields : []).map(jsonRecord)
  const stage = [...changes]
    .reverse()
    .find((c) => jsonString(c.slug) === 'stage')
  const others = [
    ...new Set(
      changes
        .filter((c) => jsonString(c.slug) !== 'stage')
        .map((c) => jsonString(c.name) ?? jsonString(c.slug) ?? 'a value'),
    ),
  ]
  const rest = others.length === 0 ? '' : joinWords(others)
  if (stage === undefined) return `changed ${rest} on ${record}`
  const options = stage.options ?? null
  const first = changes.find((c) => jsonString(c.slug) === 'stage')
  const was = first?.from ?? null
  const move =
    was === null
      ? `moved ${record} to ${valueWords(stage.to ?? null, options)}`
      : `moved ${record} from ${valueWords(was, options)} to ${valueWords(stage.to ?? null, options)}`
  return rest === '' ? move : `${move} and changed ${rest}`
}

/**
 * `list_changes`: the changes since a UTC day, at most `CHANGES_DAYS_BACK`
 * back, newest first, a page of at most `CHANGES_MAX`, each one sentence
 * with its actor. `space` keeps the records filed there (and below, by default);
 * `record` keeps one record's.
 */
export const listChangesProgram = Effect.fn('listChangesProgram')(function* (
  reader: Reader,
  input: ListChangesInput,
): Effect.fn.Return<ListChangesAnswer, McpToolRefused | McpToolQueryFailed> {
  const earliest = shiftUtcDay(utcToday(), -CHANGES_DAYS_BACK)
  if (input.since < earliest)
    return yield* new McpToolRefused({
      message: `since reaches back at most ${String(CHANGES_DAYS_BACK)} days, to ${earliest}; ${input.since} is further back than that`,
    })
  const record =
    input.record === undefined
      ? null
      : yield* resolveEntityRefProgram(reader, input.record)
  const at: SpaceScope | null =
    input.space === undefined
      ? null
      : {
          ...(yield* resolveSpaceProgram(input.space.id)),
          includeDescendants: input.space.includeDescendants ?? true,
        }
  const page = pageWindow(input, CHANGES_MAX)
  const rows = yield* changeRowsProgram(reader, input.since, record, at, page)
  // A page past the end carries no total; one row from the start counts it.
  const total =
    rows.at(0)?.total ??
    (page.offset === 0
      ? 0
      : ((yield* changeRowsProgram(reader, input.since, record, at, {
          offset: 0,
          limit: 1,
        })).at(0)?.total ?? 0))
  const names = yield* actorNamesProgram()
  // A note or a file is named only when readable; a space or a deal always.
  const objectNamed = (r: ChangeRow) =>
    r.object_id !== null &&
    r.object_name !== null &&
    r.object_readable !== false
  // A done task is told on one of its records, but its words are about all
  // of them: any one sensitive withholds them.
  const taskIds = rows.flatMap((r) => (r.source === 'task' ? [r.row_key] : []))
  const aboutRows =
    taskIds.length === 0
      ? []
      : yield* query(() =>
          db
            .select({ taskId: taskEntity.taskId, id: taskEntity.entityId })
            .from(taskEntity)
            .where(inArray(taskEntity.taskId, taskIds)),
        )
  const records = yield* namedRecordsProgram([
    ...rows.map((r) => r.subject_id),
    ...rows.flatMap((r) =>
      r.object_id !== null && objectNamed(r) ? [r.object_id] : [],
    ),
    ...aboutRows.map((a) => a.id),
  ])
  const changes = rows.flatMap((r): Array<Change> => {
    const subject = records.get(r.subject_id)
    if (subject === undefined) return []
    const who =
      r.source === 'task'
        ? null
        : r.actor_id !== null
          ? (names.users.get(r.actor_id) ?? null)
          : r.integration_id !== null
            ? (names.integrations.get(r.integration_id) ?? null)
            : 'Spaces'
    const actor = who ?? 'Someone'
    const name = subject.name
    const other =
      r.object_id !== null && objectNamed(r) && !subject.sensitive
        ? records.get(r.object_id)
        : undefined
    const object = other?.name ?? null
    const hushed =
      r.source === 'task'
        ? aboutRows.flatMap((a) => {
            const about = records.get(a.id)
            return a.taskId === r.row_key &&
              a.id !== r.subject_id &&
              about?.sensitive === true
              ? [about]
              : []
          })
        : []
    const what = subject.sensitive
      ? r.source === 'task'
        ? `A task about ${name} was marked done; ${name} is sensitive, so the task is withheld.`
        : `${actor} changed ${name}; ${name} is sensitive, so what changed is withheld.`
      : hushed.length > 0
        ? `A task about ${name} was marked done; ${joinWords(hushed.map((h) => h.name))} ${hushed.length === 1 ? 'is' : 'are'} sensitive, so the task is withheld.`
        : r.source === 'task'
          ? `A task about ${name} was marked done: “${r.task ?? ''}”.`
          : r.source === 'values'
            ? `${actor} ${valuesWords(r.fields, name)}.`
            : `${actor} ${activityWords(r.verb, name, object)}.`
    return [
      {
        at: r.at,
        who,
        what,
        record: subject,
        others: other === undefined ? hushed : [other],
      },
    ]
  })
  return {
    since: input.since,
    total,
    cut: total > rows.length,
    ...pageMore(page.offset, rows.length, total),
    changes,
  }
})

/** A macro verb in words, after its actor's name. */
function activityWords(
  verb: string,
  record: string,
  object: string | null,
): string {
  switch (verb) {
    case 'deal.created':
      return object === null
        ? `created a deal on ${record}`
        : `created the deal ${object} on ${record}`
    case 'space.tagged':
      return `filed ${record} in ${object ?? 'a space'}`
    case 'space.untagged':
      return `removed ${record} from ${object ?? 'a space'}`
    case 'note.created':
      return object === null
        ? `added a note to ${record}`
        : `added the note “${object}” to ${record}`
    case 'document.filed':
    case 'document.kept':
      return object === null
        ? `added a file to ${record}`
        : `added the file “${object}” to ${record}`
    default:
      return `created ${record}`
  }
}
