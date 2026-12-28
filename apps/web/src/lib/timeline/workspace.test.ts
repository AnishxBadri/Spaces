import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { teamLine } from '#/lib/today/team'

/**
 * Today's Team activity, read through the program and printed by `teamLine`:
 * each sentence names what its verb acted on, and a private note's title or
 * a private file's name reaches only a reader who may open it.
 * - Dynamic imports: the harness points `DATABASE_URL` at this worker's
 *   database before `@spaces/db` loads.
 */

const aPartner = async (name: string) => {
  const { db } = await import('@spaces/db')
  const { user } = await import('@spaces/db/schema/auth')
  const row = (
    await db
      .insert(user)
      .values({
        id: randomUUID(),
        name,
        email: `${randomUUID()}@fund.example`,
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning({ id: user.id })
  ).at(0)
  if (!row) throw new Error('no partner')
  return row.id
}

const anEntity = async (
  kind: 'company' | 'space' | 'note' | 'document',
  name: string,
) => {
  const { db } = await import('@spaces/db')
  const { entity } = await import('@spaces/db/schema')
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('no entity')
  return row.id
}

const aLine = async (values: {
  actorId: string
  verb: string
  subjectEntityId: string
  objectEntityId?: string
  meta?: { [k: string]: string }
}) => {
  const { db } = await import('@spaces/db')
  const { activity } = await import('@spaces/db/schema/activity')
  await db.insert(activity).values({ meta: {}, ...values })
}

const linesFor = async (viewerId: string) => {
  const { workspaceActivityProgram } = await import('./workspace')
  const rows = await Effect.runPromise(
    workspaceActivityProgram({ id: viewerId }),
  )
  return rows.map(teamLine)
}

describe('Today’s Team activity', () => {
  it('says which space a record went into and came out of', async () => {
    const author = await aPartner('Ines Moravec')
    const co = await anEntity('company', 'Quillon Labs')
    const space = await anEntity('space', 'Climate sweep')
    await aLine({
      actorId: author,
      verb: 'space.tagged',
      subjectEntityId: co,
      objectEntityId: space,
    })
    await aLine({
      actorId: author,
      verb: 'space.untagged',
      subjectEntityId: co,
      objectEntityId: space,
    })
    const lines = await linesFor(author)
    expect(lines).toContain('Ines Moravec added Quillon Labs to Climate sweep')
    expect(lines).toContain(
      'Ines Moravec took Quillon Labs out of Climate sweep',
    )
  })

  it('names a note written on no record as the note, and leaves a private one out of a teammate’s feed', async () => {
    const { db } = await import('@spaces/db')
    const { note } = await import('@spaces/db/schema')
    const author = await aPartner('Ines Moravec')
    const teammate = await aPartner('Bram Okonkwo')
    const id = await anEntity('note', 'Quillon exit worries')
    await db.insert(note).values({
      entityId: id,
      title: 'Quillon exit worries',
      authorId: author,
      visibility: 'private',
    })
    await aLine({ actorId: author, verb: 'note.created', subjectEntityId: id })

    expect(await linesFor(author)).toContain(
      'Ines Moravec wrote Quillon exit worries',
    )
    const theirs = await linesFor(teammate)
    expect(theirs.some((line) => line.startsWith('Ines Moravec wrote'))).toBe(
      false,
    )
    expect(JSON.stringify(theirs)).not.toContain('Quillon exit worries')
  })

  it('names a private file filed under a record to who may open it, and leaves the line out for a teammate', async () => {
    const { db } = await import('@spaces/db')
    const { document } = await import('@spaces/db/schema')
    const author = await aPartner('Ines Moravec')
    const teammate = await aPartner('Bram Okonkwo')
    const co = await anEntity('company', 'Quillon Labs')
    const doc = await anEntity('document', 'quillon-side-letter.pdf')
    await db.insert(document).values({
      entityId: doc,
      filename: 'quillon-side-letter.pdf',
      mime: 'application/pdf',
      sizeBytes: 2048,
      visibility: 'private',
      authorId: author,
    })
    await aLine({
      actorId: author,
      verb: 'document.filed',
      subjectEntityId: co,
      objectEntityId: doc,
      meta: { filename: 'quillon-side-letter.pdf' },
    })

    expect(await linesFor(author)).toContain(
      'Ines Moravec filed quillon-side-letter.pdf under Quillon Labs',
    )
    const theirs = await linesFor(teammate)
    expect(theirs.some((line) => line.startsWith('Ines Moravec filed'))).toBe(
      false,
    )
    expect(JSON.stringify(theirs)).not.toContain('side-letter')
  })
})
