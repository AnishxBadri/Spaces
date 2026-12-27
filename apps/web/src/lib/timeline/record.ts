import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  like,
  lte,
  sql,
} from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { condenseBursts } from '@spaces/core/timeline/bursts'
import { db } from '@spaces/db'
import { user } from '@spaces/db/schema/auth'
import { normalizeEmail } from '@spaces/sdk/identity'
import {
  accountConnection,
  apiToken,
  attributeEvent,
  document,
  entity,
  entityAlias,
  integration,
  interaction,
  interactionDocument,
  interactionEntity,
  note,
  space,
} from '@spaces/db/schema'
import type { InteractionMeta } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { investment } from '@spaces/db/schema/portfolio'
import { jsonRecord, jsonString, jsonStrings } from '@spaces/core/json'
import { sinceRemoved } from '@spaces/core/plugins/registry'
import { canRead } from '@spaces/core/read-policy'
import { clean, emailListing } from '@spaces/core/interactions/email-listing'
import {
  canReadDocumentSql,
  noteWidenedSql,
} from '@spaces/core/writes/read/can-read-sql'
import type { Json } from '@spaces/core/json'
import { resolveRefsProgram } from '@spaces/core/writes/context/names'
import { interactionHolders } from '#/lib/interactions/holders'
import type { ResolvedRef } from '@spaces/core/writes/context/names'

/** How many interactions still ahead a record's timeline reads, the next ones. */
const AHEAD_LIMIT = 25

/** How many History rows (everything but interactions) a timeline returns. */
const HISTORY_LIMIT = 60

/**
 * Merged timeline: macro activity + attribute_event bursts, condensed at
 * read time (same actor within 10 minutes). The grouping is
 * `@spaces/core/timeline/bursts`; this file is the queries.
 * - Effect stops at `Effect.runPromise` inside the server fn; none reaches React.
 * - Outside the client-imported server-fn barrel, which would drag Effect and
 *   the pg client into the browser; the server fn and the suite import it here.
 */

class TimelineQueryFailed extends Schema.TaggedError<TimelineQueryFailed>()(
  'TimelineQueryFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.timeline
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new TimelineQueryFailed({ cause }),
  })

