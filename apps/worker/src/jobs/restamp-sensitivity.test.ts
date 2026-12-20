import { randomUUID } from 'node:crypto'
import { Cause, Effect, Exit, Option, Result } from 'effect'
import { eq } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { describe, expect, it, vi } from 'vitest'
import { decodeJobData } from '../job-data'
import { db } from '@spaces/db'
import { chunk, entity } from '@spaces/db/schema'
import { QUEUES } from '@spaces/core/queue/names'
import {
  restampSensitivity,
  runRestampSensitivity,
} from './restamp-sensitivity'

/**
 * sensitivity.restamp's wrapper view: the payload, the ledger ref, and that a
 * run writes what the live resolver says. Which write paths send it is
 * asserted beside them (apps/web's restamp suite).
 */

async function aDocWithChunk(sensitiveFlag: boolean, stamped: boolean) {
  const row = (
    await db
      .insert(entity)
      .values({
        kind: 'document',
        canonicalName: 'memo.pdf',
        sensitive: sensitiveFlag,
      })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('entity insert returned nothing')
  // A stamped fixture row: the job is what corrects it.
  await db.insert(chunk).values({
    entityId: row.id,
    sourceKind: 'document',
    sourceKey: '',
    idx: 0,
    text: 'memo',
    sensitive: stamped,
  })
  return row.id
}

const stampOf = async (entityId: string) =>
  (
    await db
      .select({ sensitive: chunk.sensitive })
      .from(chunk)
      .where(eq(chunk.entityId, entityId))
  ).map((r) => r.sensitive)

describe('sensitivity.restamp', () => {
  it('is registered on its own queue, keyed to the entity for the ledger', () => {
    expect(restampSensitivity.name).toBe(QUEUES.restampSensitivity)
    const id = randomUUID()
    expect(restampSensitivity.refs?.({ entityId: id })).toEqual({
      entityId: id,
    })
    expect(
      Result.isSuccess(
        decodeJobData(restampSensitivity.schema, { entityId: 'x' }),
      ),
    ).toBe(false)
  })

  it('lowers a stale stamp when nothing keeps the entity sensitive', async () => {
    const id = await aDocWithChunk(false, true)
    await Effect.runPromise(runRestampSensitivity({ entityId: id }))
    expect(await stampOf(id)).toEqual([false])
  })

  it('keeps the stamp when the entity is still sensitive', async () => {
    const id = await aDocWithChunk(true, true)
    await Effect.runPromise(runRestampSensitivity({ entityId: id }))
    expect(await stampOf(id)).toEqual([true])
  })

  it('{ all: true } restamps every entity still stamped, with no ledger entity', async () => {
    expect(restampSensitivity.refs?.({ all: true })).toEqual({})
    const stale = await aDocWithChunk(false, true)
    const held = await aDocWithChunk(true, true)
    await Effect.runPromise(runRestampSensitivity({ all: true }))
    expect(await stampOf(stale)).toEqual([false])
    expect(await stampOf(held)).toEqual([true])
  })

  it('completes when the entity is gone', async () => {
    await expect(
      Effect.runPromise(runRestampSensitivity({ entityId: randomUUID() })),
    ).resolves.toBeUndefined()
  })

  it("records the driver's own words when the sensitivity read fails", async () => {
    // Shaped as drizzle throws it: the SQL outside, the driver's error inside.
    const driver = Object.assign(
      new Error('relation "entity" does not exist'),
      { code: '42P01', severity: 'ERROR' },
    )
    const select = vi.spyOn(db, 'select').mockImplementation(() => {
      throw new DrizzleQueryError(
        'select "sensitive" from "entity"',
        [],
        driver,
      )
    })
    try {
      const exit = await Effect.runPromiseExit(
        runRestampSensitivity({ entityId: randomUUID() }),
      )
      const failure = Exit.isFailure(exit)
        ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
        : undefined
      expect(failure).toMatchObject({
        _tag: 'JobRetryable',
        reason:
          'Could not resolve sensitivity: relation "entity" does not exist',
      })
    } finally {
      select.mockRestore()
    }
  })
})
