import { createServerFn } from '@tanstack/react-start'
import { Schema } from 'effect'
import { requireUser } from './shared'
import { input } from './input'
import { taskListFields, taskReadOf } from '#/lib/tasks/filter'

export type { TaskFacets } from '#/lib/tasks/facets'

/** The Tasks Filter panel's counts, under the list's own fields. */
export const listTaskFacets = createServerFn()
  .validator(input(Schema.Struct(taskListFields)))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { taskFacetsProgram } = await import('#/lib/tasks/facets')
    const { effectFn } = await import('./effect')
    return effectFn(taskFacetsProgram)(taskReadOf(data, u.id))
  })
