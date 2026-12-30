import { createServerFn } from '@tanstack/react-start'
import { Effect, Schema } from 'effect'
import { db } from '@spaces/db'
import { activity } from '@spaces/db/schema/activity'
import {
  getSpaceProgram,
  listSpacesProgram,
  spaceCriteriaHistoryProgram,
  spacesIndexProgram,
} from '#/lib/spaces/read'
import { createSpaceRow, requireUser } from './shared'
import { plainRecord } from '@spaces/core/json'
import { input } from './input'

const uuid = Schema.String.check(Schema.isUUID())

// Spaces server fns. The handler checks the session, an Effect program does
// the work, `Effect.runPromise` is the seam. Nothing but server fns may be
// exported from this file: it is re-exported to the client bundle.

export const listSpaces = createServerFn().handler(async () => {
  const u = await requireUser()
  return Effect.runPromise(listSpacesProgram(u.id))
})

/** The spaces index: the live tree with last filed, and the archive heads. */
export const getSpacesIndex = createServerFn().handler(async () => {
  const u = await requireUser()
  return Effect.runPromise(spacesIndexProgram(u.id))
})

export const getSpace = createServerFn()
  .validator(input(Schema.Struct({ id: uuid })))
  .handler(async ({ data }) => {
    const u = await requireUser()
    return Effect.runPromise(getSpaceProgram(data.id, u.id))
  })

export type { FitsNowhere, FitsNowhereCompany } from '#/lib/spaces/fits-nowhere'

/**
 * The companies that fit nowhere: read, matched to no space, and filed in
 * none. Their count and rows, latest check first.
 */
export const listFitsNowhere = createServerFn().handler(async () => {
  await requireUser()
  const { fitsNowhereProgram } = await import('#/lib/spaces/fits-nowhere')
  return Effect.runPromise(fitsNowhereProgram())
})

export type { HistoryRow } from '@spaces/core/standing/history'

/** A space's criteria history, newest first, for its history window. */
export const getSpaceCriteriaHistory = createServerFn()
  .validator(input(Schema.Struct({ spaceId: uuid })))
  .handler(async ({ data }) => {
    await requireUser()
    return Effect.runPromise(spaceCriteriaHistoryProgram(data.spaceId))
  })

export type { SpaceReads } from '@spaces/core/writes/context/space-reads'

/**
 * What the AI reads at a space, for the signed-in member: their own memory
 * and nobody else's.
 */
export const getSpaceReads = createServerFn()
  .validator(input(Schema.Struct({ spaceId: uuid })))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { spaceReadsProgram } =
      await import('@spaces/core/writes/context/space-reads')
    return Effect.runPromise(spaceReadsProgram(data.spaceId, { id: u.id }))
  })

const createSpaceInput = Schema.Struct({
  name: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  parentId: Schema.optional(uuid),
})

export const createSpace = createServerFn({ method: 'POST' })
  .validator(input(createSpaceInput))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const id = await createSpaceRow(data.name, data.parentId ?? null, u.id)
    await db.insert(activity).values({
      actorId: u.id,
      verb: 'space.created',
      subjectEntityId: id,
    })
    const { enqueueSpaceFingerprintsProgram } =
      await import('../spaces/fingerprint')
    await Effect.runPromise(enqueueSpaceFingerprintsProgram([id]))
    return { id }
  })

/**
 * Rename in place: the name changes everywhere it is read; slug and path
 * stay. The space's fingerprint, and those below it, are rebuilt after.
 */
export const renameSpace = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        id: uuid,
        name: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
      }),
    ),
  )
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { renameRecordProgram } =
      await import('@spaces/core/writes/entities/rename')
    const { refingerprintSubtreeProgram } =
      await import('../spaces/fingerprint')
    const { effectFn } = await import('./effect')
    const renamed = await effectFn(renameRecordProgram)(u.id, data)
    await effectFn(refingerprintSubtreeProgram)(data.id).catch(() => undefined)
    return renamed
  })

