import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

/**
 * A filed document's name on a record's History follows canRead: a file
 * private to its author never names itself to a teammate, by its current
 * filename or by the one its activity row kept. A deleted file has no row
 * left to read, so its line keeps the name it was deleted under.
 * - Dynamic imports: the harness points `DATABASE_URL` at this worker's
 *   database before `@spaces/db` loads.
 */

const aTeammate = async () => {
  const { db } = await import('@spaces/db')
  const { user } = await import('@spaces/db/schema/auth')
  const row = (
    await db
      .insert(user)
      .values({
        id: randomUUID(),
        name: 'Tamsin Okafor',
        email: `${randomUUID()}@fund.example`,
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning({ id: user.id })
  ).at(0)
  if (!row) throw new Error('no teammate')
  return row.id
}

const aCompany = async (name: string) => {
  const { db } = await import('@spaces/db')
  const { entity } = await import('@spaces/db/schema')
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('no company')
  return row.id
}

/** A document filed under `companyId` by `authorId`, with its activity row. */
const aFiledDocument = async (
  companyId: string,
  filename: string,
  visibility: 'private' | 'shared',
  authorId: string,
) => {
  const { db } = await import('@spaces/db')
  const { document, entity } = await import('@spaces/db/schema')
  const { activity } = await import('@spaces/db/schema/activity')
  const ent = (
    await db
      .insert(entity)
      .values({ kind: 'document', canonicalName: filename })
      .returning({ id: entity.id })
  ).at(0)
  if (!ent) throw new Error('no document')
  await db.insert(document).values({
    entityId: ent.id,
    filename,
    mime: 'application/pdf',
    sizeBytes: 2048,
    visibility,
    authorId,
  })
  await db.insert(activity).values({
    actorId: authorId,
    verb: 'document.filed',
    subjectEntityId: companyId,
    objectEntityId: ent.id,
    meta: { filename, kind: 'other', targets: 1 },
  })
  return ent.id
}

const timelineOf = async (companyId: string, viewerId: string) => {
  const { recordTimelineProgram } = await import('./record')
  return Effect.runPromise(recordTimelineProgram(companyId, { id: viewerId }))
}

const filedRow = <T extends { type: string }>(
  items: ReadonlyArray<T>,
  verb: string,
) => items.find((i) => i.type === 'macro' && 'verb' in i && i.verb === verb)

describe('a filed document’s name on History', () => {
  it('hides a private file from a teammate and shows it to its author', async () => {
    const author = FIXTURE_ACTOR.id
    const teammate = await aTeammate()
    const company = await aCompany('Halvard Robotics')
    await aFiledDocument(
      company,
      'halvard-term-sheet-v3.pdf',
      'private',
      author,
    )

    const theirs = await timelineOf(company, teammate)
    const row = filedRow(theirs, 'document.filed')
    expect(row).toBeTruthy()
    expect(JSON.stringify(row)).not.toContain('halvard-term-sheet-v3')
    expect(JSON.stringify(theirs)).not.toContain('halvard-term-sheet-v3')

    const mine = await timelineOf(company, author)
    expect(JSON.stringify(filedRow(mine, 'document.filed'))).toContain(
      'halvard-term-sheet-v3.pdf',
    )
  })

  it('names a shared file to everyone', async () => {
    const teammate = await aTeammate()
    const company = await aCompany('Brindle Bio')
    await aFiledDocument(
      company,
      'brindle-deck.pdf',
      'shared',
      FIXTURE_ACTOR.id,
    )
    for (const viewer of [FIXTURE_ACTOR.id, teammate])
      expect(
        JSON.stringify(
          filedRow(await timelineOf(company, viewer), 'document.filed'),
        ),
      ).toContain('brindle-deck.pdf')
  })

  it('keeps a deleted file’s name on its line', async () => {
    const { db } = await import('@spaces/db')
    const { activity } = await import('@spaces/db/schema/activity')
    const teammate = await aTeammate()
    const company = await aCompany('Quillon Energy')
    // No document row: the file is gone and only its activity names it.
    await db.insert(activity).values({
      actorId: FIXTURE_ACTOR.id,
      verb: 'document.deleted',
      subjectEntityId: company,
      objectEntityId: null,
      meta: { filename: 'quillon-old-model.xlsx' },
    })
    for (const viewer of [FIXTURE_ACTOR.id, teammate])
      expect(
        JSON.stringify(
          filedRow(await timelineOf(company, viewer), 'document.deleted'),
        ),
      ).toContain('quillon-old-model.xlsx')
  })

  it('names the file exactly when canRead says the viewer may read it', async () => {
    const { canRead } = await import('@spaces/core/read-policy')
    const author = FIXTURE_ACTOR.id
    const other = await aTeammate()
    for (const visibility of ['private', 'shared'] as const) {
      const company = await aCompany(`Marrow ${visibility}`)
      const filename = `marrow-${visibility}-${randomUUID().slice(0, 8)}.pdf`
      await aFiledDocument(company, filename, visibility, author)
      for (const viewer of [author, other]) {
        const shown = JSON.stringify(
          await timelineOf(company, viewer),
        ).includes(filename)
        expect({ visibility, viewer, shown }).toEqual({
          visibility,
          viewer,
          shown: canRead({ id: viewer }, { visibility, authorId: author }),
        })
      }
    }
  })
})
