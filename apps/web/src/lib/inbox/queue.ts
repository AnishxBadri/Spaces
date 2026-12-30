import { Effect } from 'effect'
import { inboxReadFailed } from './query'
import type { InboxReadFailed } from './query'
import {
  and,
  count,
  desc,
  eq,
  inArray,
  ne,
  not,
  notInArray,
  or,
  sql,
} from 'drizzle-orm'
import { db } from '@spaces/db'
import {
  aiRun,
  apiToken,
  askThread,
  askTurn,
  document,
  duplicateCandidate,
  entity,
  importBatch,
  integration,
  objectDef,
  suggestion,
  attribute,
  user,
} from '@spaces/db/schema'
import type { AttributeOptions } from '@spaces/db/schema/attributes'
import type { DuplicateReason } from '@spaces/db/schema/entities'
import type { AiRunStatus } from '@spaces/db/schema/ai'
import { toObjectKind } from '@spaces/core/attributes/registry'
import { objectIdForKindAsync } from '@spaces/core/writes/attributes/objects'
import { getRegistryByObjectId } from '@spaces/core/writes/attributes/values'
import type { SuggestionKind } from '@spaces/core/writes/suggestions/propose'
import {
  DISCOVERY_KINDS,
  isDiscoveryKind,
} from '@spaces/core/writes/suggestions/propose'
import { discoverySpaceOf } from '@spaces/core/ai/discovery'
import { spaceAnswerOf } from './space-answer'
import type { SpaceAnswerPlace } from './space-answer'
import { isColumnRunTask } from '#/lib/ai/column-run'
import { captureReadSlug } from '@spaces/core/writes/ai/capture-read'
import { resolveRefsProgram } from '@spaces/core/writes/context/names'
import type { ResolvedRef } from '@spaces/core/writes/context/names'
import { jsonRecord, jsonString } from '@spaces/core/json'
import type { Json } from '@spaces/core/json'
import { entityContextsProgram } from './context'
import { duplicateOf } from '../records/notices'
import { waitingTitle } from './waiting-title'
import type { RecordDuplicate } from '../records/notices'
import { JUDGMENT, JUDGMENT_REF } from './review-groups'
import type { InboxSide } from './context'
import { visibleToViewer } from './offer-visible'
import { MEMORY_CARD } from './memory-offer'
import { NEW_SPACE_CARD } from './new-space'

/**
 * The review inbox's queue: one list over typed rows. The inbox server fns
 * are the door (session check, then these programs through `effectFn()`);
 * the programs live outside the server-fn modules so the suite can drive
 * them without a request and nothing below reaches the client bundle.
 *
 * Two lanes: `duplicate_candidate` (the sweep's pairs) and `suggestion` (the
 * AI layer's proposals). A new lane adds a member to `InboxRow`, a branch
 * here and a renderer in the inbox route — never a page.
 */

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => inboxReadFailed(cause),
  })

/**
 * A pair the sweep proposed, still open. The `kind` is the discriminant the
 * page dispatches on — it is stored nowhere, it is what this lane *is*.
 */
export type DuplicateCandidateRow = {
  kind: 'duplicate_candidate'
  id: string
  score: number
  reason: DuplicateReason
  /** When the sweep proposed it — the card's only member, so its recency. */
  latestAt: string
  a: InboxSide
  b: InboxSide
}

/** The record a suggestion card is about: enough for a chip and a link. */
export type SuggestionRecord = {
  id: string
  name: string
  kind: string
  objectSlug: string | null
  objectSingular: string | null
}

/**
 * One proposed field of an `attribute_patch`, carried with the attribute
 * definition the page renders it through — the same `def` shape the record
 * table's cells take, so the value reads the way that column reads it.
 */
export type SuggestionField = {
  slug: string
  name: string
  type: string
  options: AttributeOptions | null
  isSystem: boolean
  value: Json
  /** What the record holds for the attribute now; null when it holds nothing. */
  current: Json
  /** The proposer's confidence in `0..1`; null when it gave none. */
  confidence: number | null
}

/**
 * A citation: the stored ref resolved server-side — the words the citation
 * renderer turns it into, the survivor it lands on, or `missing`.
 */
export type SuggestionCitation = ResolvedRef

/**
 * Where a suggestion came from. `app`: an in-app feature — a
 * person's click or a worker job. `mcp`: an outside assistant over the MCP
 * server, named by the API token that made it (revoked tokens keep their
 * name: the proposal outlives the credential). `integration`: an integration
 * actor that is not a token.
 */
export type SuggestionOrigin =
  { via: 'app' } | { via: 'mcp'; token: string } | { via: 'integration' }

export type SuggestionItem = {
  id: string
  kind: SuggestionKind
  payload: Json
  rationale: string | null
  citations: Array<SuggestionCitation>
  /**
   * The patch's fields against the record's live registry, for
   * `attribute_patch`. Null for every kind that has no sub-renderer yet — the
   * card prints the payload instead.
   */
  fields: Array<SuggestionField> | null
  origin: SuggestionOrigin
  /**
   * The proposer by name — the plugin (`Apollo`) or the MCP token; null
   * for an in-app proposal.
   */
  source: string | null
  createdAt: string
  /** The run that produced it — the card's "produced by this run". */
  runId: string | null
}