export const recordTimelineProgram = Effect.fn('recordTimelineProgram')(
  function* (entityId: string, viewer: { id: string }) {
    const users = yield* query(() =>
      db.select({ id: user.id, name: user.name }).from(user),
    )
    const userNames = new Map(users.map((u) => [u.id, u.name]))

    // A name, not the integration id: "Apollo changed sector". The manifest's
    // `name` once the loader has validated the plugin; the capability id before
    // that, and for a first-party `core.*` row, which has no manifest. An
    // uninstalled plugin keeps its row, so what it wrote reads
    // "Apollo, since removed".
    const integrations = yield* query(() =>
      db
        .select({
          id: integration.id,
          capabilityId: integration.capabilityId,
          manifest: integration.manifest,
          removedAt: integration.removedAt,
        })
        .from(integration),
    )
    const capabilityOf = new Map(
      integrations.map((i) => [i.id, i.capabilityId]),
    )
    const integrationNames = new Map(
      integrations.map((i) => [
        i.id,
        sinceRemoved(
          jsonString(jsonRecord(i.manifest).name) ?? i.capabilityId,
          i.removedAt,
        ),
      ]),
    )

    const macros = yield* query(() =>
      db
        .select({
          id: activity.id,
          verb: activity.verb,
          actorId: activity.actorId,
          objectId: activity.objectEntityId,
          meta: activity.meta,
          at: activity.at,
        })
        .from(activity)
        .where(eq(activity.subjectEntityId, entityId))
        .orderBy(desc(activity.at))
        .limit(80),
    )

    const events = yield* query(() =>
      db
        .select()
        .from(attributeEvent)
        .where(eq(attributeEvent.entityId, entityId))
        .orderBy(desc(attributeEvent.at))
        .limit(200),
    )
    const bursts = condenseBursts(events)

    // The token an outside assistant wrote through, by name: a revoked
    // token keeps its row, so its name still reads.
    const viaIds = [
      ...new Set(
        macros.flatMap((m) => {
          const id = jsonString(jsonRecord(m.meta).viaTokenId)
          return id === null ? [] : [id]
        }),
      ),
    ]
    const tokenNames = new Map(
      (viaIds.length === 0
        ? []
        : yield* query(() =>
            db
              .select({ id: apiToken.id, name: apiToken.name })
              .from(apiToken)
              .where(inArray(apiToken.id, viaIds)),
          )
      ).map((t) => [t.id, t.name]),
    )

    // Every change's receipts, resolved in one pass (one query per ref kind) so the timeline ships labels and the component renders
    // strings. A ref whose target was deleted comes back `missing`.
    const resolved = yield* resolveRefsProgram(
      bursts.flatMap((b) => b.changes.flatMap((c) => c.refs)),
    ).pipe(Effect.mapError((cause) => new TimelineQueryFailed({ cause })))
    let at = 0
    const changesOf: Array<
      Array<{
        slug: string
        from: Json | null
        to: Json | null
        citations: Array<ResolvedRef>
      }>
    > = bursts.map((b) =>
      b.changes.map((c) => ({
        slug: c.slug,
        from: c.from,
        to: c.to,
        citations: resolved.slice(at, (at += c.refs.length)),
      })),
    )

    const facts = yield* macroFactsProgram(macros, capabilityOf, viewer)

    const self = (yield* query(() =>
      db
        .select({ kind: entity.kind, values: entity.values })
        .from(entity)
        .where(eq(entity.id, entityId)),
    )).at(0)
    const kind = self?.kind
    // Whose interactions this timeline reads.
    const readFrom = yield* interactionHolders(entityId).pipe(
      Effect.mapError((cause) => new TimelineQueryFailed({ cause })),
    )

    // Interactions this entity participated in, with co-attendees. What is
    // still ahead is read apart from what has happened, earliest first: a
    // standing series reaches years out, and newest-first alone would hand
    // back its far end and none of the record's past.
    const interactionsOf = (ahead: boolean) =>
      query(() =>
        db
          .selectDistinct({
            id: interaction.id,
            kind: interaction.kind,
            subject: interaction.subject,
            occurredAt: interaction.occurredAt,
            // The write-up, when there is one. Null is the ordinary case — a
            // meeting logged in twenty seconds has no body.
            noteId: interaction.noteId,
            threadId: interaction.threadId,
            sourceRef: interaction.sourceRef,
            meta: interaction.meta,
            hasAttachments: hasAttachmentsSql(),
          })
          .from(interactionEntity)
          .innerJoin(
            interaction,
            eq(interaction.id, interactionEntity.interactionId),
          )
          .where(
            and(
              inArray(interactionEntity.entityId, readFrom),
              ahead
                ? gt(interaction.occurredAt, sql`now()`)
                : lte(interaction.occurredAt, sql`now()`),
            ),
          )
          .orderBy(
            ahead ? asc(interaction.occurredAt) : desc(interaction.occurredAt),
          )
          .limit(ahead ? AHEAD_LIMIT : 50),
      )
    // Newest first throughout, as the rows below expect.
    const myInteractions = [
      ...(yield* interactionsOf(true)).reverse(),
      ...(yield* interactionsOf(false)),
    ]
    const interactionIds = myInteractions.map((i) => i.id)
    const attendees =
      interactionIds.length > 0
        ? yield* query(() =>
            db
              .select({
                interactionId: interactionEntity.interactionId,
                entityId: entity.id,
                name: entity.canonicalName,
                kind: entity.kind,
              })
              .from(interactionEntity)
              .innerJoin(entity, eq(entity.id, interactionEntity.entityId))
              .where(inArray(interactionEntity.interactionId, interactionIds)),
          )
        : []
    // The row's end lane: who logged it or which integration wrote it, and
    // how many attachments hang off it. A hand-logged row's summary is the
    // one its logger typed, kept on the log's own activity row.
    const loggers =
      interactionIds.length > 0
        ? yield* query(() =>
            db
              .select({
                interactionId: sql<string>`${activity.meta} ->> 'interactionId'`,
                actorId: activity.actorId,
                summary: sql<string | null>`${activity.meta} ->> 'summary'`,
              })
              .from(activity)
              .where(
                and(
                  like(activity.verb, 'interaction.%'),
                  isNotNull(activity.actorId),
                  inArray(
                    sql<string>`${activity.meta} ->> 'interactionId'`,
                    interactionIds,
                  ),
                ),
              ),
          )
        : []
    const loggedBy = new Map(
      loggers.flatMap((l) => {
        const name = l.actorId ? userNames.get(l.actorId) : undefined
        return name === undefined ? [] : [[l.interactionId, name] as const]
      }),
    )
    const loggedSummary = new Map(
      loggers.flatMap((l) => {
        const text = l.summary === null ? null : clean(l.summary)
        return text === null ? [] : [[l.interactionId, text] as const]
      }),
    )
    const attachmentRows =
      interactionIds.length > 0
        ? yield* query(() =>
            db
              .select({
                interactionId: interactionDocument.interactionId,
                name: entity.canonicalName,
              })
              .from(interactionDocument)
              .innerJoin(
                document,
                eq(document.entityId, interactionDocument.documentId),
              )
              .innerJoin(entity, eq(entity.id, interactionDocument.documentId))
              .where(
                and(
                  inArray(interactionDocument.interactionId, interactionIds),
                  eq(interactionDocument.role, 'attachment'),
                  // Only the attachments the viewer may read are counted.
                  canReadDocumentSql(viewer.id),
                ),
              )
              .orderBy(asc(entity.canonicalName)),
          )
        : []
    const attachmentsBy = new Map<string, Array<string>>()
    for (const r of attachmentRows)
      attachmentsBy.set(r.interactionId, [
        ...(attachmentsBy.get(r.interactionId) ?? []),
        r.name,
      ])
    // canRead on every write-up: a body the viewer may not read is not
    // linked, and its row says so. Subject, participants and date stay; an
    // email its owner widened to the viewer reads like their own.
    const noteIds = myInteractions.flatMap((i) =>
      i.noteId === null ? [] : [i.noteId],
    )
    const bodies =
      noteIds.length > 0
        ? yield* query(() =>
            db
              .select({
                id: note.entityId,
                visibility: note.visibility,
                authorId: note.authorId,
                widened: noteWidenedSql(viewer.id),
              })
              .from(note)
              .where(inArray(note.entityId, noteIds)),
          )
        : []
    const unreadable = new Set(
      bodies.filter((b) => !canRead(viewer, b)).map((b) => b.id),
    )
    // The viewer's own private bodies: what their Interactions `···` widens.
    const ownPrivate = new Set(
      bodies
        .filter((b) => b.visibility === 'private' && b.authorId === viewer.id)
        .map((b) => b.id),
    )
    // A person's own emails, so a meeting row can say how they answered.
    const ownEmails =
      kind === 'person' && self ? jsonStrings(self.values.emails) : []

    // A deal's checks, read off the ledger by `deal_id`: each original with
    // the instant it was voided, so History can strike it.
    const checks =
      kind === 'deal'
        ? yield* query(() =>
            db
              .select({
                id: investment.id,
                reversesId: investment.reversesId,
                amount: investment.amount,
                currency: investment.currency,
                instrument: investment.instrument,
                date: investment.date,
                createdBy: investment.createdBy,
                createdAt: investment.createdAt,
              })
              .from(investment)
              .where(eq(investment.dealId, entityId)),
          )
        : []
    const checkIds = checks.map((c) => c.id)
    const reversals =
      checkIds.length > 0
        ? yield* query(() =>
            db
              .select({
                reversesId: investment.reversesId,
                createdAt: investment.createdAt,
              })
              .from(investment)
              .where(inArray(investment.reversesId, checkIds)),
          )
        : []
    const voidedAt = new Map(
      reversals.flatMap((r) =>
        r.reversesId === null
          ? []
          : [[r.reversesId, r.createdAt.toISOString()] as const],
      ),
    )

    // The viewer's own addresses and the people records they are: a row
    // never lists its viewer among its people, and an email from one of
    // them is a sent row.
    const own = myInteractions.length > 0 ? yield* viewerSelf(viewer.id) : null

    // The interactions with an edge to this record itself, not one a deal
    // reads through its company or people: only those can be unlinked here.
    const linked = new Set(
      attendees
        .filter((a) => a.entityId === entityId)
        .map((a) => a.interactionId),
    )

    const attendeesBy = new Map<
      string,
      Array<{ id: string; name: string; kind: string; self: boolean }>
    >()
    for (const a of attendees) {
      if (a.entityId === entityId) continue
      attendeesBy.set(a.interactionId, [
        ...(attendeesBy.get(a.interactionId) ?? []),
        {
          id: a.entityId,
          name: a.name,
          kind: a.kind,
          self: own?.people.has(a.entityId) ?? false,
        },
      ])
    }

    const items = [
      ...macros
        .filter(
          (m) =>
            !['company.updated', 'person.updated'].includes(m.verb) &&
            !m.verb.startsWith('interaction.'),
        )
        .map((m) => ({
          type: 'macro' as const,
          id: m.id,
          verb: m.verb,
          // A plugin's port writes its activity with no user: the
          // integration it ran as is in `meta.integrationId`, and the row
          // reads as that plugin's name, never as a person.
          actorName: m.actorId
            ? (userNames.get(m.actorId) ?? null)
            : (integrationNames.get(
                jsonString(jsonRecord(m.meta).integrationId) ?? '',
              ) ?? null),
          /** The token an outside assistant wrote it through, by name. */
          via:
            tokenNames.get(jsonString(jsonRecord(m.meta).viaTokenId) ?? '') ??
            null,
          /** What the History row's figure lane reads. */
          facts: facts.get(m.id) ?? NO_FACTS,
          at: m.at.toISOString(),
        })),
      ...bursts.map((b, i) => ({
        type: 'attrs' as const,
        id: `burst-${i}`,
        actorType: b.actorType,
        actorName: b.actor ? (userNames.get(b.actor) ?? null) : null,
        /**
         * The integration's manifest name, else its capability id. Null for
         * every non-integration burst, and — the check constraint being a
         * biconditional — never null for an integration one unless the join
         * misses, which the FK prevents.
         */
        integrationName: b.actorRef
          ? (integrationNames.get(b.actorRef) ?? null)
          : null,
        source: b.source,
        at: b.at,
        changes: changesOf[i],
      })),
      ...myInteractions.map((i) => {
        const privateBody = i.noteId !== null && unreadable.has(i.noteId)
        // Body-derived, so private with the body.
        const listing = emailListing(i.meta, !privateBody)
        return {
          type: 'interaction' as const,
          id: i.id,
          kind: i.kind,
          subject: i.subject ?? '',
          noteId: privateBody ? null : i.noteId,
          /** The mailbox's thread; null for a row that stands alone. */
          threadId: i.threadId,
          /** Filed on this record by its own edge, so it can be unlinked here. */
          linked: linked.has(i.id),
          /** An email the viewer sent: its row reads `To <name>`. */
          sent: own !== null && sentBy(i.meta, own.addresses),
          /** The write-up exists and is private to someone else. */
          privateBody,
          /** The write-up is the viewer's own and private by default. */
          ownPrivate: i.noteId !== null && ownPrivate.has(i.noteId),
          at: i.occurredAt.toISOString(),
          attendees: attendeesBy.get(i.id) ?? [],
          via: i.sourceRef
            ? (integrationNames.get(i.sourceRef) ?? null)
            : (loggedBy.get(i.id) ?? null),
          // Attachments are private with the body: no count, no filter.
          attachments: privateBody ? 0 : (attachmentsBy.get(i.id) ?? []).length,
          /** The files' names, line two of a row with no summary. */
          attachmentNames: privateBody ? [] : (attachmentsBy.get(i.id) ?? []),
          hasAttachments: !privateBody && i.hasAttachments,
          answer: meetingAnswer(i.meta, ownEmails),
          /** A meeting's call link, for the row's `Join call`. */
          conferenceUrl:
            i.meta?.kind === 'meeting' ? i.meta.conference_url : null,
          /** A meeting calendar sync brought in, so Google holds it. */
          fromCalendar:
            i.meta?.kind === 'meeting' &&
            i.meta.calendar_event_id !== undefined,
          /**
           * The email's cached summary, else the one typed when it was
           * logged; null until either exists, and private with the body.
           */
          summary: privateBody
            ? null
            : (listing.summary ?? loggedSummary.get(i.id) ?? null),
          /** The mailbox's preview, shown unmarked when there is no summary. */
          snippet: listing.snippet,
          categories: listing.categories,
        }
      }),
      ...checks
        .filter((c) => c.reversesId === null)
        .map((c) => ({
          type: 'ledger' as const,
          id: c.id,
          verb: 'investment.added',
          actorName: c.createdBy ? (userNames.get(c.createdBy) ?? null) : null,
          amount: Number(c.amount),
          currency: c.currency,
          instrument: c.instrument,
          date: c.date,
          voidedAt: voidedAt.get(c.id) ?? null,
          at: c.createdAt.toISOString(),
        })),
    ].sort(newestFirst)

    // Cut per tab: the page splits interactions from History, so one tab's
    // rows must never push the other's out. Interactions are already bounded
    // by their own two queries.
    let history = 0
    return items.filter(
      (i) => i.type === 'interaction' || history++ < HISTORY_LIMIT,
    )
  },
)

