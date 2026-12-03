import { describe, expect, it } from 'vitest'
import {
  blocksToMarkdown,
  noteBodyFromMarkdown,
} from '@spaces/core/notes/markdown-blocks'
import { openedNoteBody } from './opened-body'

/**
 * The document a note opens with, from the columns `getNote` reads. A note
 * written with text and no document (by SQL, an import, a tool) opens
 * showing its text; a note the app wrote opens with what it stored.
 * Imports of `@spaces/db` are dynamic: it builds its pool from
 * `DATABASE_URL` at import time, and the test setup rewrites it per file.
 */

const TEXT = [
  '## Flent diligence',
  '',
  'Thermosiphon cooling, **two** pilots signed.',
  '',
  '- Pilot one: Lisbon',
  '- Pilot two: Porto',
].join('\n')

/** A note row as SQL writes it: text only, the document column untouched. */
async function noteWithTextOnly(bodyJson?: []): Promise<string> {
  const { db } = await import('@spaces/db')
  const { entity, note } = await import('@spaces/db/schema')
  const { user } = await import('@spaces/db/schema/auth')
  const author = (await db.select({ id: user.id }).from(user).limit(1)).at(0)
  if (!author) throw new Error('the seed has no user')
  const ent = (
    await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: 'Flent', createdBy: author.id })
      .returning({ id: entity.id })
  ).at(0)
  if (!ent) throw new Error('entity insert returned no row')
  await db.insert(note).values({
    entityId: ent.id,
    title: 'Flent',
    bodyMd: TEXT,
    authorId: author.id,
    ...(bodyJson ? { bodyJson } : {}),
  })
  return ent.id
}

/** The body columns as `getNote` reads them. */
async function readBody(id: string) {
  const { db } = await import('@spaces/db')
  const { note } = await import('@spaces/db/schema')
  const { eq } = await import('drizzle-orm')
  const row = (
    await db
      .select({ bodyJson: note.bodyJson, bodyMd: note.bodyMd })
      .from(note)
      .where(eq(note.entityId, id))
  ).at(0)
  if (!row) throw new Error('note not found')
  return row
}

describe('the document a note opens with', () => {
  it('converts the text of a note with no stored document', async () => {
    const row = await readBody(await noteWithTextOnly())
    expect(row.bodyJson).toBeNull()

    const opened = openedNoteBody(row)
    expect(opened).toEqual(noteBodyFromMarkdown(TEXT).bodyJson)
    const md = blocksToMarkdown(opened ?? [])
    expect(md).toContain('Thermosiphon cooling, **two** pilots signed.')
    expect(md).toContain('- Pilot two: Porto')
  })

  it('treats an empty stored document as none', async () => {
    const row = await readBody(await noteWithTextOnly([]))
    expect(row.bodyJson).toEqual([])
    expect(openedNoteBody(row)).toEqual(noteBodyFromMarkdown(TEXT).bodyJson)
  })

  it('opens a stored document as stored, whatever the text says', () => {
    const stored = [{ type: 'paragraph', content: [], children: [] }]
    expect(openedNoteBody({ bodyJson: stored, bodyMd: TEXT })).toBe(stored)
  })

  it('leaves a note with neither empty', () => {
    expect(openedNoteBody({ bodyJson: null, bodyMd: '' })).toBeNull()
    expect(openedNoteBody({ bodyJson: [], bodyMd: '  \n' })).toEqual([])
  })
})
