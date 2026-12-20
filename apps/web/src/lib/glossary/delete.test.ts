import { describe, expect, it } from 'vitest'

/**
 * A refused term delete reaches the space page as one plain line, never the
 * registry's reason and never an empty message. Imports are dynamic:
 * `@spaces/db` builds its pool from `DATABASE_URL`, which the setup file
 * rewrites per file.
 */
describe('termDeleteMessage', () => {
  it('says a blocked delete in plain words, without the registry’s reason', async () => {
    const { Blocked } = await import('@spaces/core/writes/entities/delete')
    const { ENTITY_REFS } = await import('@spaces/db/entity-refs')
    const { termDeleteMessage } = await import('./delete')
    const ref = ENTITY_REFS.find((r) => r.key === 'term.space')
    if (ref?.del.kind !== 'block') throw new Error('expected a block')

    const line = termDeleteMessage(
      new Blocked({ key: ref.key, reason: ref.del.reason }),
    )
    expect(line).toBe("Something still uses this term, so it can't be deleted.")
    expect(line).not.toContain(ref.del.reason)
  })
})
