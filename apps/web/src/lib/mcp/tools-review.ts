import { Effect } from 'effect'
import { and, desc, eq, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { attribute, entity, objectDef, suggestion } from '@spaces/db/schema'
import {
  McpToolQueryFailed,
  resolveEntityRefProgram,
} from '@spaces/core/writes/read/record'
import type { McpToolRefused } from '@spaces/core/writes/read/record'
import type { SuggestionKind } from '@spaces/core/writes/suggestions/propose'
import { listInboxProgram } from '#/lib/inbox/queue'
import type { InboxKind, InboxRow } from '#/lib/inbox/queue'
import { memoryOfferLines } from '#/lib/inbox/memory-offer'
import { onNoRecord } from '#/lib/inbox/new-space'
import { waitingTitle } from '#/lib/inbox/waiting-title'
import {
  actorNamesProgram,
  joinWords,
  namedRecordsProgram,
  objectOfEntitySql,
} from './tools-changes'
import type { NamedRecord } from './tools-changes'
import { resolveSpaceProgram } from './tools-read'
import type { ToolCaller } from './registry'
import { pageMore, pageWindow } from './paging'
import type { PageInput, PageMore } from './paging'

/**
 * `list_review` and `list_proposals`: what waits in Review for the token's
 * owner, read through the Review queue's own program, and what this caller
 * has proposed and what became of it. A sensitive record is named; what is
 * proposed for it is withheld.
 */

type Reader = { id: string }

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new McpToolQueryFailed({ cause }),
  })

/**
 * At most this many cards or proposals per answer, and the default page;
 * `total` counts them all.
 */
export const REVIEW_MAX = 50

/** What is proposed for a sensitive record, in place of the proposal. */
const withheld = (name: string) =>
  `A proposal on ${name}; ${name} is sensitive, so what is proposed is withheld`

/**
 * Each record's attribute names by slug, read off its object's registry, so
 * a patch reads `Sector +2`, not its slugs.
 */
const attributeNamesProgram = Effect.fn('attributeNamesProgram')(function* (
  entityIds: ReadonlyArray<string>,
) {
  const ids = [...new Set(entityIds)]
  if (ids.length === 0) return new Map<string, Map<string, string>>()
  const rows = yield* query(async () => {
    const res = await db.execute<{
      entity_id: string
      slug: string
      name: string
    }>(sql`
      select e.id as entity_id, a.slug, a.name
      from ${entity} e
      join ${objectDef} od on ${objectOfEntitySql(sql`e`, sql`od`)}
      join ${attribute} a on a.object_id = od.id
      where e.id in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
    `)
    return res.rows
  })
  const names = new Map<string, Map<string, string>>()
  for (const r of rows)
    names.set(
      r.entity_id,
      (names.get(r.entity_id) ?? new Map<string, string>()).set(r.slug, r.name),
    )
  return names
})

// ---------------------------------------------------------------------------
// list_review

export type ListReviewInput = PageInput & {
  readonly record?: string | undefined
  readonly space?: string | undefined
}

export type ReviewCard = {
  kind: InboxKind
  /** The record or space the card is about; null for a card on several. */
  record: NamedRecord | null
  /** Another record the line names: the other side of a possible duplicate. */
  others: Array<NamedRecord>
  /** What is proposed, in one line. */
  proposed: string
  /** When its newest member was proposed. */
  at: string
  /** Who or what proposed it. */
  by: string
}

export type ListReviewAnswer = PageMore & {
  total: number
  byKind: Partial<Record<InboxKind, number>>
  cards: Array<ReviewCard>
}

/** A card before its records are named. */
type CardDraft = {
  kind: InboxKind
  record: string | null
  others: Array<string>
  line: string
  at: string
  by: string
}

const plural = (n: number, one: string, many: string) =>
  `${String(n)} ${n === 1 ? one : many}`

