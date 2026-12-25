import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { and, eq, isNull, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@spaces/db'
import {
  accountConnection,
  entity,
  integration,
  interaction,
  meetingRemoval,
} from '@spaces/db/schema'
import type { MeetingMeta } from '@spaces/db/schema/interactions'
import {
  updateInteraction,
  writeIntegrationInteraction,
} from '@spaces/core/writes/interactions/write'
import { dispatchDomainEvent } from '@spaces/core/writes/events/dispatch'
import type {
  MeetingInput,
  MeetingLaneContext,
  ParticipantInput,
} from '@spaces/core/writes/interactions/meeting-lane'
import type { DomainEvent, MeetingResult } from '@spaces/sdk'
import { webEnqueue } from '#/lib/enqueue-live'
import { PRODUCTS } from '#/lib/connections/products'
import { seriesUidOf } from '#/lib/meetings/removal'
import type { Address } from './forwarded'
import { matchParticipants } from './file'
import { meetingRefusal } from './noise'
import type { MailExclude } from './noise'
import { mailboxSettingsOf } from './synced-settings'
import { titleCompany, titlePhrases } from './title-company'
import type { TitleCandidate } from './title-company'
import {
  participantDecisionsProgram,
  resolveParticipantsProgram,
} from './participant-records'
import type { ParticipantAddresses } from './participant-records'

/**
 * The calendar's arrival lane: one event → one `meeting` interaction, keyed
 * by its `uid` in `message_id`, born once and then followed. What
 * `Content.logMeeting` runs, through the `MeetingLane` service.
 *
 * - **One policy.** The organizer and the attendees are addresses, judged by
 *   `decideParticipants` and resolved by the same program the mailbox uses;
 *   the refusals are `meetingRefusal`, beside the mail ones.
 * - **The title files it too.** A title naming one live company as whole
 *   words (`titleCompany`) edges the meeting to it beside its attendees, so
 *   a call with a customer about a company stands on both, and a meeting
 *   between members only is born when its title names one, and refused as
 *   `internal` otherwise. Nobody is made from a member's address either way.
 * - **Refusals gate a birth only.** A meeting already held follows its event
 *   whatever it became — moved, cancelled, declined — and is never deleted
 *   by a sync. A meeting a member removed from Spaces, or its whole series,
 *   is never born again (`meeting_removal`).
 * - **One row across calendars.** Two syncs racing on one event both try the
 *   insert; `interaction_message_id_unique` keeps one and the loser follows it.
 * - **Edges follow the attendees and the title.** Each sync edges what the
 *   current list and title resolve to, and drops what only a departed
 *   attendee matched or only the old title named (`meta.title_company`);
 *   deals and pins are never touched. A held meeting renamed to name
 *   nothing keeps its row, as one whose last outside attendee left does.
 * - **Each new participant is an `interaction.logged`**, dispatched once the
 *   write commits: the meeting auto-enrich scope's trigger.
 */

export class MeetingWriteFailed extends Schema.TaggedError<MeetingWriteFailed>()(
  'MeetingWriteFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.saveMeeting
}

type Meeting = Extract<MeetingInput, { _tag: 'meeting' }>

type Held = { id: string; kind: string; meta: MeetingMeta | null }

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

const write = <T>(f: () => Promise<T>) =>
  Effect.tryPromise({
    try: f,
    catch: (cause) => new MeetingWriteFailed({ cause }),
  })

/** Dispatch what a committed write handed back; never fails. */
const dispatchAll = (events: ReadonlyArray<DomainEvent> | null) =>
  Effect.forEach(events ?? [], (event) =>
    dispatchDomainEvent(event).pipe(Effect.provide(webEnqueue)),
  )

/** The row a uid, or failing that a calendar event id, names. */
async function heldMeeting(
  uid: string | null,
  eventId: string | null,
): Promise<Held | null> {
  const select = () =>
    db
      .select({
        id: interaction.id,
        kind: interaction.kind,
        meta: interaction.meta,
      })
      .from(interaction)
  const byUid =
    uid === null
      ? undefined
      : (await select().where(eq(interaction.messageId, uid))).at(0)
  const row =
    byUid ??
    (eventId === null
      ? undefined
      : (
          await select()
            .where(
              and(
                eq(interaction.kind, 'meeting'),
                sql`${interaction.meta} ->> 'calendar_event_id' = ${eventId}`,
              ),
            )
            .limit(1)
        ).at(0))
  if (row === undefined) return null
  return {
    id: row.id,
    kind: row.kind,
    meta: row.meta?.kind === 'meeting' ? row.meta : null,
  }
}

const addressesOf = (meeting: Meeting): ParticipantAddresses => ({
  from:
    meeting.organizer === null
      ? null
      : { email: meeting.organizer, name: null },
  to: meeting.attendees.map((a) => ({ email: a.email, name: a.name })),
  cc: [],
})

const allAddresses = (a: ParticipantAddresses): Array<Address> => [
  ...(a.from === null ? [] : [a.from]),
  ...a.to,
  ...a.cc,
]

/**
 * The meeting's meta from its event. What only Spaces writes (a recorder's
 * events, `Nothing to note`) is kept from the held row; the place and the
 * company the title names are the event's, so one taken off the event goes
 * here too.
 */
const metaOf = (
  meeting: Meeting,
  held: MeetingMeta | null,
  titled: string | null,
): MeetingMeta => ({
  ...withoutEventOwned(held),
  ...(meeting.location === null ? {} : { location: meeting.location }),
  ...(titled === null ? {} : { title_company: titled }),
  kind: 'meeting',
  ends_at: meeting.endsAt.toISOString(),
  status: meeting.status,
  conference_url: meeting.conferenceUrl,
  organizer: meeting.organizer,
  recurring_instance_id: meeting.recurringInstanceId,
  rsvp: Object.fromEntries(meeting.attendees.map((a) => [a.email, a.rsvp])),
  calendar_event_id: held?.calendar_event_id ?? meeting.eventId,
})

const withoutEventOwned = (held: MeetingMeta | null): Partial<MeetingMeta> => {
  if (held === null) return {}
  const { location: _place, title_company: _titled, ...rest } = held
  return rest
}

/**
 * The live company the event's title names, or null.
 * - The trigram index on `canonical_name` finds the names holding any of the
 *   title's words; a name equal to a run of the title holds every word of it.
 * - The normalised equality keeps the names that are one run exactly, and
 *   `titleCompany` decides among them.
 * - `kind` is compared as text so the planner cannot walk `entity_kind_idx`,
 *   which reads every company for every event.
 */
async function namedByTitle(title: string | null): Promise<string | null> {
  const phrases = title === null ? [] : titlePhrases(title)
  if (phrases.length === 0) return null
  const list = (values: ReadonlyArray<string>) =>
    sql`array[${sql.join(
      values.map((v) => sql`${v}`),
      sql`, `,
    )}]::text[]`
  const words = new Set(
    phrases.flatMap((p) => p.split(' ')).filter((w) => w.length >= 3),
  )
  const patterns = [...words].map((w) => `%${w}%`)
  const candidates: Array<TitleCandidate> = await db
    .select({ id: entity.id, name: entity.canonicalName })
    .from(entity)
    .where(
      and(
        sql`${entity.kind}::text = 'company'`,
        isNull(entity.mergedIntoId),
        isNull(entity.archivedAt),
        sql`${entity.canonicalName} ilike any(${list(patterns)})`,
        sql`btrim(regexp_replace(lower(${entity.canonicalName}), '[^[:alnum:]]+', ' ', 'g')) = any(${list(phrases)})`,
      ),
    )
  return titleCompany(title, candidates)
}

/** The live record an id names now: a merged loser's winner. */
async function liveId(tx: Tx, id: string): Promise<string> {
  const row = (
    await tx
      .select({ id: entity.id, mergedIntoId: entity.mergedIntoId })
      .from(entity)
      .where(eq(entity.id, id))
  ).at(0)
  return row?.mergedIntoId ?? id
}

/** Whether a member removed this meeting, or the series it is one of. */
const removedFromSpaces = (uid: string) =>
  write(async () => {
    const series = seriesUidOf(uid)
    const rows = await db
      .select({ uid: meetingRemoval.uid })
      .from(meetingRemoval)
      .where(
        or(
          eq(meetingRemoval.uid, uid),
          and(eq(meetingRemoval.uid, series), eq(meetingRemoval.series, true)),
        ),
      )
      .limit(1)
    return rows.length > 0
  })

const mailbox = alias(accountConnection, 'mailbox')

/**
 * The exclude list of the mailbox the calendar's owner connected on the
 * calendar's own address; null when there is none, so nothing is excluded.
 * The calendar is the run's connection — the member's it syncs — else the
 * one the row binds.
 */
const calendarExclude = (integrationId: string, connectionId: string | null) =>
  write(async (): Promise<MailExclude | null> => {
    const calendarId =
      connectionId ??
      (
        await db
          .select({ id: integration.connectionId })
          .from(integration)
          .where(eq(integration.id, integrationId))
      ).at(0)?.id ??
      null
    if (calendarId === null) return null
    const rows = await db
      .select({ id: mailbox.id, settings: mailbox.settings })
      .from(accountConnection)
      .innerJoin(
        mailbox,
        and(
          eq(mailbox.userId, accountConnection.userId),
          eq(mailbox.provider, accountConnection.provider),
          eq(mailbox.product, 'gmail'),
          sql`lower(${mailbox.externalEmail}) = lower(${accountConnection.externalEmail})`,
        ),
      )
      .where(eq(accountConnection.id, calendarId))
      .limit(1)
    const held = rows.at(0)
    if (held === undefined) return null
    const syncer = (
      await db
        .select({
          connectionId: integration.connectionId,
          config: integration.config,
        })
        .from(integration)
        .where(
          and(
            eq(integration.capabilityId, PRODUCTS.google.gmail.plugin),
            isNull(integration.removedAt),
          ),
        )
        .limit(1)
    ).at(0)
    return syncer === undefined ? null : mailboxSettingsOf(held, syncer).exclude
  })

/** A held meeting rewritten from the event, its edges with it. */
const follow = (
  meeting: Meeting,
  heldId: string,
  records: Array<string>,
  titled: string | null,
) =>
  write(() =>
    db.transaction(async (tx) => {
      const locked = (
        await tx
          .select({ meta: interaction.meta })
          .from(interaction)
          .where(eq(interaction.id, heldId))
          .for('update')
      ).at(0)
      const before = locked?.meta?.kind === 'meeting' ? locked.meta : null
      const addresses = addressesOf(meeting)
      const current = [
        ...records,
        ...(await matchParticipants(tx, allAddresses(addresses))),
        ...(titled === null ? [] : [titled]),
      ]
      const kept = new Set(Object.keys(metaOf(meeting, null, null).rsvp))
      const departed = Object.keys(before?.rsvp ?? {})
        .filter((email) => !kept.has(email))
        .map((email): Address => ({ email, name: null }))
      const untitled =
        before?.title_company === undefined
          ? []
          : [await liveId(tx, before.title_company)]
      const lost = [
        ...(await matchParticipants(tx, departed)),
        ...untitled,
      ].filter((id) => !current.includes(id))
      return updateInteraction(tx, heldId, {
        subject: meeting.subject,
        occurredAt: meeting.startsAt,
        meta: metaOf(meeting, before, titled),
        edges: { add: current, remove: lost },
      })
    }),
  ).pipe(Effect.tap(dispatchAll))

const logFull = Effect.fn('logMeeting.full')(function* (
  ctx: MeetingLaneContext,
  meeting: Meeting,
): Effect.fn.Return<MeetingResult, MeetingWriteFailed> {
  const held = yield* write(() => heldMeeting(meeting.uid, null))
  if (held !== null && held.kind !== 'meeting')
    return {
      outcome: 'refused',
      reason: `${meeting.uid} is already a ${held.kind}'s key`,
    }
  const addresses = addressesOf(meeting)
  const decisions = yield* participantDecisionsProgram(
    addresses,
    ctx.integrationId,
  ).pipe(Effect.mapError((e) => new MeetingWriteFailed({ cause: e.cause })))
  const titled = yield* write(() => namedByTitle(meeting.subject))
  if (held === null) {
    if (yield* removedFromSpaces(meeting.uid))
      return { outcome: 'refused', reason: 'removed from Spaces' }
    const refused = meetingRefusal({
      titleNamesRecord: titled !== null,
      status: meeting.status,
      selfRsvp: meeting.attendees.find((a) => a.self)?.rsvp ?? null,
      decisions,
      exclude: yield* calendarExclude(
        ctx.integrationId,
        ctx.connectionId ?? null,
      ),
    })
    if (refused !== null) return { outcome: 'refused', reason: refused.detail }
  }
  // Before the transaction: `resolveEntity` commits its own.
  const records = yield* resolveParticipantsProgram(decisions, ctx).pipe(
    Effect.mapError((e) => new MeetingWriteFailed({ cause: e.cause })),
  )
  if (held === null) {
    const written = yield* write(() =>
      db.transaction((tx) =>
        writeIntegrationInteraction(tx, {
          integrationId: ctx.integrationId,
          kind: 'meeting',
          messageId: meeting.uid,
          threadId: null,
          subject: meeting.subject,
          occurredAt: meeting.startsAt,
          meta: metaOf(meeting, null, titled),
          body: null,
          edges: async () => [
            ...records.entityIds,
            ...(await matchParticipants(tx, allAddresses(addresses))),
            ...(titled === null ? [] : [titled]),
          ],
        }),
      ),
    )
    if (written.kind === 'written') {
      yield* dispatchAll(written.events)
      return { outcome: 'created', interactionId: written.interactionId }
    }
  }
  // Held, or born by another calendar's sync a moment ago.
  const row = held ?? (yield* write(() => heldMeeting(meeting.uid, null)))
  if (row === null)
    return yield* new MeetingWriteFailed({
      cause: new Error(`${meeting.uid} conflicted but no row holds it`),
    })
  yield* follow(meeting, row.id, records.entityIds, titled)
  return { outcome: 'updated', interactionId: row.id }
})

const logCancellation = Effect.fn('logMeeting.cancellation')(function* (
  input: Extract<MeetingInput, { _tag: 'meeting-cancelled' }>,
): Effect.fn.Return<MeetingResult, MeetingWriteFailed> {
  const held = yield* write(() => heldMeeting(input.uid, input.eventId))
  if (held === null || held.kind !== 'meeting' || held.meta === null)
    return { outcome: 'refused', reason: 'no meeting holds this event' }
  const meta: MeetingMeta = { ...held.meta, status: 'cancelled' }
  yield* write(() =>
    db.transaction((tx) => updateInteraction(tx, held.id, { meta })),
  )
  return { outcome: 'updated', interactionId: held.id }
})

export const logMeetingProgram = (
  ctx: MeetingLaneContext,
  input: MeetingInput,
): Effect.Effect<MeetingResult, MeetingWriteFailed> =>
  input._tag === 'meeting' ? logFull(ctx, input) : logCancellation(input)

/**
 * People a recorder names, through the participants module the mailbox and
 * the calendar run on: the records they resolve to, plus the ones their
 * addresses already match. No noise rule — a recorded call happened.
 */
export const resolveAttendeesProgram = Effect.fn('resolveAttendees')(function* (
  ctx: MeetingLaneContext,
  people: ReadonlyArray<ParticipantInput>,
): Effect.fn.Return<ReadonlyArray<string>, MeetingWriteFailed> {
  const addresses: ParticipantAddresses = {
    from: null,
    to: people.map((p) => ({ email: p.email, name: p.name })),
    cc: [],
  }
  const decisions = yield* participantDecisionsProgram(
    addresses,
    ctx.integrationId,
  ).pipe(Effect.mapError((e) => new MeetingWriteFailed({ cause: e.cause })))
  const records = yield* resolveParticipantsProgram(decisions, ctx).pipe(
    Effect.mapError((e) => new MeetingWriteFailed({ cause: e.cause })),
  )
  const matched = yield* write(() =>
    db.transaction((tx) => matchParticipants(tx, addresses.to)),
  )
  return [...new Set([...records.entityIds, ...matched])]
})