/** Newest first; one instant's rows by id, so every load orders them alike. */
function newestFirst(
  a: { at: string; id: string },
  b: { at: string; id: string },
): number {
  if (a.at !== b.at) return a.at < b.at ? 1 : -1
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}

/**
 * The facts a History row's figure lane prints, read off `activity.meta`
 * and the activity's object: a money figure, a document's name, a space's
 * path, a merged record's name, how many attributes an enrichment wrote,
 * and whether an integration made the record from an email.
 */
export type MacroFacts = {
  amount: number | null
  currency: string | null
  document: string | null
  /** A deleted note's title, kept on its History line. */
  note: string | null
  space: string | null
  merged: string | null
  fields: number | null
  fromEmail: boolean
}

const NO_FACTS: MacroFacts = {
  amount: null,
  currency: null,
  document: null,
  note: null,
  space: null,
  merged: null,
  fields: null,
  fromEmail: false,
}

/** A number stored as a jsonb number or a numeric string. */
function jsonNumber(v: Json | undefined): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string' || v.trim() === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

const macroFactsProgram = Effect.fn('macroFacts')(function* (
  macros: ReadonlyArray<{
    id: string
    verb: string
    objectId: string | null
    meta: { [k: string]: Json }
  }>,
  capabilityOf: ReadonlyMap<string, string>,
  viewer: { id: string },
) {
  const objectsOf = (test: (verb: string) => boolean) => [
    ...new Set(
      macros.flatMap((m) =>
        test(m.verb) && m.objectId !== null ? [m.objectId] : [],
      ),
    ),
  ]
  const docIds = objectsOf((v) => v.startsWith('document.'))
  const mergedIds = objectsOf((v) => v === 'entity.merged')
  const spaced = objectsOf((v) => v.startsWith('space.'))

  const docs =
    docIds.length > 0
      ? yield* query(() =>
          db
            .select({
              id: document.entityId,
              name: document.filename,
              readable: sql<boolean>`${canReadDocumentSql(viewer.id)}`,
            })
            .from(document)
            .where(inArray(document.entityId, docIds)),
        )
      : []
  const merged =
    mergedIds.length > 0
      ? yield* query(() =>
          db
            .select({ id: entity.id, name: entity.canonicalName })
            .from(entity)
            .where(inArray(entity.id, mergedIds)),
        )
      : []
  // The whole tree, small by nature: a path climbs through parents.
  const spaces =
    spaced.length > 0
      ? yield* query(() =>
          db
            .select({
              id: space.entityId,
              parentId: space.parentId,
              name: entity.canonicalName,
            })
            .from(space)
            .innerJoin(entity, eq(entity.id, space.entityId)),
        )
      : []
  const spaceById = new Map(spaces.map((s) => [s.id, s]))
  const pathOf = (id: string): string | null => {
    const names: Array<string> = []
    const seen = new Set<string>()
    let at = spaceById.get(id)
    while (at !== undefined && !seen.has(at.id)) {
      seen.add(at.id)
      names.unshift(at.name)
      at = at.parentId === null ? undefined : spaceById.get(at.parentId)
    }
    return names.length === 0 ? null : names.join(' › ')
  }
  const docById = new Map(docs.map((d) => [d.id, d]))
  const mergedName = new Map(merged.map((m) => [m.id, m.name]))

  return new Map(
    macros.map((m): [string, MacroFacts] => {
      const meta = jsonRecord(m.meta)
      const object = m.objectId
      const doc = object === null ? undefined : docById.get(object)
      const integrationId = jsonString(meta.integrationId)
      const capability =
        integrationId === null ? undefined : capabilityOf.get(integrationId)
      return [
        m.id,
        {
          amount: jsonNumber(meta.amount),
          currency: jsonString(meta.currency),
          // A file the viewer may not read names itself nowhere, its kept
          // `meta.filename` included; a deleted file has no row to ask.
          document:
            doc === undefined
              ? jsonString(meta.filename)
              : doc.readable
                ? (doc.name ?? jsonString(meta.filename))
                : null,
          note: m.verb === 'note.deleted' ? jsonString(meta.title) : null,
          space:
            object !== null && m.verb.startsWith('space.')
              ? pathOf(object)
              : null,
          merged: object === null ? null : (mergedName.get(object) ?? null),
          fields: m.verb === 'entity.enriched' ? jsonNumber(meta.fields) : null,
          fromEmail:
            m.verb.endsWith('.created') &&
            capability !== undefined &&
            /mail/i.test(capability),
        },
      ]
    }),
  )
})