/**
 * The captured page a card is anchored on: a capture names
 * somebody we hold no record for, so its read's suggestions sit on the
 * document itself, and the card's heading names the page — its title and
 * the address it was captured from — where a record card has its chip.
 */
export type CapturedPage = {
  title: string
  url: string | null
}

/**
 * Every open suggestion on one record: the unit of decision is the record,
 * each member accepted or rejected on its own. `id` is the record's id —
 * one card per record, so it is unique within the lane.
 */
export type SuggestionRow = {
  kind: 'suggestion'
  id: string
  record: SuggestionRecord
  /**
   * Set when the card is a captured page's rather than a record's — the
   * ownerless group, headed by the page. Null for every record card.
   */
  page: CapturedPage | null
  /** Newest first. */
  suggestions: Array<SuggestionItem>
  /** The newest member's `created_at` — where the card sorts in the queue. */
  latestAt: string
}

/**
 * A column run as its inbox header reads it: the `ai_run` row's
 * task, where it stands, and — for a run the daily cap stopped — its
 * summary line (rows done, rows left), which the run writes to
 * `ai_run.error` when it closes.
 */
export type ColumnRunSummary = {
  id: string
  task: string
  status: AiRunStatus
  /** The stop line: why the run ended early, with rows done and left. */
  error: string | null
  /** Rows the model was asked about so far — the run's steps. */
  rowsRun: number
  startedAt: string
  /** The person who started it; null for a run no person pressed. */
  author: string | null
}

/**
 * Every open suggestion one column run wrote, under one header:
 * the run's summary and "Accept all", which accepts the run's attribute
 * across its suggestions through `acceptColumnProgram`. The members are the
 * ordinary per-record cards, so each is still decided on its own.
 */
export type ColumnRunRow = {
  kind: 'column_run'
  /** The run's id — one row per run, so unique within the lane. */
  id: string
  run: ColumnRunSummary
  /**
   * The attribute the run proposed — what "Accept all" accepts. Null when
   * no member proposes a value (only registry proposals are left), and the
   * header then offers no bulk accept.
   */
  attributeSlug: string | null
  /** Newest first, by each record's newest member. */
  cards: Array<SuggestionRow>
  latestAt: string
}

/** The space a discovery group is about, labelled by its path of names. */
export type DiscoverySpace = {
  id: string
  name: string
  /** `Proptech / Rental software`. */
  path: string
}

/**
 * A space's open discovery cards (`add_record`, `file_record`) under one
 * head: the space's path, the plugins that found them, the count. Each card
 * is decided on its own; there is no bulk accept.
 */
export type DiscoveryRow = {
  kind: 'discovery'
  /** The space's id — one group per space. */
  id: string
  space: DiscoverySpace
  /** The integrations that proposed the cards, by name, first seen first. */
  via: Array<string>
  /** Newest first. */
  suggestions: Array<SuggestionItem>
  latestAt: string
}

/**
 * A group under a space's head; the label is what the reader sees. A
 * re-check's space tag stands in `may_now_belong`, its removal in
 * `may_no_longer_belong`; an import's proposals are its head's one group,
 * `proposed`, which Review draws with no label line of its own. The groups
 * are drawn in this order.
 */
export type SpaceAnswerGroupKey = SpaceAnswerPlace['group']

const GROUP_ORDER: ReadonlyArray<SpaceAnswerGroupKey> = [
  'may_now_belong',
  'may_no_longer_belong',
  'proposed',
]

export const SPACE_ANSWER_LABELS: Record<SpaceAnswerGroupKey, string> = {
  may_now_belong: 'May now belong',
  may_no_longer_belong: 'May no longer belong',
  proposed: 'Proposed',
}

/** What a re-check's head says asked; an import's says its file's name. */
const RECHECK_ORIGIN = 'Re-check'

/** One record's open proposal in a space's group. */
export type SpaceAnswerEntry = {
  record: SuggestionRecord
  item: SuggestionItem
}

export type SpaceAnswerGroup = {
  key: SpaceAnswerGroupKey
  label: string
  /** Newest first. */
  entries: Array<SpaceAnswerEntry>
}

/**
 * The answers a space-wide question left (a re-check after the space's
 * criteria changed, or an import's offer), standing together under one head
 * for the space and what asked: its path, what asked, the count, and one
 * group per answer. A group is decided a row at a time, or at once by its
 * head's verbs.
 */
export type SpaceAnswersRow = {
  kind: 'space_answers'
  /**
   * `recheck:<spaceId>` or `import:<batchId>:<spaceId>` — one head per
   * space and asker, so two imports into one space are two heads.
   */
  id: string
  space: DiscoverySpace
  /** What asked: `Re-check`, or the import's file name. */
  origin: string
  groups: Array<SpaceAnswerGroup>
  latestAt: string
}

/**
 * Action cards an Ask thread left undecided, under a head naming the thread.
 * Shown so only to the thread's author, since threads are private;
 * anyone else sees them as ordinary record cards.
 */
export type AskCardsRow = {
  kind: 'ask_cards'
  /** The thread's id — one group per thread. */
  id: string
  title: string
  /** Newest first, by each record's newest member. */
  cards: Array<SuggestionRow>
  latestAt: string
}

/**
 * Every row the inbox can hold. Add a lane by adding a member here and a
 * renderer in the inbox route — the queue, the count and the page
 * follow. Nothing else in the app switches on this union.
 */
