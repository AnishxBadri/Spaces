import { createServerFn } from '@tanstack/react-start'
import { Effect, Schema } from 'effect'
import { EMAIL_SUMMARY_MAX } from '@spaces/core/interactions/email-listing'
import { input } from './input'
import { requireUser } from './shared'

const uuid = Schema.String.check(Schema.isUUID())

/** The `datetime-local` control's value, or an instant in UTC. */
const moment = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?$/, {
    message: 'Expected a date and time',
  }),
)

const logInteractionInput = Schema.Struct({
  kind: Schema.Literals(['meeting', 'call']),
  subject: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  occurredAt: moment,
  /** every entity in the room: people, companies, deals */
  attendeeIds: Schema.Array(uuid).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(50),
  ),
  /** "Log and write up": create the body note and hand back its id */
  writeUp: Schema.optional(Schema.Boolean),
  /** The row's second line; as long as the row prints, two lines at most. */
  summary: Schema.optional(
    Schema.Trim.check(Schema.isMaxLength(EMAIL_SUMMARY_MAX)),
  ),
})

/**
 * The write itself is `logInteractionProgram`, kept out of this file: it is
 * re-exported to the client by the server-fns barrel, so an Effect program
 * beside it would reach the browser bundle. Tests call the program directly.
 */
export const logInteraction = createServerFn({ method: 'POST' })
  .validator(input(logInteractionInput))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { interactionLogMessage, logInteractionProgram } =
      await import('../interactions/log')
    const { effectFn } = await import('./effect')
    try {
      return await effectFn(logInteractionProgram)(u.id, {
        kind: data.kind,
        subject: data.subject,
        occurredAt: new Date(data.occurredAt),
        attendeeIds: [...data.attendeeIds],
        writeUp: data.writeUp ?? false,
        // A blank Summary is no summary.
        summary:
          data.summary === undefined || data.summary === ''
            ? null
            : data.summary,
      })
    } catch (failure) {
      throw new Error(interactionLogMessage(failure))
    }
  })

const writeUpInteractionInput = Schema.Struct({ interactionId: uuid })

/**
 * Write up an interaction that was logged without a body — the
 * timeline row's "Write up" affordance. Idempotent: an interaction that
 * already has a note answers with that note's id, so a double click lands
 * in one editor rather than forking a second body.
 */
export const writeUpInteraction = createServerFn({ method: 'POST' })
  .validator(input(writeUpInteractionInput))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { writeUpInteractionProgram, writeUpMessage } =
      await import('../interactions/write-up')
    const { effectFn } = await import('./effect')
    try {
      return await effectFn(writeUpInteractionProgram)(u.id, data.interactionId)
    } catch (failure) {
      throw new Error(writeUpMessage(failure))
    }
  })

const interactionEdgeInput = Schema.Struct({
  interactionId: uuid,
  entityId: uuid,
})

/** Filing there would open a teammate's private email; the sentence names them. */
class FilingOpensMail extends Schema.TaggedError<FilingOpensMail>()(
  'FilingOpensMail',
  { owner: Schema.String },
) {
  override message = `Only ${this.owner} can file this email there: it would open it to the workspace`
}

/**
 * Refuses a filing that would open someone else's private email. An owner's
 * override opens every email edged to the record (on a deal, to its company
 * and contacts too), so the edge onto a covered record is the owner's to add.
 * - Mirrors `emailOpenedToWorkspaceSql` with the new edge in place of
 *   `interaction_entity`; a record no override covers changes no one's reading.
 * - The body and each attachment are opened by their own author's override,
 *   and an attachment's author can differ from the body's (a second mailbox's
 *   identical bytes join the first author's document), so both are owners.
 * - Not exported, and db reached by dynamic import: the server-fns barrel
 *   re-exports this module to the client.
 */
const refuseOpeningOthersMail = Effect.fn('refuseOpeningOthersMail')(function* (
  callerId: string,
  interactionId: string,
  entityId: string,
) {
  const [{ db }, { sql }, { InteractionEdgeFailed }] = yield* Effect.promise(
    () =>
      Promise.all([
        import('@spaces/db'),
        import('drizzle-orm'),
        import('../interactions/file-on'),
      ]),
  )
  const owner = (yield* Effect.tryPromise({
    try: () =>
      db.execute<{ name: string }>(sql`
          select u.name from (
            select n.author_id as owner_id from interaction i
            join note n on n.entity_id = i.note_id
            where i.id = ${interactionId}
              and i.kind = 'email'
              and n.visibility = 'private'
            union
            select d.author_id from interaction i
            join interaction_document ad
              on ad.interaction_id = i.id and ad.role = 'attachment'
            join document d on d.entity_id = ad.document_id
            where i.id = ${interactionId}
              and i.kind = 'email'
              and d.visibility = 'private'
          ) held
          join "user" u on u.id = held.owner_id
          where held.owner_id <> ${callerId}
            and exists (
              select 1 from email_visibility wv
              where wv.user_id = held.owner_id
                and wv.scope = 'workspace'
                and (wv.entity_id = ${entityId} or exists (
                  select 1 from link wl
                  join entity wd on wd.id = wl.from_entity_id and wd.kind = 'deal'
                  where wl.from_entity_id = wv.entity_id
                    and wl.relation = 'references'
                    and wl.attr_slug in ('company', 'people')
                    and wl.to_entity_id = ${entityId}
                ))
            )
          order by u.name
          limit 1`),
    catch: (cause) => new InteractionEdgeFailed({ cause }),
  })).rows.at(0)
  if (owner !== undefined)
    return yield* new FilingOpensMail({ owner: owner.name })
})

/** File on a deal… from a thread's row: one more record it belongs to. */
export const fileInteractionOnEntity = createServerFn({ method: 'POST' })
  .validator(input(interactionEdgeInput))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { fileInteractionOnEntityProgram, interactionEdgeMessage } =
      await import('../interactions/file-on')
    const { effectFn } = await import('./effect')
    try {
      return await effectFn((interactionId: string, entityId: string) =>
        refuseOpeningOthersMail(u.id, interactionId, entityId).pipe(
          Effect.andThen(
            fileInteractionOnEntityProgram(interactionId, entityId),
          ),
        ),
      )(data.interactionId, data.entityId)
    } catch (failure) {
      throw new Error(
        failure instanceof FilingOpensMail
          ? failure.message
          : interactionEdgeMessage(failure),
      )
    }
  })

/** Unlink from <record>… from a thread's row: that one edge goes. */
export const unlinkInteractionFromEntity = createServerFn({ method: 'POST' })
  .validator(input(interactionEdgeInput))
  .handler(async ({ data }) => {
    await requireUser()
    const { unlinkInteractionFromEntityProgram, interactionEdgeMessage } =
      await import('../interactions/file-on')
    const { effectFn } = await import('./effect')
    try {
      return await effectFn(unlinkInteractionFromEntityProgram)(
        data.interactionId,
        data.entityId,
      )
    } catch (failure) {
      throw new Error(interactionEdgeMessage(failure))
    }
  })
