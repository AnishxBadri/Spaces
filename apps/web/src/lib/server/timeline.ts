import { createServerFn } from '@tanstack/react-start'
import { Effect, Schema } from 'effect'
import { recordTimelineProgram } from '../timeline/record'
import { requireUser } from './shared'
import { input } from './input'

const uuid = Schema.String.check(Schema.isUUID())

/**
 * The timeline server fns. The merged record timeline is its own program;
 * this barrel-exported file holds the auth check and the `Effect.runPromise`
 * seam, and nothing Effect-shaped escapes it.
 */

export const getRecordTimeline = createServerFn()
  .validator(input(Schema.Struct({ entityId: uuid })))
  .handler(async ({ data }) => {
    const viewer = await requireUser()
    return Effect.runPromise(recordTimelineProgram(data.entityId, viewer))
  })

/** Workspace-wide recent activity — the Today page's feed. */
export const getWorkspaceActivity = createServerFn().handler(async () => {
  const viewer = await requireUser()
  const { workspaceActivityProgram } = await import('../timeline/workspace')
  return Effect.runPromise(workspaceActivityProgram(viewer))
})