export type InboxRow =
  | DuplicateCandidateRow
  | SuggestionRow
  | ColumnRunRow
  | DiscoveryRow
  | AskCardsRow
  | SpaceAnswersRow

export type InboxKind = InboxRow['kind']

/**
 * The tables a row comes from — what the header tabs and the counts split
 * by. A column run's group is suggestions, gathered; it is not a lane.
 */
export type InboxLane = 'suggestion' | 'duplicate_candidate'

/**
 * What the queue is narrowed to. Null or absent: not narrowed that way.
 * - `record`: only rows about that entity — its suggestion card, and every
 *   open pair it is either side of (the record rail's "Waiting" chips).
 * - `source` and `space`: Today's Review rows. `source` is a proposer id or
 *   `judgment`; `space` takes a discovery card and a space-wide question's
 *   space tag by their payload, and any other card by its record's earliest
 *   live filing, as `reviewGroupsProgram` counts them. Either one leaves the duplicate lane out.
 */
export type InboxScope = {
  record: string | null
  source?: string | null
  space?: string | null
  /** The reader: their own Ask threads' cards gather under each thread. */
  viewer?: string | null
  /**
   * Whether a write-up's action items (`task` suggestions) are in it: Today
   * decides them under Tasks and the meeting under its write-up, so Review
   * leaves them out.
   */
  actionItems?: boolean
}