function draftOf(row: InboxRow): CardDraft {
  const base = { kind: row.kind, at: row.latestAt, others: [] }
  switch (row.kind) {
    case 'suggestion': {
      const newest = row.suggestions.at(0)
      const names = new Map(
        (newest?.fields ?? []).map((f) => [f.slug, f.name] as const),
      )
      const title =
        newest === undefined
          ? 'Proposal'
          : waitingTitle(
              {
                kind: newest.kind,
                payload: newest.payload,
                source: newest.source,
              },
              (slug) => names.get(slug) ?? slug,
            )
      const more = row.suggestions.length - 1
      return {
        ...base,
        record: onNoRecord(row.record.id) ? null : row.record.id,
        line: more > 0 ? `${title} and ${String(more)} more` : title,
        by: newest?.source ?? 'Spaces',
      }
    }
    case 'duplicate_candidate':
      return {
        ...base,
        record: row.a.id,
        others: [row.b.id],
        line: `Possibly the same record as ${row.b.name}`,
        by: 'The duplicate sweep',
      }
    case 'column_run':
      return {
        ...base,
        record: null,
        line: `${row.run.task}: values for ${plural(row.cards.length, 'record', 'records')}`,
        by: row.run.author ?? 'A column run',
      }
    case 'discovery':
      return {
        ...base,
        record: row.space.id,
        line: `${plural(row.suggestions.length, 'company', 'companies')} proposed for ${row.space.path}`,
        by: joinWords(row.via) || 'Spaces',
      }
    case 'ask_cards':
      return {
        ...base,
        record: null,
        line: `${plural(row.cards.length, 'action card', 'action cards')} from the Ask thread “${row.title}”`,
        by: 'Ask',
      }
    case 'space_answers':
      return {
        ...base,
        record: row.space.id,
        line: `${row.origin} for ${row.space.path}: ${row.groups
          .map((g) => `${String(g.entries.length)} ${g.label.toLowerCase()}`)
          .join(', ')}`,
        by: row.origin,
      }
  }
}

/**
 * `list_review`: the owner's Review queue, read through `listInboxProgram`
 * with the page's own scope, so the cards, their order and their count are
 * the page's; a page is a slice of them. `record` and `space` are the
 * page's filters.
 */
export const listReviewProgram = Effect.fn('listReviewProgram')(function* (
  reader: Reader,
  input: ListReviewInput,
): Effect.fn.Return<ListReviewAnswer, McpToolRefused | McpToolQueryFailed> {
  const record =
    input.record === undefined
      ? null
      : yield* resolveEntityRefProgram(reader, input.record)
  const space =
    input.space === undefined
      ? null
      : (yield* resolveSpaceProgram(input.space)).id
  const rows = yield* listInboxProgram({
    record,
    space,
    viewer: reader.id,
    actionItems: false,
  }).pipe(Effect.mapError((cause) => new McpToolQueryFailed({ cause })))
  const byKind: Partial<Record<InboxKind, number>> = {}
  for (const r of rows) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1
  const page = pageWindow(input, REVIEW_MAX)
  const drafts = rows.slice(page.offset, page.offset + page.limit).map(draftOf)
  const named = yield* namedRecordsProgram(
    drafts.flatMap((d) => [
      ...(d.record === null ? [] : [d.record]),
      ...d.others,
    ]),
  )
  return {
    total: rows.length,
    ...pageMore(page.offset, drafts.length, rows.length),
    byKind,
    cards: drafts.map((d) => {
      const head = d.record === null ? null : (named.get(d.record) ?? null)
      const others = d.others.flatMap((id) => {
        const r = named.get(id)
        return r === undefined ? [] : [r]
      })
      const hidden = [head, ...others].some((r) => r?.sensitive === true)
      return {
        kind: d.kind,
        record: head,
        others,
        proposed: hidden ? withheld(head?.name ?? 'a record') : d.line,
        at: d.at,
        by: d.by,
      }
    }),
  }
})

// ---------------------------------------------------------------------------
// list_proposals

/** The `ai_run.task` an Ask turn opens its run under. */
const ASK_TASK = 'Ask'

/** The statuses a proposal can have, as `list_proposals` filters them. */
export const PROPOSAL_STATUSES = ['open', 'accepted', 'rejected'] as const
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number]

export type ListProposalsInput = PageInput & {
  readonly status?: ProposalStatus | undefined
}