/**
 * Who the viewer is in the graph: their addresses (the login and every
 * connected mailbox), normalized, and the person records holding one of
 * them as an email alias.
 */
export const viewerSelf = Effect.fn('viewerSelf')(function* (viewerId: string) {
  const login = yield* query(() =>
    db.select({ email: user.email }).from(user).where(eq(user.id, viewerId)),
  )
  const mailboxes = yield* query(() =>
    db
      .select({ email: accountConnection.externalEmail })
      .from(accountConnection)
      .where(eq(accountConnection.userId, viewerId)),
  )
  const addresses = new Set(
    [...login, ...mailboxes].flatMap((r) => {
      const norm = normalizeEmail(r.email)
      return norm === null ? [] : [norm]
    }),
  )
  const people =
    addresses.size === 0
      ? []
      : yield* query(() =>
          db
            .select({ id: entityAlias.entityId })
            .from(entityAlias)
            .innerJoin(entity, eq(entity.id, entityAlias.entityId))
            .where(
              and(
                eq(entityAlias.kind, 'email'),
                inArray(entityAlias.valueNorm, [...addresses]),
                eq(entity.kind, 'person'),
              ),
            ),
        )
  return { addresses, people: new Set(people.map((p) => p.id)) }
})

/** Whether an email came from one of the viewer's own addresses. */
export function sentBy(
  meta: InteractionMeta | null,
  addresses: ReadonlySet<string>,
): boolean {
  if (meta?.kind !== 'email') return false
  const from = normalizeEmail(fromAddress(meta.from))
  return from !== null && addresses.has(from)
}