const ALL: InboxScope = { record: null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Whether Today's source or space filter narrows the queue. */
const filtered = (scope: InboxScope): boolean =>
  (scope.source ?? null) !== null || (scope.space ?? null) !== null

/** Cards whose record's earliest filing in a live space is `spaceId`. */
const firstFiledIn = (spaceId: string) => sql`${suggestion.entityId} in (
  select f.entity_id from (
    select distinct on (es.entity_id) es.entity_id, es.space_id
    from entity_space es
    join space s on s.entity_id = es.space_id
    join entity e on e.id = s.entity_id
    where s.archived_at is null and e.merged_into_id is null
    order by es.entity_id, es.created_at, es.space_id
  ) f
  where f.space_id = ${spaceId}::uuid
)`

const sourceIs = (source: string) =>
  source === JUDGMENT_REF
    ? ne(suggestion.proposedByType, 'integration')
    : and(
        eq(suggestion.proposedByType, 'integration'),
        eq(suggestion.proposedById, source),
      )

/**
 * A space tag a space-wide question asked (it carries an `origin`), or a
 * removal from a space: it stands under the space it names, not its
 * record's filing. The SQL half of `spaceAnswerOf`.
 */
const isSpaceAnswer = sql`((${suggestion.kind} = 'space_tag' and (${suggestion.payload} -> 'origin') is not null) or ${suggestion.kind} = 'space_untag')`

const spaceIs = (spaceId: string) =>
  or(
    and(
      or(inArray(suggestion.kind, [...DISCOVERY_KINDS]), isSpaceAnswer),
      sql`${suggestion.payload} ->> 'spaceId' = ${spaceId}`,
    ),
    and(
      notInArray(suggestion.kind, [...DISCOVERY_KINDS]),
      not(isSpaceAnswer),
      firstFiledIn(spaceId),
    ),
  )

const listDuplicateLane = Effect.fn('listDuplicateLane')(function* (
  scope: InboxScope,
): Effect.fn.Return<Array<DuplicateCandidateRow>, InboxReadFailed> {
  // A pair has no source and no space: a Today row never names one.
  if (filtered(scope)) return []
  const open = eq(duplicateCandidate.status, 'open')
  const rows = yield* query(() =>
    db
      .select()
      .from(duplicateCandidate)
      .where(
        scope.record === null
          ? open
          : and(
              open,
              or(
                eq(duplicateCandidate.entityA, scope.record),
                eq(duplicateCandidate.entityB, scope.record),
              ),
            ),
      )
      .orderBy(desc(duplicateCandidate.createdAt)),
  )
  // Both sides of every pair in one batched read, so the lane's cost does
  // not grow with the pairs open. A side that no longer exists fails the
  // lane, as a failed read.
  const sides = yield* entityContextsProgram(
    rows.flatMap((r) => [r.entityA, r.entityB]),
  ).pipe(
    Effect.catchTag('InboxRecordNotFound', (e) =>
      Effect.fail(inboxReadFailed(e)),
    ),
  )
  const sideOf = (id: string) => {
    const side = sides.get(id)
    if (!side) throw new Error('a read side went missing')
    return side
  }
  return yield* Effect.try({
    try: () =>
      rows.map((r): DuplicateCandidateRow => ({
        kind: 'duplicate_candidate',
        id: r.id,
        score: r.score,
        reason: r.reason,
        latestAt: r.createdAt.toISOString(),
        a: sideOf(r.entityA),
        b: sideOf(r.entityB),
      })),
    catch: inboxReadFailed,
  })
})

/**
 * The fields of an `attribute_patch` payload, against the live registry and
 * what the record holds now.
 */
function patchFields(
  payload: Json,
  registry: ReadonlyArray<{
    slug: string
    name: string
    type: string
    options: AttributeOptions
    isSystem: boolean
  }>,
  held: Record<string, Json>,
): Array<SuggestionField> | null {
  const envelope = jsonRecord(payload)
  const fields: Array<SuggestionField> = []
  for (const [slug, raw] of Object.entries(envelope)) {
    const def = registry.find((d) => d.slug === slug)
    const field = jsonRecord(raw)
    // A slug the registry no longer carries, or an envelope without a value,
    // is not a field this card can draw — the payload view says it instead.
    if (!def || !('value' in field)) return null
    fields.push({
      slug,
      name: def.name,
      type: def.type,
      options: def.options,
      isSystem: def.isSystem,
      value: field.value,
      current: held[slug] ?? null,
      confidence:
        typeof field.confidence === 'number' ? field.confidence : null,
    })
  }
  return fields.length > 0 ? fields : null
}

/** File an answer under its group in a space's head, opening the group. */
function addAnswer(
  row: SpaceAnswersRow,
  key: SpaceAnswerGroupKey,
  entry: SpaceAnswerEntry,
): void {
  const group = row.groups.find((g) => g.key === key)
  if (group) group.entries.push(entry)
  else
    row.groups.push({
      key,
      label: SPACE_ANSWER_LABELS[key],
      entries: [entry],
    })
}

const listSuggestionLane = Effect.fn('listSuggestionLane')(function* (
  scope: InboxScope,
): Effect.fn.Return<
  Array<
    SuggestionRow | ColumnRunRow | DiscoveryRow | AskCardsRow | SpaceAnswersRow
  >,
  InboxReadFailed
> {
  const isOpen = eq(suggestion.status, 'open')
  const source = scope.source ?? null
  const spaceId = scope.space ?? null
  const open = yield* query(() =>
    db
      .select()
      .from(suggestion)
      .where(
        and(
          isOpen,
          // Across the queue, an archived record's cards wait on its page.
          scope.record === null
            ? sql`not exists (select 1 from entity ae where ae.id = ${suggestion.entityId} and ae.archived_at is not null)`
            : or(
                eq(suggestion.entityId, scope.record),
                and(
                  inArray(suggestion.kind, [...DISCOVERY_KINDS]),
                  sql`${suggestion.payload} ->> 'spaceId' = ${scope.record}`,
                ),
              ),
          source === null ? undefined : sourceIs(source),
          spaceId === null ? undefined : spaceIs(spaceId),
          scope.actionItems === false ? ne(suggestion.kind, 'task') : undefined,
          visibleToViewer(scope.viewer ?? null),
        ),
      )
      .orderBy(desc(suggestion.createdAt), desc(suggestion.id)),
  )
  if (open.length === 0) return []

  // A discovery card groups under its space, not the record it may name;
  // an `add_record` names none.
  const anchorOf = (s: (typeof open)[number]): string | null =>
    isDiscoveryKind(s.kind) ? discoverySpaceOf(s.payload) : s.entityId
  const entityIds = [
    ...new Set(
      open.flatMap((s) => {
        const anchor = anchorOf(s)
        return anchor === null ? [] : [anchor]
      }),
    ),
  ]
  const heads = yield* query(() =>
    db
      .select({
        id: entity.id,
        name: entity.canonicalName,
        kind: entity.kind,
        objectId: entity.objectId,
        objectSlug: objectDef.slug,
        objectSingular: objectDef.singular,
        values: entity.values,
      })
      .from(entity)
      .leftJoin(objectDef, eq(objectDef.id, entity.objectId))
      .where(inArray(entity.id, entityIds)),
  )
  // A head's kind is a record's, or the memory card's own.
  type Head = Omit<(typeof heads)[number], 'kind'> & { kind: string }
  const headOf = new Map<string, Head>(heads.map((h) => [h.id, h]))
  // The fund's and a person's offered memory sit on no record: one card
  // headed `Memory` holds them, with no page to link and no Accept all.
  const memoryHead: Head = {
    id: MEMORY_CARD,
    name: 'Memory',
    kind: MEMORY_CARD,
    objectId: null,
    objectSlug: null,
    objectSingular: null,
    values: {},
  }
  // Proposed spaces and splits sit on no record either: one card headed
  // `New spaces`.
  const newSpaceHead: Head = {
    ...memoryHead,
    id: NEW_SPACE_CARD,
    name: 'New spaces',
    kind: NEW_SPACE_CARD,
  }
  // A document is the anchor of a captured page's read; its
  // address is what the card's heading links.
  const docIds = heads.filter((h) => h.kind === 'document').map((h) => h.id)
  const pageUrl = new Map(
    docIds.length === 0
      ? []
      : (yield* query(() =>
          db
            .select({ id: document.entityId, url: document.url })
            .from(document)
            .where(inArray(document.entityId, docIds)),
        )).map((d) => [d.id, d.url]),
  )

  // One registry per object, not per record: a card draws its patch's
  // values through the attribute definitions the record's object carries.
  const registries = new Map<
    string,
    Awaited<ReturnType<typeof getRegistryByObjectId>>
  >()
  const registryOf = (head: Head, pageObjectId: string | null) =>
    query(async () => {
      const core = toObjectKind(head.kind)
      // A captured page's patch reads through the object it was read as.
      const objectId =
        pageObjectId ??
        head.objectId ??
        (core === null ? null : await objectIdForKindAsync(core))
      if (objectId === null) return []
      const hit = registries.get(objectId)
      if (hit) return hit
      const reg = await getRegistryByObjectId(objectId)
      registries.set(objectId, reg)
      return reg
    })

  // Every ref on the lane in one resolve — one query per ref kind, not per
  // ref — then handed back to each suggestion by position.
  const resolved = yield* resolveRefsProgram(open.flatMap((s) => s.refs)).pipe(
    Effect.mapError((e) => inboxReadFailed(e)),
  )
  const citationsOf = new Map<string, Array<SuggestionCitation>>()
  let at = 0
  for (const s of open)
    citationsOf.set(s.id, resolved.slice(at, (at += s.refs.length)))

  // An MCP proposal carries its API token's id as the integration
  // actor's id — the token's name is what the card labels it with.
  const tokenIds = [
    ...new Set(
      open.flatMap((s) =>
        s.proposedByType === 'integration' &&
        s.proposedById !== null &&
        UUID.test(s.proposedById)
          ? [s.proposedById]
          : [],
      ),
    ),
  ]
  const tokenName = new Map(
    tokenIds.length === 0
      ? []
      : (yield* query(() =>
          db
            .select({ id: apiToken.id, name: apiToken.name })
            .from(apiToken)
            .where(inArray(apiToken.id, tokenIds)),
        )).map((t) => [t.id, t.name]),
  )
  // A card names the plugin that proposed it; a discovery group's head
  // names every plugin that found its cards.
  const integrationIds = [
    ...new Set(
      open.flatMap((s) =>
        s.proposedByType === 'integration' &&
        s.proposedById !== null &&
        UUID.test(s.proposedById)
          ? [s.proposedById]
          : [],
      ),
    ),
  ]
  const integrationName = new Map(
    integrationIds.length === 0
      ? []
      : (yield* query(() =>
          db
            .select({
              id: integration.id,
              capabilityId: integration.capabilityId,
              manifest: integration.manifest,
            })
            .from(integration)
            .where(inArray(integration.id, integrationIds)),
        )).map((i) => [
          i.id,
          jsonString(jsonRecord(i.manifest).name) ?? i.capabilityId,
        ]),
  )
  // A space-wide question's answer stands under the space it names.
  const answerSpaceOf = (s: (typeof open)[number]): string | null =>
    spaceAnswerOf(s)?.spaceId ?? null
  const headSpaceIds = [
    ...new Set(
      open.flatMap((s) => {
        const id = isDiscoveryKind(s.kind)
          ? discoverySpaceOf(s.payload)
          : answerSpaceOf(s)
        return id === null ? [] : [id]
      }),
    ),
  ]
  const spacePath = new Map(
    headSpaceIds.length === 0
      ? []
      : (yield* query(() =>
          db.execute<{ id: string; path: string }>(sql`
            select s.entity_id as id,
              string_agg(e.canonical_name, ' / ' order by nlevel(a.path)) as path
            from space s
            join space a on a.path @> s.path
            join entity e on e.id = a.entity_id
            where s.entity_id in (${sql.join(
              headSpaceIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})
            group by s.entity_id
          `),
        )).rows.map((r) => [r.id, r.path]),
  )

  // An import's head reads its file's name; a gone batch reads as an import.
  const batchIds = [
    ...new Set(
      open.flatMap((s) => {
        const asked = spaceAnswerOf(s)?.asked
        return asked?.kind === 'import' ? [asked.batchId] : []
      }),
    ),
  ]
  const fileName = new Map(
    batchIds.length === 0
      ? []
      : (yield* query(() =>
          db
            .select({ id: importBatch.id, filename: importBatch.filename })
            .from(importBatch)
            .where(inArray(importBatch.id, batchIds)),
        )).map((b) => [b.id, b.filename]),
  )

  const sourceOf = (s: (typeof open)[number]): string | null =>
    s.proposedByType !== 'integration' || s.proposedById === null
      ? null
      : (integrationName.get(s.proposedById) ??
        tokenName.get(s.proposedById) ??
        null)

  const originOf = (s: (typeof open)[number]): SuggestionOrigin => {
    if (s.proposedByType !== 'integration') return { via: 'app' }
    const token =
      s.proposedById === null ? undefined : tokenName.get(s.proposedById)
    return token === undefined ? { via: 'integration' } : { via: 'mcp', token }
  }

  // A column run's suggestions gather under the run. The runs are
  // read once for the lane; a run that is not a column run (a per-cell
  // press, a deck read) leaves its suggestions on their record's card.
  const runIds = [
    ...new Set(open.flatMap((s) => (s.runId === null ? [] : [s.runId]))),
  ]
  const runs =
    runIds.length === 0
      ? []
      : yield* query(() =>
          db
            .select({
              id: aiRun.id,
              task: aiRun.task,
              status: aiRun.status,
              error: aiRun.error,
              rowsRun: sql<number>`jsonb_array_length(${aiRun.steps})::int`,
              startedAt: aiRun.startedAt,
              author: user.name,
            })
            .from(aiRun)
            .leftJoin(
              user,
              and(
                eq(aiRun.startedByType, 'user'),
                eq(user.id, aiRun.startedById),
              ),
            )
            .where(inArray(aiRun.id, runIds)),
        )
  const columnRuns = new Map<string, ColumnRunSummary>(
    runs
      .filter((r) => isColumnRunTask(r.task))
      .map((r) => [r.id, { ...r, startedAt: r.startedAt.toISOString() }]),
  )
  // A capture read's run names the object its page was read as.
  const pageSlugOf = new Map(
    runs.flatMap((r) => {
      const slug = captureReadSlug(r.task)
      return slug === null ? [] : [[r.id, slug] as const]
    }),
  )
  const pageSlugs = [...new Set(pageSlugOf.values())]
  const objectIdOfSlug = new Map(
    pageSlugs.length === 0
      ? []
      : (yield* query(() =>
          db
            .select({ id: objectDef.id, slug: objectDef.slug })
            .from(objectDef)
            .where(inArray(objectDef.slug, pageSlugs)),
        )).map((o) => [o.slug, o.id]),
  )
  const pageObjectOf = (s: (typeof open)[number]): string | null => {
    const slug = s.runId === null ? undefined : pageSlugOf.get(s.runId)
    return slug === undefined ? null : (objectIdOfSlug.get(slug) ?? null)
  }
  const groups = new Map<string, Map<string, SuggestionRow>>()

  // An Ask card names its suggestion from the answer's calls; only the
  // thread's author is shown the thread.
  const viewer = scope.viewer ?? null
  const askTurns =
    viewer === null || runIds.length === 0
      ? []
      : yield* query(() =>
          db
            .select({
              threadId: askThread.id,
              title: askThread.title,
              calls: askTurn.calls,
            })
            .from(askTurn)
            .innerJoin(askThread, eq(askThread.id, askTurn.threadId))
            .where(
              and(
                inArray(askTurn.aiRunId, runIds),
                eq(askThread.userId, viewer),
              ),
            ),
        )
  const threadOfCard = new Map<string, { id: string; title: string }>()
  for (const t of askTurns)
    for (const c of t.calls)
      if (c.card !== undefined)
        threadOfCard.set(c.card.suggestionId, {
          id: t.threadId,
          title: t.title,
        })
  const askGroups = new Map<string, Map<string, SuggestionRow>>()

  // `open` is newest first, so the first member seen for a record is its
  // newest and Map insertion order is already the queue's order.
  const cards = new Map<string, SuggestionRow>()
  const discoveries = new Map<string, DiscoveryRow>()
  const answers = new Map<string, SpaceAnswersRow>()
  for (const s of open) {
    const anchor = anchorOf(s)
    const head =
      anchor === null
        ? s.kind === 'guidance_line'
          ? memoryHead
          : s.kind === 'space_propose' || s.kind === 'space_split'
            ? newSpaceHead
            : undefined
        : headOf.get(anchor)
    if (!head) continue
    if (isDiscoveryKind(s.kind)) {
      const item: SuggestionItem = {
        id: s.id,
        kind: s.kind,
        payload: s.payload,
        rationale: s.rationale,
        citations: citationsOf.get(s.id) ?? [],
        fields: null,
        origin: originOf(s),
        source: sourceOf(s),
        createdAt: s.createdAt.toISOString(),
        runId: s.runId,
      }
      const via =
        s.proposedById === null
          ? undefined
          : integrationName.get(s.proposedById)
      const group = discoveries.get(head.id)
      if (group) {
        group.suggestions.push(item)
        if (via !== undefined && !group.via.includes(via)) group.via.push(via)
      } else
        discoveries.set(head.id, {
          kind: 'discovery',
          id: head.id,
          space: {
            id: head.id,
            name: head.name,
            path: spacePath.get(head.id) ?? head.name,
          },
          via: via === undefined ? [] : [via],
          suggestions: [item],
          latestAt: item.createdAt,
        })
      continue
    }
    const answer = spaceAnswerOf(s)
    if (answer !== null) {
      const answerSpace = answer.spaceId
      const item: SuggestionItem = {
        id: s.id,
        kind: s.kind,
        payload: s.payload,
        rationale: s.rationale,
        citations: citationsOf.get(s.id) ?? [],
        fields: null,
        origin: originOf(s),
        source: sourceOf(s),
        createdAt: s.createdAt.toISOString(),
        runId: s.runId,
      }
      const entry: SpaceAnswerEntry = {
        record: {
          id: head.id,
          name: head.name,
          kind: head.kind,
          objectSlug: head.objectSlug,
          objectSingular: head.objectSingular,
        },
        item,
      }
      const path = spacePath.get(answerSpace) ?? 'A space'
      const headId =
        answer.asked.kind === 'import'
          ? `import:${answer.asked.batchId}:${answerSpace}`
          : `recheck:${answerSpace}`
      const row: SpaceAnswersRow = answers.get(headId) ?? {
        kind: 'space_answers',
        id: headId,
        space: {
          id: answerSpace,
          name: path.split(' / ').at(-1) ?? path,
          path,
        },
        origin:
          answer.asked.kind === 'import'
            ? (fileName.get(answer.asked.batchId) ?? 'An import')
            : RECHECK_ORIGIN,
        groups: [],
        latestAt: item.createdAt,
      }
      answers.set(headId, row)
      addAnswer(row, answer.group, entry)
      continue
    }
    const pageObjectId = head.kind === 'document' ? pageObjectOf(s) : null
    const registry = yield* registryOf(head, pageObjectId)
    const item: SuggestionItem = {
      id: s.id,
      kind: s.kind,
      payload: s.payload,
      rationale: s.rationale,
      citations: citationsOf.get(s.id) ?? [],
      fields:
        s.kind === 'attribute_patch'
          ? patchFields(s.payload, registry, jsonRecord(head.values))
          : null,
      origin: originOf(s),
      source: sourceOf(s),
      createdAt: s.createdAt.toISOString(),
      runId: s.runId,
    }
    const inRun = s.runId !== null && columnRuns.has(s.runId) ? s.runId : null
    const inThread = threadOfCard.get(s.id)
    let into = cards
    if (inThread !== undefined) {
      const group =
        askGroups.get(inThread.id) ?? new Map<string, SuggestionRow>()
      askGroups.set(inThread.id, group)
      into = group
    } else if (inRun !== null) {
      const group = groups.get(inRun) ?? new Map<string, SuggestionRow>()
      groups.set(inRun, group)
      into = group
    }
    const page: CapturedPage | null =
      pageObjectId === null
        ? null
        : { title: head.name, url: pageUrl.get(head.id) ?? null }
    const card = into.get(head.id)
    if (card) {
      card.suggestions.push(item)
      card.page ??= page
    } else
      into.set(head.id, {
        kind: 'suggestion',
        id: head.id,
        record: {
          id: head.id,
          name: head.name,
          kind: head.kind,
          objectSlug: head.objectSlug,
          objectSingular: head.objectSingular,
        },
        page,
        suggestions: [item],
        latestAt: item.createdAt,
      })
  }
  const runRows = [...groups].flatMap(([runId, group]): Array<ColumnRunRow> => {
    const run = columnRuns.get(runId)
    const members = [...group.values()]
    const newest = members.at(0)
    if (run === undefined || newest === undefined) return []
    // The run proposed one attribute; any member with a value names it.
    const attributeSlug =
      members
        .flatMap((c) => c.suggestions)
        .flatMap((i) => (i.kind === 'attribute_patch' ? (i.fields ?? []) : []))
        .at(0)?.slug ?? null
    return [
      {
        kind: 'column_run',
        id: runId,
        run,
        attributeSlug,
        cards: members,
        latestAt: newest.latestAt,
      },
    ]
  })
  const titleOf = new Map(
    [...threadOfCard.values()].map((t) => [t.id, t.title]),
  )
  const askRows = [...askGroups].flatMap(
    ([threadId, group]): Array<AskCardsRow> => {
      const members = [...group.values()]
      const newest = members.at(0)
      return newest === undefined
        ? []
        : [
            {
              kind: 'ask_cards',
              id: threadId,
              title: titleOf.get(threadId) ?? '',
              cards: members,
              latestAt: newest.latestAt,
            },
          ]
    },
  )
  for (const row of answers.values())
    row.groups.sort(
      (a, b) => GROUP_ORDER.indexOf(a.key) - GROUP_ORDER.indexOf(b.key),
    )
  return [
    ...cards.values(),
    ...runRows,
    ...discoveries.values(),
    ...askRows,
    ...answers.values(),
  ]
})

/**
 * The whole queue, newest first by each card's most recent member — a
 * suggestion card by its newest suggestion, a pair by when it was proposed.
 * ISO instants compare lexically. A `record` scope narrows both lanes to
 * that one entity; omitted, it is the whole queue.
 */
export const listInboxProgram = Effect.fn('listInboxProgram')(function* (
  scope: InboxScope = ALL,
): Effect.fn.Return<Array<InboxRow>, InboxReadFailed> {
  const [pairs, suggestions] = yield* Effect.all([
    listDuplicateLane(scope),
    listSuggestionLane(scope),
  ])
  const rows: Array<InboxRow> = [...suggestions, ...pairs]
  // Newest first; a tie falls to the id, so the order holds call to call.
  return rows.sort((x, y) =>
    x.latestAt !== y.latestAt
      ? x.latestAt < y.latestAt
        ? 1
        : -1
      : x.id === y.id
        ? 0
        : x.id < y.id
          ? -1
          : 1,
  )
})

/**
 * The open sweep pairs `entityId` is either side of, read from its side —
 * the record notices band's "Possibly the same as" lines. The duplicate
 * lane's own query, so the band and Review never disagree.
 */
export const recordDuplicatesProgram = Effect.fn('recordDuplicatesProgram')(
  function* (
    entityId: string,
  ): Effect.fn.Return<Array<RecordDuplicate>, InboxReadFailed> {
    const pairs = yield* listDuplicateLane({ record: entityId })
    return pairs.map((pair) => duplicateOf(pair, entityId))
  },
)

/** The record the inbox is scoped to, named for the header's chip. */
export type InboxScopeRecord = { id: string; name: string }

/**
 * The scoped record's name, read once for the header — the rows cannot be
 * trusted to carry it, since a record whose last suggestion was just
 * accepted still scopes an empty queue. Null for an id that is not a record.
 */
export const inboxScopeRecordProgram = Effect.fn('inboxScopeRecordProgram')(
  function* (
    id: string,
  ): Effect.fn.Return<InboxScopeRecord | null, InboxReadFailed> {
    const row = yield* query(() =>
      db
        .select({ id: entity.id, name: entity.canonicalName })
        .from(entity)
        .where(eq(entity.id, id))
        .limit(1),
    )
    return row.at(0) ?? null
  },
)

/** Today's filter in words, for the header's chip; null for a name nothing answers. */
export type InboxFilterLabels = { source: string | null; space: string | null }

/** The names of a `source` and a `space` filter: the proposer and the space's path. */
export const inboxFilterLabelsProgram = Effect.fn('inboxFilterLabelsProgram')(
  function* (
    source: string | null,
    spaceId: string | null,
  ): Effect.fn.Return<InboxFilterLabels, InboxReadFailed> {
    const sourceName =
      source === null
        ? null
        : source === JUDGMENT_REF
          ? JUDGMENT
          : !UUID.test(source)
            ? null
            : yield* query(async () => {
                const plugin = (
                  await db
                    .select({
                      capabilityId: integration.capabilityId,
                      manifest: integration.manifest,
                    })
                    .from(integration)
                    .where(eq(integration.id, source))
                ).at(0)
                if (plugin !== undefined)
                  return (
                    jsonString(jsonRecord(plugin.manifest).name) ??
                    plugin.capabilityId
                  )
                const token = (
                  await db
                    .select({ name: apiToken.name })
                    .from(apiToken)
                    .where(eq(apiToken.id, source))
                ).at(0)
                return token?.name ?? null
              })
    const spaceName =
      spaceId === null
        ? null
        : yield* query(async () => {
            const res = await db.execute<{ path: string | null }>(sql`
              select string_agg(e.canonical_name, ' / ' order by nlevel(a.path)) as path
              from space s
              join space a on a.path @> s.path
              join entity e on e.id = a.entity_id
              where s.entity_id = ${spaceId}::uuid
            `)
            return res.rows.at(0)?.path ?? null
          })
    return { source: sourceName, space: spaceName }
  },
)

/** How many waiting suggestions a record's rail lists by title. */
const WAITING_LISTED = 5

/** One open suggestion on a record, by the title its rail row reads. */
export type WaitingSuggestion = {
  id: string
  kind: SuggestionKind
  title: string
}

/**
 * The record rail's Waiting group: how many suggestions are open on one
 * record, and the newest few by title (`Founders from Apollo +3`), in two
 * queries a record page's loader makes once. Only `open` counts: a rejected
 * suggestion never comes back, as a dismissed pair never does. Accept and
 * reject stay in Review; the rail only points there.
 */
export const listOpenSuggestionTitlesProgram = Effect.fn(
  'listOpenSuggestionTitlesProgram',
)(function* (
  entityId: string,
  /** The reader: another person's offered memory is not counted for them. */
  viewer: string | null,
): Effect.fn.Return<
  { count: number; items: Array<WaitingSuggestion> },
  InboxReadFailed
> {
  const open = and(
    eq(suggestion.entityId, entityId),
    eq(suggestion.status, 'open'),
    visibleToViewer(viewer),
  )
  const total =
    (yield* query(() =>
      db.select({ n: count() }).from(suggestion).where(open),
    )).at(0)?.n ?? 0
  if (total === 0) return { count: 0, items: [] }
  const rows = yield* query(() =>
    db
      .select({
        id: suggestion.id,
        kind: suggestion.kind,
        payload: suggestion.payload,
        proposedByType: suggestion.proposedByType,
        proposedById: suggestion.proposedById,
      })
      .from(suggestion)
      .where(open)
      .orderBy(desc(suggestion.createdAt))
      .limit(WAITING_LISTED),
  )

  // A patch names its first attribute, read off the record's own object.
  const slugs = [
    ...new Set(
      rows.flatMap((r) =>
        r.kind === 'attribute_patch' ? Object.keys(jsonRecord(r.payload)) : [],
      ),
    ),
  ]
  const names =
    slugs.length === 0
      ? new Map<string, string>()
      : yield* query(async () => {
          const head = (
            await db
              .select({ kind: entity.kind, objectId: entity.objectId })
              .from(entity)
              .where(eq(entity.id, entityId))
          ).at(0)
          const core = head === undefined ? null : toObjectKind(head.kind)
          const objectId =
            head?.objectId ??
            (core === null ? null : await objectIdForKindAsync(core))
          if (objectId === null) return new Map<string, string>()
          const defs = await db
            .select({ slug: attribute.slug, name: attribute.name })
            .from(attribute)
            .where(
              and(
                eq(attribute.objectId, objectId),
                inArray(attribute.slug, slugs),
              ),
            )
          return new Map(defs.map((d) => [d.slug, d.name]))
        })

  // An integration's proposal says where it came from: `from Apollo`.
  const integrationIds = [
    ...new Set(
      rows.flatMap((r) =>
        r.proposedByType === 'integration' &&
        r.proposedById !== null &&
        UUID.test(r.proposedById)
          ? [r.proposedById]
          : [],
      ),
    ),
  ]
  const sources = new Map(
    integrationIds.length === 0
      ? []
      : (yield* query(() =>
          db
            .select({
              id: integration.id,
              capabilityId: integration.capabilityId,
              manifest: integration.manifest,
            })
            .from(integration)
            .where(inArray(integration.id, integrationIds)),
        )).map((i) => [
          i.id,
          jsonString(jsonRecord(i.manifest).name) ?? i.capabilityId,
        ]),
  )

  return {
    count: total,
    items: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      title: waitingTitle(
        {
          kind: r.kind,
          payload: r.payload,
          source:
            r.proposedById === null
              ? null
              : (sources.get(r.proposedById) ?? null),
        },
        (slug) => names.get(slug) ?? slug,
      ),
    })),
  }
})