export type Proposal = {
  id: string
  kind: SuggestionKind
  proposed: string
  /** The record it is about; null for one with no record yet. */
  record: NamedRecord | null
  status: ProposalStatus
  at: string
  /** Who accepted or rejected it, by name; null while it is open. */
  decidedBy: string | null
  decidedAt: string | null
}

export type ListProposalsAnswer = PageMore & {
  total: number
  proposals: Array<Proposal>
}

/**
 * `list_proposals`: what this caller proposed, newest first with the id
 * last, a page of at most `REVIEW_MAX`. A token's are the suggestions labelled with its id, never
 * another token's of the same owner; Ask's are the asker's own made in an
 * Ask turn.
 */
export const listProposalsProgram = Effect.fn('listProposalsProgram')(
  function* (
    reader: Reader,
    /** Whose proposals: one API token's, or the asker's own through Ask. */
    proposer: ToolCaller['proposer'],
    input: ListProposalsInput,
  ): Effect.fn.Return<ListProposalsAnswer, McpToolQueryFailed> {
    const mine =
      proposer.kind === 'token'
        ? and(
            eq(suggestion.proposedByType, 'integration'),
            eq(suggestion.proposedById, proposer.tokenId),
          )
        : and(
            eq(suggestion.proposedByType, 'user'),
            eq(suggestion.proposedById, reader.id),
            sql`${suggestion.runId} in (select r.id from ai_run r where r.task = ${ASK_TASK})`,
          )
    const page = pageWindow(input, REVIEW_MAX)
    const where = and(
      mine,
      input.status === undefined
        ? undefined
        : eq(suggestion.status, input.status),
    )
    const rows = yield* query(() =>
      db
        .select({
          id: suggestion.id,
          kind: suggestion.kind,
          payload: suggestion.payload,
          entityId: suggestion.entityId,
          status: suggestion.status,
          decidedBy: suggestion.decidedBy,
          decidedAt: suggestion.decidedAt,
          createdAt: suggestion.createdAt,
          total: sql<number>`(count(*) over ())::int`,
        })
        .from(suggestion)
        .where(where)
        .orderBy(desc(suggestion.createdAt), desc(suggestion.id))
        .limit(page.limit)
        .offset(page.offset),
    )
    // A page past the end carries no total, so it is counted on its own.
    const total =
      rows.at(0)?.total ??
      (page.offset === 0
        ? 0
        : ((yield* query(() =>
            db
              .select({ n: sql<number>`count(*)::int` })
              .from(suggestion)
              .where(where),
          )).at(0)?.n ?? 0))
    const entityIds = rows.flatMap((r) =>
      r.entityId === null ? [] : [r.entityId],
    )
    const [named, attributeNames, actors] = yield* Effect.all([
      namedRecordsProgram(entityIds),
      attributeNamesProgram(
        rows.flatMap((r) =>
          r.kind === 'attribute_patch' && r.entityId !== null
            ? [r.entityId]
            : [],
        ),
      ),
      actorNamesProgram(),
    ])
    return {
      total,
      ...pageMore(page.offset, rows.length, total),
      proposals: rows.map((r) => {
        const record =
          r.entityId === null ? null : (named.get(r.entityId) ?? null)
        const names =
          r.entityId === null ? undefined : attributeNames.get(r.entityId)
        return {
          id: r.id,
          kind: r.kind,
          proposed:
            record?.sensitive === true
              ? withheld(record.name)
              : // An offered memory sits on no record, so its line is
                // the sentence and who it is for.
                ((r.kind === 'guidance_line'
                  ? memoryOfferLines(r.payload)?.join(' · ')
                  : undefined) ??
                waitingTitle(
                  { kind: r.kind, payload: r.payload, source: null },
                  (slug) => names?.get(slug) ?? slug,
                )),
          record,
          status: r.status,
          at: r.createdAt.toISOString(),
          decidedBy:
            r.decidedBy === null
              ? null
              : (actors.users.get(r.decidedBy) ?? null),
          decidedAt: r.decidedAt?.toISOString() ?? null,
        }
      }),
    }
  },
)