/** The address inside a `From` header: `Ana <ana@x.com>` → `ana@x.com`. */
function fromAddress(header: string): string {
  const angled = /<([^>]+)>/.exec(header)
  return (angled?.[1] ?? header).trim()
}

/**
 * Whether an interaction carries an attachment: the "has attachments" filter,
 * an exists over `interaction_document`.
 */
export const hasAttachmentsSql = (): SQL<boolean> =>
  // Qualified by hand: drizzle drops the table name in a one-table select,
  // and an unqualified `id` inside the subquery would bind to the wrong row.
  sql<boolean>`exists (select 1 from interaction_document d where d.interaction_id = "interaction"."id" and d.role = 'attachment')`

/**
 * The word a meeting row ends on: `cancelled`, else how this person
 * answered the invite. Null for an email or a call, and for no answer yet.
 */
export function meetingAnswer(
  meta: InteractionMeta | null,
  ownEmails: ReadonlyArray<string>,
): string | null {
  if (meta?.kind !== 'meeting') return null
  if (meta.status === 'cancelled') return 'cancelled'
  const own = new Set(ownEmails.map((e) => e.toLowerCase()))
  for (const [email, answer] of Object.entries(meta.rsvp)) {
    if (own.has(email.toLowerCase()) && answer !== 'needs_action') return answer
  }
  return null
}
