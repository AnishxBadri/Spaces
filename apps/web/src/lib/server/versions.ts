import { createServerFn } from '@tanstack/react-start'
import { Schema } from 'effect'
import { requireUser } from './shared'
import { input } from './input'

const uuid = Schema.String.check(Schema.isUUID())

/**
 * Versions: the two manual `supersedes` writers. Nothing is deleted;
 * the older item stays readable and searchable, and ranks lower.
 */

/** "Newer version of…": `newerId` replaces `olderId`. One link row, idempotent. */
export const markNewerVersion = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ newerId: uuid, olderId: uuid })))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { markNewerVersionProgram, supersedesMessage } =
      await import('@spaces/core/writes/links/supersedes')
    const { effectFn } = await import('./effect')
    const { wakeRunsOnCardsProgram } = await import('../ai/chain-resume')
    let marked
    try {
      marked = await effectFn(markNewerVersionProgram)({
        newerId: data.newerId,
        olderId: data.olderId,
        actorId: u.id,
      })
    } catch (failure) {
      throw new Error(supersedesMessage(failure))
    }
    // The cards for the pair it closed may hold a chain's ask step.
    await effectFn(wakeRunsOnCardsProgram)(marked.closed)
    return { written: marked.written }
  })

/** "Save as new version" on a note: a copy that supersedes it. */
export const saveNoteAsNewVersion = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ id: uuid })))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { saveNoteAsNewVersionProgram, noteVersionMessage } =
      await import('../notes/new-version')
    const { effectFn } = await import('./effect')
    try {
      return await effectFn(saveNoteAsNewVersionProgram)(u.id, data.id)
    } catch (failure) {
      throw new Error(noteVersionMessage(failure))
    }
  })