/**
 * What belongs here, edited in place on the space page. A blank save
 * clears it; each change is one `space.criteria_changed` line. A change
 * answers with `recheck`, the companies a re-check would now ask — the
 * save's toast offers it; an unchanged save answers zero.
 */
export const setSpaceCriteria = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        id: uuid,
        criteria: Schema.String.check(Schema.isMaxLength(1000)),
      }),
    ),
  )
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { setSpaceCriteriaProgram, spaceWriteMessage } =
      await import('@spaces/core/writes/entities/space')
    const { recheckOfferProgram } = await import('../ai/recheck-space')
    const { enqueueSourceEmbed } = await import('../ai/enqueue-embed')
    const { effectFn } = await import('./effect')
    const { reembed, ...saved } = await effectFn(setSpaceCriteriaProgram)(
      u.id,
      data,
    ).catch((failure: unknown) => {
      throw new Error(spaceWriteMessage(failure))
    })
    for (const source of reembed) await enqueueSourceEmbed(source)
    // The save stands even when the count cannot be read: no offer, then.
    const recheck = saved.changed
      ? await effectFn(recheckOfferProgram)(data.id).then(
          (offer) => offer.count,
          () => 0,
        )
      : 0
    return { ...saved, recheck }
  })

/** Archive asks nothing — Restore undoes it. */
export const archiveSpace = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ id: uuid })))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { archiveSpaceProgram, spaceWriteMessage } =
      await import('@spaces/core/writes/entities/space')
    const { effectFn } = await import('./effect')
    try {
      return await effectFn(archiveSpaceProgram)(u.id, data.id)
    } catch (failure) {
      throw new Error(spaceWriteMessage(failure))
    }
  })

export const restoreSpace = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ id: uuid })))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { restoreSpaceProgram, spaceWriteMessage } =
      await import('@spaces/core/writes/entities/space')
    const { enqueueSourceEmbed } = await import('../ai/enqueue-embed')
    const { effectFn } = await import('./effect')
    try {
      const restored = await effectFn(restoreSpaceProgram)(u.id, data.id)
      for (const source of restored.reembed) await enqueueSourceEmbed(source)
      return { spaces: restored.spaces }
    } catch (failure) {
      throw new Error(spaceWriteMessage(failure))
    }
  })

/**
 * Move a space under a new parent, or to the root (`parentId: null`). The
 * lowering half of the sensitivity cache is queued after the commit.
 */
export const moveSpace = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ id: uuid, parentId: Schema.NullOr(uuid) })))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { moveSpaceProgram, spaceWriteMessage } =
      await import('@spaces/core/writes/entities/space')
    const { enqueueRestamp } = await import('../ai/enqueue-restamp')
    const { enqueueSourceEmbed } = await import('../ai/enqueue-embed')
    const { effectFn } = await import('./effect')
    try {
      const moved = await effectFn(moveSpaceProgram)(u.id, data)
      await enqueueRestamp(moved.restamp)
      for (const source of moved.reembed) await enqueueSourceEmbed(source)
      return { moved: moved.moved, from: moved.from, to: moved.to }
    } catch (failure) {
      throw new Error(spaceWriteMessage(failure))
    }
  })

/**
 * "Run now" on a watch: send its run at once, cadence or not. The next
 * cadence tick still fires; an archived space or a stopped plugin is
 * refused, never queued.
 */
export const runWatchNow = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ watchId: uuid })))
  .handler(async ({ data }) => {
    await requireUser()
    const { runWatchNowProgram, WatchRunRefused } =
      await import('@spaces/core/writes/watches/run')
    const { webEnqueue } = await import('../enqueue-live')
    const { effectFn } = await import('./effect')
    try {
      return await effectFn((watchId: string) =>
        runWatchNowProgram(watchId).pipe(Effect.provide(webEnqueue)),
      )(data.watchId)
    } catch (failure) {
      throw new Error(
        failure instanceof WatchRunRefused
          ? failure.message
          : 'Could not run the watch',
      )
    }
  })

export type {
  SpaceSignal,
  SpaceWatching,
  WatchEngine,
  WatchRow,
} from '../spaces/watching'

/** The space page's Watching and What's moving lanes, and the engines to add with. */
export const getSpaceWatching = createServerFn()
  .validator(input(Schema.Struct({ spaceId: uuid })))
  .handler(async ({ data }) => {
    await requireUser()
    const { spaceWatchingProgram } = await import('../spaces/watching')
    const { effectFn } = await import('./effect')
    return effectFn(spaceWatchingProgram)(data.spaceId)
  })

/**
 * Add watch: one `space_watch` row; no cadence is Manual, which runs only
 * on Run now. The same lens twice is refused as "Already watching this".
 */
export const addSpaceWatch = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        spaceId: uuid,
        integrationId: uuid,
        values: plainRecord(Schema.Union([Schema.String, Schema.Boolean])),
        cadenceMinutes: Schema.NullOr(
          Schema.Int.check(Schema.isGreaterThan(0)),
        ),
      }),
    ),
  )
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { addSpaceWatchProgram, addWatchMessage } =
      await import('../spaces/watching')
    const { effectFn } = await import('./effect')
    try {
      return await effectFn(addSpaceWatchProgram)(u.id, data)
    } catch (failure) {
      throw new Error(addWatchMessage(failure))
    }
  })

/**
 * Move here: the chosen companies leave this space for one of its
 * subspaces, an untag and a tag each. The `filed` events and the lowering
 * restamps go after the commit.
 */
export const moveIntoSubspace = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        fromSpaceId: uuid,
        toSpaceId: uuid,
        entityIds: Schema.Array(uuid).check(
          Schema.isMinLength(1),
          Schema.isMaxLength(500),
        ),
      }),
    ),
  )
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { moveHereMessage, moveHereProgram } = await import('../spaces/split')
    const { restampUntagged } = await import('../spaces/tag')
    const { drainEvents } = await import('../events/emit')
    const { effectFn } = await import('./effect')
    const result = await effectFn(moveHereProgram)(u.id, data).catch(
      (failure: unknown) => {
        throw new Error(moveHereMessage(failure))
      },
    )
    if (result.emits.length > 0) await drainEvents()
    for (const entityId of result.moved)
      await restampUntagged(entityId, data.fromSpaceId)
    return { moved: result.moved.length }
  })

const placementInput = input(Schema.Struct({ entityId: uuid, spaceId: uuid }))

/** `Keep`: the app's placement of a record in a space becomes the caller's pin. */
export const pinPlacement = createServerFn({ method: 'POST' })
  .validator(placementInput)
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { pinPlacementProgram, placementMessage } =
      await import('../spaces/placement')
    const { effectFn } = await import('./effect')
    return effectFn(pinPlacementProgram)({ ...data, actorId: u.id }).catch(
      (failure: unknown) => {
        throw new Error(placementMessage(failure))
      },
    )
  })

/** `Wrong`: the app's placement goes, and stays out until the criteria change. */
export const markPlacementWrong = createServerFn({ method: 'POST' })
  .validator(placementInput)
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { markPlacementWrongProgram, placementMessage } =
      await import('../spaces/placement')
    const { effectFn } = await import('./effect')
    return effectFn(markPlacementWrongProgram)({
      ...data,
      actorId: u.id,
    }).catch((failure: unknown) => {
      throw new Error(placementMessage(failure))
    })
  })

/** Mark a pinned company one of a space's five examples, or unmark it. */
export const setPlacementExample = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        entityId: uuid,
        spaceId: uuid,
        isExample: Schema.Boolean,
      }),
    ),
  )
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { setPlacementExampleProgram, placementMessage } =
      await import('../spaces/placement')
    const { effectFn } = await import('./effect')
    return effectFn(setPlacementExampleProgram)({
      ...data,
      actorId: u.id,
    }).catch((failure: unknown) => {
      throw new Error(placementMessage(failure))
    })
  })
