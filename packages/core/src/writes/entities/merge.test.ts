import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'

/**
 * Integration test against the test database. Builds two companies with
 * aliases, a mention link, a space tag, and a candidate — merges — then
 * asserts every repoint, the redirect, and the snapshot.
 */
describe('mergeEntities', () => {
  it('repoints everything, redirects the loser, snapshots the lot', async () => {
    const { resolveEntity } = await import('./resolve')
    const { addIdentityValue } = await import('../attributes/identity-values')
    const { mergeEntities } = await import('./merge')
    const { db } = await import('@spaces/db')
    const {
      attributeEvent,
      duplicateCandidate,
      entity,
      entityAlias,
      entitySpace,
      link,
      mergeEvent,
      space,
    } = await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq, or } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    expect(actor).toBeTruthy()

    // Winner and loser with distinct domains.
    const winner = await resolveEntity({
      kind: 'company',
      name: `MergeCo ${tag}`,
      keys: { domain: `mergeco-${tag}.com` },
      source: { class: 'manual' },
    })
    const loser = await resolveEntity({
      kind: 'company',
      name: `MergeCo ${tag} Pvt Ltd`,
      keys: { domain: `mergeco-${tag}.in` },
      source: { class: 'manual' },
    })
    // Fuzzy sweep should already have suggested this pair.
    const [a, b] =
      winner.entityId < loser.entityId
        ? [winner.entityId, loser.entityId]
        : [loser.entityId, winner.entityId]
    const [candidate] = await db
      .select()
      .from(duplicateCandidate)
      .where(
        and(
          eq(duplicateCandidate.entityA, a),
          eq(duplicateCandidate.entityB, b),
        ),
      )
    expect(candidate).toBeTruthy()

    // Loser gets: a space tag, an inbound mention link, stage attr.
    const [spc] = await db
      .insert(entity)
      .values({ kind: 'space', canonicalName: `TestSpace ${tag}` })
      .returning({ id: entity.id })
    await db.insert(space).values({
      entityId: spc.id,
      slug: `testspace_${tag}`,
      path: `testspace_${tag}`,
    })
    await db.insert(entitySpace).values({
      entityId: loser.entityId,
      spaceId: spc.id,
      source: 'manual',
    })
    const [noteEnt] = await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: `TestNote ${tag}` })
      .returning({ id: entity.id })
    await db.insert(link).values({
      fromEntityId: noteEnt.id,
      toEntityId: loser.entityId,
      relation: 'mentions',
      source: 'extracted',
    })
    await db
      .update(entity)
      .set({ values: { funding_stage: 'seed' } })
      .where(eq(entity.id, loser.entityId))

    // Merge.
    const { mergeEventId } = await mergeEntities({
      winnerId: winner.entityId,
      loserId: loser.entityId,
      mergedBy: actor.id,
      candidateId: candidate.id,
    })

    // Loser redirects.
    const [loserRow] = await db
      .select({ mergedIntoId: entity.mergedIntoId })
      .from(entity)
      .where(eq(entity.id, loser.entityId))
    expect(loserRow.mergedIntoId).toBe(winner.entityId)

    // Domain alias moved: winner now owns both domains.
    const winnerDomains = await db
      .select({ valueNorm: entityAlias.valueNorm })
      .from(entityAlias)
      .where(
        and(
          eq(entityAlias.entityId, winner.entityId),
          eq(entityAlias.kind, 'domain'),
        ),
      )
    expect(winnerDomains.map((d) => d.valueNorm).sort()).toEqual(
      [`mergeco-${tag}.com`, `mergeco-${tag}.in`].sort(),
    )

    // Mention link repointed.
    const [movedLink] = await db
      .select()
      .from(link)
      .where(
        and(
          eq(link.fromEntityId, noteEnt.id),
          eq(link.toEntityId, winner.entityId),
        ),
      )
    expect(movedLink).toBeTruthy()

    // Space tag repointed.
    const [movedTag] = await db
      .select()
      .from(entitySpace)
      .where(
        and(
          eq(entitySpace.entityId, winner.entityId),
          eq(entitySpace.spaceId, spc.id),
        ),
      )
    expect(movedTag).toBeTruthy()

    // Null value filled from loser.
    const [wEnt] = await db
      .select({ values: entity.values })
      .from(entity)
      .where(eq(entity.id, winner.entityId))
    expect(wEnt.values.funding_stage).toBe('seed')

    // …and the fill is logged as the system's rewrite through the merge
    // door — never as the merging user's edit.
    const [fillEvent] = await db
      .select()
      .from(attributeEvent)
      .where(
        and(
          eq(attributeEvent.entityId, winner.entityId),
          eq(attributeEvent.attrSlug, 'funding_stage'),
        ),
      )
    expect(fillEvent).toBeTruthy()
    expect(fillEvent.actorType).toBe('system')
    expect(fillEvent.actorId).toBeNull()
    expect(fillEvent.source).toBe('merge')
    expect(fillEvent.to).toBe('seed')

    // Candidate closed; no open candidates left on the pair.
    const openLeft = await db
      .select()
      .from(duplicateCandidate)
      .where(
        and(
          or(
            eq(duplicateCandidate.entityA, loser.entityId),
            eq(duplicateCandidate.entityB, loser.entityId),
          ),
          eq(duplicateCandidate.status, 'open'),
        ),
      )
    expect(openLeft.length).toBe(0)

    // Snapshot recorded the moves.
    const [event] = await db
      .select()
      .from(mergeEvent)
      .where(eq(mergeEvent.id, mergeEventId))
    const snap = event.snapshot
    expect(snap.some((s) => s.table === 'entity_alias')).toBe(true)
    expect(snap.some((s) => s.table === 'link')).toBe(true)
    expect(snap.some((s) => s.table === 'entity_space')).toBe(true)

    // Resolving the loser's domain now attaches to the winner.
    const reResolved = await resolveEntity({
      kind: 'company',
      keys: { domain: `mergeco-${tag}.in` },
      source: { class: 'import' },
    })
    expect(reResolved.action).toBe('attached')
    expect(reResolved.entityId).toBe(winner.entityId)

    // Adding winner's own domain back reports already_own via redirect.
    const own = await addIdentityValue({
      entityId: loser.entityId,
      key: 'domain',
      value: `mergeco-${tag}.com`,
      actor: { type: 'user', id: actor.id },
    })
    expect(own.outcome).toBe('already_own')
  })

  it('generic strategies: repoint-or-drop collides on composite and id PKs, repoint is plain', async () => {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { db } = await import('@spaces/db')
    const { entity, entitySpace, mergeEvent, signal, space } =
      await import('@spaces/db/schema')
    const { task, taskEntity } = await import('@spaces/db/schema/tasks')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq, inArray } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    expect(actor).toBeTruthy()

    const winner = await resolveEntity({
      kind: 'company',
      name: `MergeCo ${tag} W`,
      keys: { domain: `mergeco-w-${tag}.com` },
      source: { class: 'manual' },
    })
    const loser = await resolveEntity({
      kind: 'company',
      name: `MergeCo ${tag} L`,
      keys: { domain: `mergeco-l-${tag}.com` },
      source: { class: 'manual' },
    })

    // Composite-PK collision: both tagged in the same space.
    const [spc] = await db
      .insert(entity)
      .values({ kind: 'space', canonicalName: `TestSpace ${tag}` })
      .returning({ id: entity.id })
    await db.insert(space).values({
      entityId: spc.id,
      slug: `testspace_${tag}`,
      path: `testspace_${tag}`,
    })
    await db.insert(entitySpace).values([
      { entityId: winner.entityId, spaceId: spc.id, source: 'manual' },
      { entityId: loser.entityId, spaceId: spc.id, source: 'manual' },
    ])

    // Id-PK collision (shared task) + plain repoint (loser-only task).
    const [shared] = await db
      .insert(task)
      .values({
        content: `shared ${tag}`,
        assigneeId: actor.id,
        createdBy: actor.id,
      })
      .returning({ id: task.id })
    const [loserOnly] = await db
      .insert(task)
      .values({
        content: `loser ${tag}`,
        assigneeId: actor.id,
        createdBy: actor.id,
      })
      .returning({ id: task.id })
    await db.insert(taskEntity).values([
      { taskId: shared.id, entityId: winner.entityId },
      { taskId: shared.id, entityId: loser.entityId },
      { taskId: loserOnly.id, entityId: loser.entityId },
    ])

    // Plain repoint.
    const [sig] = await db
      .insert(signal)
      .values({ entityId: loser.entityId, source: 'test', payload: { tag } })
      .returning({ id: signal.id })

    try {
      const { mergeEventId } = await mergeEntities({
        winnerId: winner.entityId,
        loserId: loser.entityId,
        mergedBy: actor.id,
      })

      // Space: one row, the winner's.
      const tags = await db
        .select()
        .from(entitySpace)
        .where(eq(entitySpace.spaceId, spc.id))
      expect(tags.map((t) => t.entityId)).toEqual([winner.entityId])

      // Tasks: shared task links the winner once; loser-only task moved.
      const sharedLinks = await db
        .select()
        .from(taskEntity)
        .where(eq(taskEntity.taskId, shared.id))
      expect(sharedLinks.map((t) => t.entityId)).toEqual([winner.entityId])
      const moved = await db
        .select()
        .from(taskEntity)
        .where(
          and(
            eq(taskEntity.taskId, loserOnly.id),
            eq(taskEntity.entityId, winner.entityId),
          ),
        )
      expect(moved.length).toBe(1)

      // Signal followed the record.
      const [s] = await db
        .select({ entityId: signal.entityId })
        .from(signal)
        .where(eq(signal.id, sig.id))
      expect(s.entityId).toBe(winner.entityId)

      // Snapshot says what happened, labelled by table.
      const [event] = await db
        .select({ snapshot: mergeEvent.snapshot })
        .from(mergeEvent)
        .where(eq(mergeEvent.id, mergeEventId))
      const snap = event.snapshot
      const of = (table: string) =>
        snap
          .filter((e) => e.table === table)
          .map((e) => e.action)
          .sort()
      expect(of('entity_space')).toEqual(['dropped'])
      expect(of('task_entity')).toEqual(['dropped', 'repointed'])
      expect(of('signal')).toEqual(['repointed'])
    } finally {
      await db.delete(signal).where(eq(signal.id, sig.id))
      await db
        .delete(taskEntity)
        .where(inArray(taskEntity.taskId, [shared.id, loserOnly.id]))
      await db.delete(task).where(inArray(task.id, [shared.id, loserOnly.id]))
    }
  })

  it('repoints chunks from loser to winner (SPA-102)', async () => {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { db } = await import('@spaces/db')
    const { chunk, mergeEvent } = await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { eq } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    expect(actor).toBeTruthy()

    const winner = await resolveEntity({
      kind: 'company',
      name: `ChunkCo ${tag} W`,
      keys: { domain: `chunkco-w-${tag}.com` },
      source: { class: 'manual' },
    })
    const loser = await resolveEntity({
      kind: 'company',
      name: `ChunkCo ${tag} L`,
      keys: { domain: `chunkco-l-${tag}.com` },
      source: { class: 'manual' },
    })

    // The loser's chunked attribute text — the shape a close_reason chunk
    // takes on a deal, on a kind the executor merges today.
    const loserChunks = await db
      .insert(chunk)
      .values(
        ['Passed: too early.', 'Revisit at Series A.'].map((text, idx) => ({
          entityId: loser.entityId,
          sourceKind: 'attribute' as const,
          sourceKey: 'description',
          idx,
          text,
        })),
      )
      .returning({ id: chunk.id })

    const { mergeEventId } = await mergeEntities({
      winnerId: winner.entityId,
      loserId: loser.entityId,
      mergedBy: actor.id,
    })

    const onLoser = await db
      .select({ id: chunk.id })
      .from(chunk)
      .where(eq(chunk.entityId, loser.entityId))
    expect(onLoser).toEqual([])
    const onWinner = await db
      .select({ id: chunk.id, idx: chunk.idx })
      .from(chunk)
      .where(eq(chunk.entityId, winner.entityId))
    expect(onWinner.map((c) => c.id).sort()).toEqual(
      loserChunks.map((c) => c.id).sort(),
    )

    const [event] = await db
      .select({ snapshot: mergeEvent.snapshot })
      .from(mergeEvent)
      .where(eq(mergeEvent.id, mergeEventId))
    expect(
      event.snapshot
        .filter((e) => e.table === 'chunk')
        .map((e) => e.action)
        .sort(),
    ).toEqual(['repointed', 'repointed'])
  })

  it("keeps the winner's chunks of a source both sides hold, drops the loser's, and moves the rest (SPA-132)", async () => {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { db } = await import('@spaces/db')
    const { chunk, mergeEvent } = await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { asc, eq } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const winner = await resolveEntity({
      kind: 'company',
      name: `ClashCo ${tag} W`,
      keys: { domain: `clashco-w-${tag}.com` },
      source: { class: 'manual' },
    })
    const loser = await resolveEntity({
      kind: 'company',
      name: `ClashCo ${tag} L`,
      keys: { domain: `clashco-l-${tag}.com` },
      source: { class: 'manual' },
    })
    const attrChunk = (
      entityId: string,
      sourceKey: string,
      idx: number,
      text: string,
    ) => ({
      entityId,
      sourceKind: 'attribute' as const,
      sourceKey,
      idx,
      text,
    })

    // Both sides chunked the same attribute — a plain repoint would put two
    // (winner, attribute, 'description', 0) rows on the unique index.
    const [kept] = await db
      .insert(chunk)
      .values(attrChunk(winner.entityId, 'description', 0, 'Winner says.'))
      .returning({ id: chunk.id })
    const clashing = await db
      .insert(chunk)
      .values([
        attrChunk(loser.entityId, 'description', 0, 'Loser says.'),
        attrChunk(loser.entityId, 'description', 1, 'Loser goes on.'),
      ])
      .returning({ id: chunk.id })
    // …and one only the loser has, which fills the gap like its value does.
    const [moved] = await db
      .insert(chunk)
      .values(attrChunk(loser.entityId, 'thesis', 0, 'Only the loser.'))
      .returning({ id: chunk.id })

    const { mergeEventId } = await mergeEntities({
      winnerId: winner.entityId,
      loserId: loser.entityId,
      mergedBy: actor.id,
    })

    const onWinner = await db
      .select({ id: chunk.id, key: chunk.sourceKey, text: chunk.text })
      .from(chunk)
      .where(eq(chunk.entityId, winner.entityId))
      .orderBy(asc(chunk.sourceKey), asc(chunk.idx))
    expect(onWinner).toEqual([
      { id: kept.id, key: 'description', text: 'Winner says.' },
      { id: moved.id, key: 'thesis', text: 'Only the loser.' },
    ])
    expect(
      await db
        .select({ id: chunk.id })
        .from(chunk)
        .where(eq(chunk.entityId, loser.entityId)),
    ).toEqual([])

    const [event] = await db
      .select({ snapshot: mergeEvent.snapshot })
      .from(mergeEvent)
      .where(eq(mergeEvent.id, mergeEventId))
    const chunkEntries = event.snapshot.filter((e) => e.table === 'chunk')
    expect(
      chunkEntries
        .filter((e) => e.action === 'dropped')
        .map((e) => e.pk.id)
        .sort(),
    ).toEqual(clashing.map((c) => c.id).sort())
    expect(
      chunkEntries.filter((e) => e.action === 'repointed').map((e) => e.pk.id),
    ).toEqual([moved.id])
    // The dropped row is kept for the record, text and all.
    expect(chunkEntries.find((e) => e.action === 'dropped')?.old).toMatchObject(
      { entityId: loser.entityId, sourceKey: 'description' },
    )
  })

  it('repoints referred_by on every deal that named the loser', async () => {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { setValues } = await import('../attributes/values')
    const { db } = await import('@spaces/db')
    const { attributeEvent, entity, link } = await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    expect(actor).toBeTruthy()

    // Two records of the same person; the deal named the one that loses.
    const winner = await resolveEntity({
      kind: 'person',
      name: `Referrer ${tag}`,
      keys: { email: `referrer-w-${tag}@example.test` },
      source: { class: 'manual' },
    })
    const loser = await resolveEntity({
      kind: 'person',
      name: `Referrer ${tag} (dup)`,
      keys: { email: `referrer-l-${tag}@example.test` },
      source: { class: 'manual' },
    })
    const [dealEnt] = await db
      .insert(entity)
      .values({ kind: 'deal', canonicalName: `ReferredDeal ${tag}` })
      .returning({ id: entity.id })
    await setValues({
      entityId: dealEnt.id,
      patch: { source: 'referral', referred_by: loser.entityId },
      actor: { type: 'user', id: actor.id },
    })

    await mergeEntities({
      winnerId: winner.entityId,
      loserId: loser.entityId,
      mergedBy: actor.id,
    })

    // The value lives in values jsonb, so the repoint is the referrers'
    // pass over inbound reference links — not an ENTITY_REFS column.
    const [deal] = await db
      .select({ values: entity.values })
      .from(entity)
      .where(eq(entity.id, dealEnt.id))
    expect(deal.values.referred_by).toBe(winner.entityId)

    const refLinks = await db
      .select()
      .from(link)
      .where(
        and(
          eq(link.fromEntityId, dealEnt.id),
          eq(link.relation, 'references'),
          eq(link.attrSlug, 'referred_by'),
        ),
      )
    expect(refLinks.map((l) => l.toEntityId)).toEqual([winner.entityId])

    // …and the rewrite is the system's, through the merge door.
    const [repointEvent] = await db
      .select()
      .from(attributeEvent)
      .where(
        and(
          eq(attributeEvent.entityId, dealEnt.id),
          eq(attributeEvent.attrSlug, 'referred_by'),
          eq(attributeEvent.source, 'merge'),
        ),
      )
    expect(repointEvent).toBeTruthy()
    expect(repointEvent.actorType).toBe('system')
    expect(repointEvent.from).toBe(loser.entityId)
    expect(repointEvent.to).toBe(winner.entityId)
  })

  it("repoints every person's companies when two companies merge", async () => {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { setValues } = await import('../attributes/values')
    const { db } = await import('@spaces/db')
    const { attributeEvent, entity, link } = await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq, inArray } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const company = async (name: string) =>
      (
        await resolveEntity({
          kind: 'company',
          name: `${name} ${tag}`,
          keys: { domain: `${name.toLowerCase()}-${tag}.example` },
          source: { class: 'manual' },
        })
      ).entityId
    const person = async (name: string, companies: Array<string>) => {
      const id = (
        await resolveEntity({
          kind: 'person',
          name: `${name} ${tag}`,
          source: { class: 'manual' },
        })
      ).entityId
      await setValues({
        entityId: id,
        patch: { companies },
        actor: { type: 'user', id: actor.id },
      })
      return id
    }

    const winner = await company('Vayu')
    const loser = await company('Vayu Dup')
    const other = await company('Kalpana')
    // At the loser only; at the loser beside another; at both sides.
    const onlyLoser = await person('Only', [loser])
    const beside = await person('Beside', [other, loser])
    const both = await person('Both', [winner, loser])

    await mergeEntities({
      winnerId: winner,
      loserId: loser,
      mergedBy: actor.id,
    })

    const valuesOf = async (id: string) =>
      (
        await db
          .select({ values: entity.values })
          .from(entity)
          .where(eq(entity.id, id))
      ).at(0)?.values.companies
    expect(await valuesOf(onlyLoser)).toEqual([winner])
    expect(await valuesOf(beside)).toEqual([other, winner])
    // Both sides fold into one entry, not two.
    expect(await valuesOf(both)).toEqual([winner])

    const links = await db
      .select({ from: link.fromEntityId, to: link.toEntityId })
      .from(link)
      .where(
        and(
          eq(link.relation, 'references'),
          eq(link.attrSlug, 'companies'),
          inArray(link.fromEntityId, [onlyLoser, beside, both]),
        ),
      )
    expect(links.filter((l) => l.to === loser)).toEqual([])
    expect(
      links
        .filter((l) => l.to === winner)
        .map((l) => l.from)
        .sort(),
    ).toEqual([onlyLoser, beside, both].sort())

    const repointed = await db
      .select({ entityId: attributeEvent.entityId })
      .from(attributeEvent)
      .where(
        and(
          eq(attributeEvent.attrSlug, 'companies'),
          eq(attributeEvent.source, 'merge'),
        ),
      )
    expect(repointed.map((e) => e.entityId).sort()).toEqual(
      [onlyLoser, beside, both].sort(),
    )

    // The survivor's Team follows the repointed links; the loser has none,
    // and nothing about the merge changed for the inverse half.
    const { Effect } = await import('effect')
    const { relationsProgram } = await import('../read/relations')
    const halves = await Effect.runPromise(relationsProgram([winner, loser]))
    const team = (id: string) =>
      (halves.get(id) ?? [])
        .find((h) => h.slug === 'team')
        ?.items.map((i) => i.id)
        .sort() ?? []
    expect(team(winner)).toEqual([onlyLoser, beside, both].sort())
    expect(team(loser)).toEqual([])
  })

  it("unions both people's companies on the survivor, value and links alike", async () => {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { setValues } = await import('../attributes/values')
    const { db } = await import('@spaces/db')
    const { attributeEvent, entity, link, mergeEvent } =
      await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const company = async (name: string) =>
      (
        await resolveEntity({
          kind: 'company',
          name: `${name} ${tag}`,
          keys: { domain: `${name.toLowerCase()}-${tag}.example` },
          source: { class: 'manual' },
        })
      ).entityId
    const person = async (name: string, companies: Array<string>) => {
      const id = (
        await resolveEntity({
          kind: 'person',
          name: `${name} ${tag}`,
          source: { class: 'manual' },
        })
      ).entityId
      await setValues({
        entityId: id,
        patch: { companies },
        actor: { type: 'user', id: actor.id },
      })
      return id
    }

    const xCo = await company('Tarang')
    const yCo = await company('Nadi')
    const winner = await person('Mira Winner', [xCo])
    const loser = await person('Mira Loser', [yCo])

    const { mergeEventId } = await mergeEntities({
      winnerId: winner,
      loserId: loser,
      mergedBy: actor.id,
    })

    const [row] = await db
      .select({ values: entity.values })
      .from(entity)
      .where(eq(entity.id, winner))
    expect(row.values.companies).toEqual([xCo, yCo])
    const links = await db
      .select({ to: link.toEntityId })
      .from(link)
      .where(
        and(
          eq(link.fromEntityId, winner),
          eq(link.relation, 'references'),
          eq(link.attrSlug, 'companies'),
        ),
      )
    expect(links.map((l) => l.to).sort()).toEqual([xCo, yCo].sort())

    // The inverse half reads the links, so Nadi's Team now names the survivor.
    const { Effect } = await import('effect')
    const { relationsProgram } = await import('../read/relations')
    const halves = await Effect.runPromise(relationsProgram([yCo]))
    const team = (halves.get(yCo) ?? [])
      .find((h) => h.slug === 'team')
      ?.items.map((i) => i.id)
    expect(team).toEqual([winner])

    const [logged] = await db
      .select()
      .from(attributeEvent)
      .where(
        and(
          eq(attributeEvent.entityId, winner),
          eq(attributeEvent.attrSlug, 'companies'),
          eq(attributeEvent.source, 'merge'),
        ),
      )
    expect(logged).toMatchObject({
      actorType: 'system',
      from: [xCo],
      to: [xCo, yCo],
    })
    const [event] = await db
      .select({ snapshot: mergeEvent.snapshot })
      .from(mergeEvent)
      .where(eq(mergeEvent.id, mergeEventId))
    expect(
      event.snapshot.filter(
        (s) => s.action === 'field_unioned' && s.old.field === 'companies',
      ),
    ).toEqual([
      {
        table: 'entity.values',
        action: 'field_unioned',
        pk: { entityId: winner },
        old: { field: 'companies', winnerHad: [xCo], loserHad: [yCo] },
      },
    ])
  })

  it("a multi reference's value and links agree for every pair of inputs", async () => {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { setValues } = await import('../attributes/values')
    const { db } = await import('@spaces/db')
    const { entity, link } = await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq, or } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const company = async (name: string) =>
      (
        await resolveEntity({
          kind: 'company',
          name: `${name} ${tag}`,
          keys: { domain: `${name.toLowerCase()}-${tag}.example` },
          source: { class: 'manual' },
        })
      ).entityId
    const xCo = await company('Sagar')
    const yCo = await company('Parvat')
    // Every subset of {X, Y}. The winner holds the pair as Y, X so the order
    // it keeps is not the order the loser lists them in.
    const winnerSubsets = [[], [xCo], [yCo], [yCo, xCo]]
    const loserSubsets = [[], [xCo], [yCo], [xCo, yCo]]
    const person = async (name: string, companies: Array<string>) => {
      const id = (
        await resolveEntity({
          kind: 'person',
          name: `${name} ${tag}`,
          source: { class: 'manual' },
        })
      ).entityId
      if (companies.length > 0)
        await setValues({
          entityId: id,
          patch: { companies },
          actor: { type: 'user', id: actor.id },
        })
      return id
    }
    const idsOf = (v: unknown): Array<string> =>
      Array.isArray(v)
        ? v.filter((x): x is string => typeof x === 'string')
        : []

    let n = 0
    for (const w of winnerSubsets) {
      for (const l of loserSubsets) {
        n++
        const winner = await person(`Prop W${n}`, w)
        const loser = await person(`Prop L${n}`, l)
        await mergeEntities({
          winnerId: winner,
          loserId: loser,
          mergedBy: actor.id,
        })
        const [row] = await db
          .select({ values: entity.values })
          .from(entity)
          .where(eq(entity.id, winner))
        const value = idsOf(row.values.companies)
        const targets = (
          await db
            .select({ to: link.toEntityId })
            .from(link)
            .where(
              and(
                eq(link.fromEntityId, winner),
                eq(link.relation, 'references'),
                eq(link.attrSlug, 'companies'),
              ),
            )
        ).map((t) => t.to)
        const expected = [...w, ...l.filter((id) => !w.includes(id))]
        const label = `winner ${JSON.stringify(w)} loser ${JSON.stringify(l)}`
        // Winner first, in its order, then what only the loser held.
        expect(value, label).toEqual(expected)
        expect([...targets].sort(), label).toEqual([...value].sort())
        const touchingLoser = await db
          .select({ id: link.id })
          .from(link)
          .where(or(eq(link.fromEntityId, loser), eq(link.toEntityId, loser)))
        expect(touchingLoser, label).toEqual([])
      }
    }
    expect(n).toBe(16)
  })

  it('drops a reference between the pair rather than have the winner name itself', async () => {
    const { Effect } = await import('effect')
    const { createObjectProgram, createRecordProgram } =
      await import('../attributes/object-registry')
    const { createAttributeProgram } = await import('../attributes/create')
    const { setValues } = await import('../attributes/values')
    const { mergeEntities } = await import('./merge')
    const { db } = await import('@spaces/db')
    const { entity, link } = await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const me = { type: 'user' as const, id: actor.id }
    const funds = await Effect.runPromise(
      createObjectProgram({
        singular: `Fund ${tag}`,
        plural: `Funds ${tag}`,
        createdBy: actor.id,
      }),
    )
    const siblings = await Effect.runPromise(
      createAttributeProgram({
        objectId: funds.id,
        name: 'Siblings',
        type: 'record_reference',
        config: { targetObjectId: funds.id, multi: true },
        createdBy: actor.id,
      }),
    )
    const fund = async (name: string) =>
      (
        await Effect.runPromise(
          createRecordProgram({
            objectId: funds.id,
            name: `${name} ${tag}`,
            actor: me,
            source: 'manual',
          }),
        )
      ).id
    const winner = await fund('Pair Winner')
    const loser = await fund('Pair Loser')
    const third = await fund('Pair Third')
    const fourth = await fund('Pair Fourth')
    await setValues({
      entityId: winner,
      patch: { [siblings.slug]: [loser, third] },
      actor: me,
    })
    await setValues({
      entityId: loser,
      patch: { [siblings.slug]: [winner, fourth] },
      actor: me,
    })

    await mergeEntities({
      winnerId: winner,
      loserId: loser,
      mergedBy: actor.id,
    })

    const [row] = await db
      .select({ values: entity.values })
      .from(entity)
      .where(eq(entity.id, winner))
    expect(row.values[siblings.slug]).toEqual([third, fourth])
    const links = await db
      .select({ to: link.toEntityId })
      .from(link)
      .where(
        and(
          eq(link.fromEntityId, winner),
          eq(link.relation, 'references'),
          eq(link.attrSlug, siblings.slug),
        ),
      )
    expect(links.map((l) => l.to).sort()).toEqual([third, fourth].sort())
  })

  it("keeps the winner's single reference and drops the loser's moved link", async () => {
    const { Effect } = await import('effect')
    const { createObjectProgram, createRecordProgram } =
      await import('../attributes/object-registry')
    const { createAttributeProgram } = await import('../attributes/create')
    const { objectIdForKindAsync } = await import('../attributes/objects')
    const { mergeEntities } = await import('./merge')
    const { db } = await import('@spaces/db')
    const { entity, link, mergeEvent } = await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const me = { type: 'user' as const, id: actor.id }
    const funds = await Effect.runPromise(
      createObjectProgram({
        singular: `Fund ${tag}`,
        plural: `Funds ${tag}`,
        createdBy: actor.id,
      }),
    )
    const anchor = await Effect.runPromise(
      createAttributeProgram({
        objectId: funds.id,
        name: 'Anchor',
        type: 'record_reference',
        config: { targetKind: 'company' },
        createdBy: actor.id,
      }),
    )
    const companyObjectId = await objectIdForKindAsync('company')
    const co = async (name: string) =>
      (
        await db
          .insert(entity)
          .values({
            kind: 'company',
            objectId: companyObjectId,
            canonicalName: `${name} ${tag}`,
          })
          .returning({ id: entity.id })
      )[0].id
    const keptCo = await co('Kept Anchor')
    const lostCo = await co('Lost Anchor')
    const winner = await Effect.runPromise(
      createRecordProgram({
        objectId: funds.id,
        name: `Fund Single ${tag}`,
        values: { [anchor.slug]: keptCo },
        actor: me,
        source: 'manual',
      }),
    )
    const loser = await Effect.runPromise(
      createRecordProgram({
        objectId: funds.id,
        name: `Fund Single ${tag} (dup)`,
        values: { [anchor.slug]: lostCo },
        actor: me,
        source: 'manual',
      }),
    )

    const { mergeEventId } = await mergeEntities({
      winnerId: winner.id,
      loserId: loser.id,
      mergedBy: actor.id,
    })

    const [row] = await db
      .select({ values: entity.values })
      .from(entity)
      .where(eq(entity.id, winner.id))
    expect(row.values[anchor.slug]).toBe(keptCo)
    const links = await db
      .select({ to: link.toEntityId })
      .from(link)
      .where(
        and(
          eq(link.fromEntityId, winner.id),
          eq(link.relation, 'references'),
          eq(link.attrSlug, anchor.slug),
        ),
      )
    expect(links.map((l) => l.to)).toEqual([keptCo])

    // The conflict is recorded, and so is the link the merge moved then
    // dropped, so an unmerge can put it back.
    const [event] = await db
      .select({ snapshot: mergeEvent.snapshot })
      .from(mergeEvent)
      .where(eq(mergeEvent.id, mergeEventId))
    expect(
      event.snapshot.filter(
        (s) => s.action === 'field_conflict' && s.old.field === anchor.slug,
      ),
    ).toHaveLength(1)
    const dropped = event.snapshot.filter(
      (s) => s.table === 'link' && s.action === 'dropped',
    )
    expect(dropped).toHaveLength(1)
    expect(dropped[0].old).toMatchObject({
      fromEntityId: winner.id,
      toEntityId: lostCo,
      relation: 'references',
      attrSlug: anchor.slug,
    })
  })

  it("unions two companies' domains on the survivor, aliases and value alike", async () => {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { setValues } = await import('../attributes/values')
    const { db } = await import('@spaces/db')
    const { attributeEvent, entity, entityAlias, mergeEvent } =
      await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const company = async (name: string, domain: string) =>
      (
        await resolveEntity({
          kind: 'company',
          name: `${name} ${tag}`,
          keys: { domain },
          source: { class: 'manual' },
        })
      ).entityId
    const winner = await company('Union W', `union-${tag}.com`)
    const loser = await company('Union L', `union-${tag}.in`)
    await setValues({
      entityId: loser,
      patch: { domains: [`union-${tag}.in`, `union-${tag}.co.uk`] },
      actor: { type: 'user', id: actor.id },
    })

    const { mergeEventId } = await mergeEntities({
      winnerId: winner,
      loserId: loser,
      mergedBy: actor.id,
    })

    const survivor = (
      await db
        .select({ values: entity.values })
        .from(entity)
        .where(eq(entity.id, winner))
    ).at(0)
    expect(survivor?.values.domains).toEqual([
      `union-${tag}.com`,
      `union-${tag}.in`,
      `union-${tag}.co.uk`,
    ])
    const aliases = await db
      .select({ valueNorm: entityAlias.valueNorm })
      .from(entityAlias)
      .where(
        and(
          eq(entityAlias.entityId, winner),
          eq(entityAlias.kind, 'domain'),
          eq(entityAlias.isIdentity, true),
        ),
      )
    expect(aliases.map((a) => a.valueNorm).sort()).toEqual(
      [`union-${tag}.co.uk`, `union-${tag}.com`, `union-${tag}.in`].sort(),
    )

    const [logged] = await db
      .select()
      .from(attributeEvent)
      .where(
        and(
          eq(attributeEvent.entityId, winner),
          eq(attributeEvent.attrSlug, 'domains'),
          eq(attributeEvent.source, 'merge'),
        ),
      )
    expect(logged).toMatchObject({
      actorType: 'system',
      from: [`union-${tag}.com`],
    })
    const [event] = await db
      .select()
      .from(mergeEvent)
      .where(eq(mergeEvent.id, mergeEventId))
    expect(
      event.snapshot.some(
        (s) => s.action === 'field_unioned' && s.old.field === 'domains',
      ),
    ).toBe(true)
  })

  it('refuses cross-kind and self merges', async () => {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { db } = await import('@spaces/db')
    const { user } = await import('@spaces/db/schema/auth')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const c = await resolveEntity({
      kind: 'company',
      name: `KindCo ${tag}`,
      source: { class: 'manual' },
    })
    const p = await resolveEntity({
      kind: 'person',
      name: `KindPerson ${tag}`,
      keys: { email: `kind-${tag}@example.dev` },
      source: { class: 'manual' },
    })
    await expect(
      mergeEntities({
        winnerId: c.entityId,
        loserId: p.entityId,
        mergedBy: actor.id,
      }),
    ).rejects.toThrow(/same-kind/)
    await expect(
      mergeEntities({
        winnerId: c.entityId,
        loserId: c.entityId,
        mergedBy: actor.id,
      }),
    ).rejects.toThrow(/itself/)
  })

  /**
   * Customs are merge-as-target with no side table, so the whole job is the
   * ENTITY_REFS loop: one test proves the object guard refuses a Fund/Vendor
   * pair without writing a row, the other walks a real pair through every
   * generic strategy.
   */
  it('refuses two custom records of different objects and writes nothing', async () => {
    const { Effect } = await import('effect')
    const { createObjectProgram, createRecordProgram } =
      await import('../attributes/object-registry')
    const { mergeEntities } = await import('./merge')
    const { db } = await import('@spaces/db')
    const { attributeEvent, entity, link, mergeEvent } =
      await import('@spaces/db/schema')
    const { activity } = await import('@spaces/db/schema/activity')
    const { user } = await import('@spaces/db/schema/auth')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const me = { type: 'user' as const, id: actor.id }

    const funds = await Effect.runPromise(
      createObjectProgram({
        singular: `Fund ${tag}`,
        plural: `Funds ${tag}`,
        createdBy: actor.id,
      }),
    )
    const vendors = await Effect.runPromise(
      createObjectProgram({
        singular: `Vendor ${tag}`,
        plural: `Vendors ${tag}`,
        createdBy: actor.id,
      }),
    )
    const fund = await Effect.runPromise(
      createRecordProgram({
        objectId: funds.id,
        name: `Fund I ${tag}`,
        actor: me,
        source: 'manual',
      }),
    )
    const vendor = await Effect.runPromise(
      createRecordProgram({
        objectId: vendors.id,
        name: `Vendor A ${tag}`,
        actor: me,
        source: 'manual',
      }),
    )

    // Same kind (`custom`), different object: the pair guard has to read
    // object_id or this merge would go through.
    const counts = async () => ({
      entity: (await db.select({ id: entity.id }).from(entity)).length,
      link: (await db.select({ id: link.id }).from(link)).length,
      attributeEvent: (
        await db.select({ id: attributeEvent.id }).from(attributeEvent)
      ).length,
      activity: (await db.select({ id: activity.id }).from(activity)).length,
      mergeEvent: (await db.select({ id: mergeEvent.id }).from(mergeEvent))
        .length,
    })
    const before = await counts()
    await expect(
      mergeEntities({
        winnerId: fund.id,
        loserId: vendor.id,
        mergedBy: actor.id,
      }),
    ).rejects.toThrow('Only records of the same object can merge')
    expect(await counts()).toEqual(before)
  })

  it('merges two records of one custom object through the generic registry loop', async () => {
    const { Effect } = await import('effect')
    const { createObjectProgram, createRecordProgram } =
      await import('../attributes/object-registry')
    const { createAttributeProgram } = await import('../attributes/create')
    const { objectIdForKindAsync } = await import('../attributes/objects')
    const { setValues } = await import('../attributes/values')
    const { mergeEntities } = await import('./merge')
    const { db } = await import('@spaces/db')
    const {
      attributeEvent,
      duplicateCandidate,
      entity,
      entitySpace,
      link,
      mergeEvent,
      space,
    } = await import('@spaces/db/schema')
    const { activity } = await import('@spaces/db/schema/activity')
    const { task, taskEntity } = await import('@spaces/db/schema/tasks')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq, ilike, isNull, or } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const me = { type: 'user' as const, id: actor.id }

    // --- the object and its attributes ------------------------------------
    const funds = await Effect.runPromise(
      createObjectProgram({
        singular: `Fund ${tag}`,
        plural: `Funds ${tag}`,
        createdBy: actor.id,
      }),
    )
    await Effect.runPromise(
      createAttributeProgram({
        objectId: funds.id,
        name: 'Vintage',
        type: 'number',
        default: 2026,
        createdBy: actor.id,
      }),
    )
    const thesis = await Effect.runPromise(
      createAttributeProgram({
        objectId: funds.id,
        name: 'Thesis',
        type: 'text',
        createdBy: actor.id,
      }),
    )
    const region = await Effect.runPromise(
      createAttributeProgram({
        objectId: funds.id,
        name: 'Region',
        type: 'text',
        createdBy: actor.id,
      }),
    )
    const anchor = await Effect.runPromise(
      createAttributeProgram({
        objectId: funds.id,
        name: 'Anchor',
        type: 'record_reference',
        config: { targetKind: 'company' },
        createdBy: actor.id,
      }),
    )
    // …and a company attribute pointing the other way, at a Fund record.
    const companyObjectId = await objectIdForKindAsync('company')
    const backer = await Effect.runPromise(
      createAttributeProgram({
        objectId: companyObjectId,
        name: `Zz backer ${tag}`,
        type: 'record_reference',
        config: { targetObjectId: funds.id },
        createdBy: actor.id,
      }),
    )
    const [anchorCo] = await db
      .insert(entity)
      .values({
        kind: 'company',
        objectId: companyObjectId,
        canonicalName: `AnchorCo ${tag}`,
      })
      .returning({ id: entity.id })
    const [referrer] = await db
      .insert(entity)
      .values({
        kind: 'company',
        objectId: companyObjectId,
        canonicalName: `ReferrerCo ${tag}`,
      })
      .returning({ id: entity.id })

    // --- the pair, and a third record for the candidate re-pair -----------
    const winner = await Effect.runPromise(
      createRecordProgram({
        objectId: funds.id,
        name: `Fund I ${tag}`,
        values: { [thesis.slug]: 'winner thesis' },
        actor: me,
        source: 'manual',
      }),
    )
    const loser = await Effect.runPromise(
      createRecordProgram({
        objectId: funds.id,
        name: `Fund I ${tag} (dup)`,
        values: {
          [thesis.slug]: 'loser thesis',
          [region.slug]: 'EU',
          [anchor.slug]: anchorCo.id,
        },
        actor: me,
        source: 'manual',
      }),
    )
    const third = await Effect.runPromise(
      createRecordProgram({
        objectId: funds.id,
        name: `Fund II ${tag}`,
        actor: me,
        source: 'manual',
      }),
    )

    // Inbound reference: a company names the record that is about to lose.
    await setValues({
      entityId: referrer.id,
      patch: { [backer.slug]: loser.id },
      actor: me,
    })

    // Space tag, inbound mention, a task — one row each on the loser.
    const [spc] = await db
      .insert(entity)
      .values({ kind: 'space', canonicalName: `TestSpace ${tag}` })
      .returning({ id: entity.id })
    await db.insert(space).values({
      entityId: spc.id,
      slug: `testspace_${tag}`,
      path: `testspace_${tag}`,
    })
    await db
      .insert(entitySpace)
      .values({ entityId: loser.id, spaceId: spc.id, source: 'manual' })
    const [noteEnt] = await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: `TestNote ${tag}` })
      .returning({ id: entity.id })
    await db.insert(link).values({
      fromEntityId: noteEnt.id,
      toEntityId: loser.id,
      relation: 'mentions',
      source: 'extracted',
    })
    const [chore] = await db
      .insert(task)
      .values({
        content: `chase the dup ${tag}`,
        assigneeId: actor.id,
        createdBy: actor.id,
      })
      .returning({ id: task.id })
    await db.insert(taskEntity).values({ taskId: chore.id, entityId: loser.id })

    // The candidate that triggers the merge, plus one open elsewhere.
    // Upserts, not inserts: a custom record is born with a name alias and
    // joins the fuzzy sweep, so these near-identical fixture names have already
    // proposed themselves and a plain insert would collide with
    // `duplicate_pair_unique`.
    const pair = (x: string, y: string) => (x < y ? [x, y] : [y, x])
    const target = [duplicateCandidate.entityA, duplicateCandidate.entityB]
    const [ta, tb] = pair(winner.id, loser.id)
    const [trigger] = await db
      .insert(duplicateCandidate)
      .values({
        entityA: ta,
        entityB: tb,
        score: 0.9,
        reason: { rule: 'name' },
      })
      .onConflictDoUpdate({ target, set: { reason: { rule: 'name' } } })
      .returning({ id: duplicateCandidate.id })
    const [oa, ob] = pair(third.id, loser.id)
    await db
      .insert(duplicateCandidate)
      .values({
        entityA: oa,
        entityB: ob,
        score: 0.8,
        reason: { rule: 'name' },
      })
      .onConflictDoUpdate({ target, set: { reason: { rule: 'name' } } })

    const eventsBefore = await db
      .select({ id: attributeEvent.id })
      .from(attributeEvent)
      .where(eq(attributeEvent.entityId, loser.id))
    const activityBefore = await db
      .select({ id: activity.id })
      .from(activity)
      .where(eq(activity.subjectEntityId, loser.id))
    expect(eventsBefore.length).toBeGreaterThan(0)
    expect(activityBefore.length).toBeGreaterThan(0)

    // --- merge ------------------------------------------------------------
    const { mergeEventId } = await mergeEntities({
      winnerId: winner.id,
      loserId: loser.id,
      mergedBy: actor.id,
      candidateId: trigger.id,
    })

    // Space tag, task and mention followed the record.
    const tags = await db
      .select({ entityId: entitySpace.entityId })
      .from(entitySpace)
      .where(eq(entitySpace.spaceId, spc.id))
    expect(tags.map((t) => t.entityId)).toEqual([winner.id])
    const taskLinks = await db
      .select({ entityId: taskEntity.entityId })
      .from(taskEntity)
      .where(eq(taskEntity.taskId, chore.id))
    expect(taskLinks.map((t) => t.entityId)).toEqual([winner.id])
    const mentions = await db
      .select({ toEntityId: link.toEntityId })
      .from(link)
      .where(
        and(eq(link.fromEntityId, noteEnt.id), eq(link.relation, 'mentions')),
      )
    expect(mentions.map((l) => l.toEntityId)).toEqual([winner.id])

    // Links moved in both directions: the record's own outbound reference…
    const outbound = await db
      .select({ toEntityId: link.toEntityId })
      .from(link)
      .where(
        and(eq(link.fromEntityId, winner.id), eq(link.attrSlug, anchor.slug)),
      )
    expect(outbound.map((l) => l.toEntityId)).toEqual([anchorCo.id])
    // …and the company that pointed at it, values and link together.
    const [referrerRow] = await db
      .select({ values: entity.values })
      .from(entity)
      .where(eq(entity.id, referrer.id))
    expect(referrerRow.values[backer.slug]).toBe(winner.id)
    const inbound = await db
      .select({ toEntityId: link.toEntityId })
      .from(link)
      .where(
        and(eq(link.fromEntityId, referrer.id), eq(link.attrSlug, backer.slug)),
      )
    expect(inbound.map((l) => l.toEntityId)).toEqual([winner.id])

    // History and activity are the plain `repoint` strategy.
    const eventsAfter = await db
      .select({ id: attributeEvent.id })
      .from(attributeEvent)
      .where(eq(attributeEvent.entityId, loser.id))
    expect(eventsAfter.length).toBe(0)
    const activityAfter = await db
      .select({ id: activity.id })
      .from(activity)
      .where(eq(activity.subjectEntityId, loser.id))
    expect(activityAfter.length).toBe(0)

    // Values: winner keeps, loser fills the blanks, conflicts are recorded.
    const [winnerRow] = await db
      .select({ values: entity.values })
      .from(entity)
      .where(eq(entity.id, winner.id))
    expect(winnerRow.values[thesis.slug]).toBe('winner thesis')
    expect(winnerRow.values[region.slug]).toBe('EU')
    expect(winnerRow.values[anchor.slug]).toBe(anchorCo.id)

    // Each fill is the system's write through the merge door — the same
    // shape the company/person merge has always written.
    const [fill] = await db
      .select()
      .from(attributeEvent)
      .where(
        and(
          eq(attributeEvent.entityId, winner.id),
          eq(attributeEvent.attrSlug, region.slug),
          eq(attributeEvent.source, 'merge'),
        ),
      )
    expect(fill).toBeTruthy()
    expect(fill.actorType).toBe('system')
    expect(fill.actorId).toBeNull()
    expect(fill.actorRef).toBeNull()
    expect(fill.from).toBeNull()
    expect(fill.to).toBe('EU')
    // …and so is the referrer's repoint.
    const [repoint] = await db
      .select()
      .from(attributeEvent)
      .where(
        and(
          eq(attributeEvent.entityId, referrer.id),
          eq(attributeEvent.attrSlug, backer.slug),
          eq(attributeEvent.source, 'merge'),
        ),
      )
    expect(repoint.actorType).toBe('system')
    expect(repoint.from).toBe(loser.id)
    expect(repoint.to).toBe(winner.id)

    // Candidates: the trigger closes, the other one re-pairs to the winner.
    const [triggerRow] = await db
      .select({ status: duplicateCandidate.status })
      .from(duplicateCandidate)
      .where(eq(duplicateCandidate.id, trigger.id))
    expect(triggerRow.status).toBe('merged')
    const stillOpen = await db
      .select({ id: duplicateCandidate.id })
      .from(duplicateCandidate)
      .where(
        and(
          or(
            eq(duplicateCandidate.entityA, loser.id),
            eq(duplicateCandidate.entityB, loser.id),
          ),
          eq(duplicateCandidate.status, 'open'),
        ),
      )
    expect(stillOpen.length).toBe(0)
    const [wa, wb] = pair(third.id, winner.id)
    const repaired = await db
      .select({ id: duplicateCandidate.id })
      .from(duplicateCandidate)
      .where(
        and(
          eq(duplicateCandidate.entityA, wa),
          eq(duplicateCandidate.entityB, wb),
        ),
      )
    expect(repaired.length).toBe(1)

    // --- the snapshot: one entry per moved row, no hand-written section ---
    const [event] = await db
      .select({ snapshot: mergeEvent.snapshot })
      .from(mergeEvent)
      .where(eq(mergeEvent.id, mergeEventId))
    const snap = event.snapshot
    const countOf = (table: string, action: string) =>
      snap.filter((e) => e.table === table && e.action === action).length
    expect(countOf('entity_space', 'repointed')).toBe(1)
    expect(countOf('task_entity', 'repointed')).toBe(1)
    expect(countOf('link', 'repointed')).toBe(3) // mention in, ref in, ref out
    expect(countOf('attribute_event', 'repointed')).toBe(eventsBefore.length)
    expect(countOf('activity', 'repointed')).toBe(activityBefore.length)
    expect(
      snap.filter((e) => e.action === 'field_conflict').map((e) => e.old.field),
    ).toEqual([thesis.slug])
    expect(
      snap
        .filter((e) => e.action === 'field_filled')
        .map((e) => e.old.field)
        .sort(),
    ).toEqual([anchor.slug, region.slug].sort())

    // --- the loser is a redirect, and gone from every list -----------------
    // `getObjectRecord` returns this column as `mergedIntoId` and the record
    // route's loader turns it into a redirect to the winner — asserted here at
    // the data the loader reads.
    const [loserRow] = await db
      .select({ mergedIntoId: entity.mergedIntoId })
      .from(entity)
      .where(eq(entity.id, loser.id))
    expect(loserRow.mergedIntoId).toBe(winner.id)
    // `listObjectRecords`' filter — the `/o/<slug>` list page.
    const listed = await db
      .select({ id: entity.id })
      .from(entity)
      .where(
        and(
          eq(entity.objectId, funds.id),
          eq(entity.kind, 'custom'),
          isNull(entity.mergedIntoId),
        ),
      )
    expect(listed.map((r) => r.id).sort()).toEqual([winner.id, third.id].sort())
    // Cmd-K: `searchAll`'s name_hits CTE and `searchEntities` both gate on
    // `merged_into_id is null`, so the loser cannot surface under its name.
    const hits = await db
      .select({ id: entity.id })
      .from(entity)
      .where(
        and(
          ilike(entity.canonicalName, `%Fund I ${tag}%`),
          isNull(entity.mergedIntoId),
        ),
      )
    expect(hits.map((r) => r.id)).toEqual([winner.id])
  })
})

/**
 * A duplicate candidate is a decision about a pair of records, so at merge
 * it follows the loser to the winner with its status. Records are born with
 * unrelated random names so the create-time sweep proposes nothing itself;
 * every pair in these tests is one the test wrote.
 */
describe('mergeEntities: candidates follow the loser', () => {
  type Status = 'open' | 'dismissed' | 'merged'

  async function fixture() {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { suggestDuplicate } = await import('./sweep')
    const { db } = await import('@spaces/db')
    const { duplicateCandidate, mergeEvent } = await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq, or } = await import('drizzle-orm')
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const dismissedAt = new Date(Date.UTC(2020, 0, 2, 3, 4, 5))

    const ordered = (x: string, y: string) => (x < y ? [x, y] : [y, x])
    const touching = (id: string) =>
      db
        .select()
        .from(duplicateCandidate)
        .where(
          or(
            eq(duplicateCandidate.entityA, id),
            eq(duplicateCandidate.entityB, id),
          ),
        )
    const company = async () => {
      const r = await resolveEntity({
        kind: 'company',
        name: `Rec ${randomUUID().replaceAll('-', '').slice(0, 14)}`,
        source: { class: 'manual' },
      })
      expect(await touching(r.entityId)).toEqual([])
      return r.entityId
    }
    // Each side's pair carries its own score, reason and decision time, so
    // a surviving row says which side it came from.
    const sides = {
      loser: { score: 0.61, resolvedAt: dismissedAt },
      winner: {
        score: 0.83,
        resolvedAt: new Date(Date.UTC(2021, 5, 6, 7, 8, 9)),
      },
    }
    const setPair = async (
      x: string,
      y: string,
      status: Status,
      side: keyof typeof sides = 'loser',
    ) => {
      const [a, b] = ordered(x, y)
      const decided = status !== 'open'
      const [row] = await db
        .insert(duplicateCandidate)
        .values({
          entityA: a,
          entityB: b,
          score: sides[side].score,
          reason: { name_similarity: `${side} ${status}` },
          status,
          resolvedBy: decided ? actor.id : null,
          resolvedAt: decided ? sides[side].resolvedAt : null,
        })
        .returning()
      return row
    }
    const byId = (id: string) =>
      db.select().from(duplicateCandidate).where(eq(duplicateCandidate.id, id))
    const pairRows = (x: string, y: string) => {
      const [a, b] = ordered(x, y)
      return db
        .select()
        .from(duplicateCandidate)
        .where(
          and(
            eq(duplicateCandidate.entityA, a),
            eq(duplicateCandidate.entityB, b),
          ),
        )
    }
    const liveNaming = async (id: string) =>
      (await touching(id)).filter((c) => c.status !== 'merged')
    const merge = (winnerId: string, loserId: string) =>
      mergeEntities({ winnerId, loserId, mergedBy: actor.id })
    const snapshotOf = async (mergeEventId: string) =>
      (
        await db
          .select({ snapshot: mergeEvent.snapshot })
          .from(mergeEvent)
          .where(eq(mergeEvent.id, mergeEventId))
      )[0].snapshot.filter((e) => e.table === 'duplicate_candidate')
    return {
      actor,
      byId,
      company,
      dismissedAt,
      liveNaming,
      merge,
      pairRows,
      setPair,
      snapshotOf,
      suggestDuplicate,
    }
  }

  it('a dismissed pair survives a chain of merges and is never asked again', async () => {
    const f = await fixture()
    const a = await f.company()
    const b = await f.company()
    const c = await f.company()
    const x = await f.company()
    await f.setPair(a, x, 'dismissed')

    await f.merge(b, a)
    await f.merge(c, b)

    expect(await f.liveNaming(a)).toEqual([])
    expect(await f.liveNaming(b)).toEqual([])
    const [cx] = await f.pairRows(c, x)
    expect(cx).toMatchObject({
      status: 'dismissed',
      resolvedBy: f.actor.id,
      resolvedAt: f.dismissedAt,
      score: 0.61,
      reason: { name_similarity: 'loser dismissed' },
    })

    // The next proposer — the nightly sweep, an identity collision — finds
    // the reviewer's answer already given.
    await f.suggestDuplicate(c, x, 0.9, { name_similarity: 'again' })
    const after = await f.pairRows(c, x)
    expect(after).toHaveLength(1)
    expect(after[0].status).toBe('dismissed')
  })

  // Small-scope exhaustive: every status the two pairs that meet at the
  // winner can hold, fresh records per case. A merged pair is history on
  // either side; an existing winner's pair is kept as it is, except that a
  // dismissal following the loser replaces an open question.
  const statuses: Array<Status | 'none'> = [
    'none',
    'open',
    'dismissed',
    'merged',
  ]
  const cases = statuses.flatMap((loserX) =>
    statuses.map((winnerX) => ({ loserX, winnerX })),
  )
  it.each(cases)(
    '(loser, X) $loserX and (winner, X) $winnerX',
    async ({ loserX, winnerX }) => {
      const f = await fixture()
      const winner = await f.company()
      const loser = await f.company()
      const x = await f.company()
      const loserRow =
        loserX === 'none' ? null : await f.setPair(loser, x, loserX, 'loser')
      const winnerRow =
        winnerX === 'none'
          ? null
          : await f.setPair(winner, x, winnerX, 'winner')

      const { mergeEventId } = await f.merge(winner, loser)

      expect(await f.liveNaming(loser)).toEqual([])
      // A merged pair on the loser is untouched: same row, same ids.
      if (loserRow?.status === 'merged')
        expect(await f.byId(loserRow.id)).toEqual([loserRow])

      const rows = await f.pairRows(winner, x)
      const follows =
        loserRow !== null && loserRow.status !== 'merged' ? loserRow : null
      const replaces = loserX === 'dismissed' && winnerX === 'open'
      if (winnerRow && !replaces) {
        expect(rows).toEqual([winnerRow])
      } else if (follows) {
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({
          status: follows.status,
          score: follows.score,
          reason: follows.reason,
          resolvedBy: follows.resolvedBy,
          resolvedAt: follows.resolvedAt,
        })
      } else {
        expect(rows).toEqual([])
      }

      // Every row the merge removed or wrote is in the snapshot; a merged
      // pair, which nothing touched, is not.
      const snap = await f.snapshotOf(mergeEventId)
      const dropped = snap.filter((e) => e.action === 'dropped')
      const inserted = snap.filter((e) => e.action === 'inserted')
      if (follows) expect(dropped.map((e) => e.pk.id)).toContain(follows.id)
      if (loserRow?.status === 'merged')
        expect(snap.map((e) => e.pk.id)).not.toContain(loserRow.id)
      if (winnerRow && rows.at(0)?.id !== winnerRow.id)
        expect(dropped).toContainEqual(
          expect.objectContaining({
            pk: { id: winnerRow.id },
            old: expect.objectContaining({ status: winnerRow.status }),
          }),
        )
      if (rows.length === 1 && rows[0].id !== winnerRow?.id)
        expect(inserted.map((e) => e.pk.id)).toEqual([rows[0].id])

      // Proposed again, a decided pair stays decided and stays one row.
      await f.suggestDuplicate(winner, x, 0.9, { name_similarity: 'again' })
      const again = await f.pairRows(winner, x)
      expect(again).toHaveLength(1)
      expect(again[0].status).toBe(rows.at(0)?.status ?? 'open')
    },
  )

  it('a dismissed pair between the two sides closes as merged and makes no self-pair', async () => {
    const f = await fixture()
    const winner = await f.company()
    const loser = await f.company()
    const row = await f.setPair(winner, loser, 'dismissed')

    const { mergeEventId } = await f.merge(winner, loser)

    expect(await f.liveNaming(loser)).toEqual([])
    expect(await f.pairRows(winner, winner)).toEqual([])
    const [closed] = await f.pairRows(winner, loser)
    expect(closed.id).toBe(row.id)
    expect(closed.status).toBe('merged')
    const snap = await f.snapshotOf(mergeEventId)
    expect(snap).toContainEqual(
      expect.objectContaining({
        pk: { id: row.id },
        old: expect.objectContaining({ status: 'dismissed' }),
      }),
    )
  })

  it('an identity claim against a merged-away holder still finds the record that lost it', async () => {
    const { Effect } = await import('effect')
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { createObjectProgram, createRecordProgram } =
      await import('../attributes/object-registry')
    const { db } = await import('@spaces/db')
    const { duplicateCandidate } = await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { eq, or } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const domain = `holder-${tag}.com`
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const funds = await Effect.runPromise(
      createObjectProgram({
        singular: `Pool ${tag}`,
        plural: `Pools ${tag}`,
        identityKeys: ['domain'],
        createdBy: actor.id,
      }),
    )
    const holder = await Effect.runPromise(
      createRecordProgram({
        objectId: funds.id,
        name: `Larkspur ${tag}`,
        values: { domain },
        actor: { type: 'user', id: actor.id },
        source: 'manual',
      }),
    )
    const survivor = await Effect.runPromise(
      createRecordProgram({
        objectId: funds.id,
        name: `Ombudsquill ${randomUUID().slice(0, 8)}`,
        actor: { type: 'user', id: actor.id },
        source: 'manual',
      }),
    )

    // A company asks for the key the Pool holds; the reviewer says they
    // are different records.
    const claimant = await resolveEntity({
      kind: 'company',
      name: `Larkspur ${tag}`,
      keys: { domain },
      source: { class: 'manual' },
    })
    expect(claimant.action).toBe('created')
    await db
      .update(duplicateCandidate)
      .set({
        status: 'dismissed',
        resolvedBy: actor.id,
        resolvedAt: new Date(),
      })
      .where(
        or(
          eq(duplicateCandidate.entityA, holder.id),
          eq(duplicateCandidate.entityB, holder.id),
        ),
      )

    // The holder is merged away; its key moves to the survivor.
    await mergeEntities({
      winnerId: survivor.id,
      loserId: holder.id,
      mergedBy: actor.id,
    })

    // Asked again, the record that lost the claim — not a second loser.
    const again = await resolveEntity({
      kind: 'company',
      keys: { domain },
      source: { class: 'manual' },
    })
    expect(again).toMatchObject({
      entityId: claimant.entityId,
      action: 'attached',
    })
    const claims = await db
      .select({ status: duplicateCandidate.status })
      .from(duplicateCandidate)
      .where(
        or(
          eq(duplicateCandidate.entityA, survivor.id),
          eq(duplicateCandidate.entityB, survivor.id),
        ),
      )
    expect(claims).toEqual([{ status: 'dismissed' }])
  })
})

/**
 * A merge checks that neither side is already merged, then works for many
 * statements. These hold a third transaction on one side while the merge
 * starts, and let it commit that side's own merge into a third record only
 * once the merge is seen waiting: the merge must then refuse and write
 * nothing, never leave a record merged into a record that is itself gone.
 */
describe('mergeEntities: a side merged away meanwhile', () => {
  const scenario = async (heldSide: 'winner' | 'loser') => {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities, repointRegistryInTx } = await import('./merge')
    const { db } = await import('@spaces/db')
    const { ENTITY_REFS } = await import('@spaces/db/entity-refs')
    const { entity, entityAlias, mergeEvent } =
      await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq, inArray, isNotNull, sql } = await import('drizzle-orm')

    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    // Dissimilar names, so no candidate pairs the three.
    const make = async (word: string) =>
      (
        await resolveEntity({
          kind: 'company',
          name: `${word} ${randomUUID().slice(0, 8)}`,
          source: { class: 'manual' },
        })
      ).entityId
    const a = await make('Quillbrook')
    const b = await make('Zentropa')
    const c = await make('Harrowgate')
    const held = heldSide === 'winner' ? b : a
    const aliasesOf = async (id: string) =>
      (
        await db
          .select({ id: entityAlias.id })
          .from(entityAlias)
          .where(eq(entityAlias.entityId, id))
      )
        .map((r) => r.id)
        .sort()
    const aAliases = await aliasesOf(a)
    const bAliases = await aliasesOf(b)
    expect(aAliases.length).toBeGreaterThan(0)

    // T: the held side's own merge into C, written while holding its row and
    // committed only on release. Nothing it writes is visible before then.
    let locked!: () => void
    const isLocked = new Promise<void>((r) => (locked = r))
    let release!: () => void
    const released = new Promise<void>((r) => (release = r))
    const t = db.transaction(async (tx) => {
      await tx
        .select({ id: entity.id })
        .from(entity)
        .where(eq(entity.id, held))
        .for('update')
      await tx
        .update(entityAlias)
        .set({ entityId: c, sourceClass: 'merge', sourceRef: null })
        .where(eq(entityAlias.entityId, held))
      await repointRegistryInTx(tx, held, c, [])
      await tx
        .update(entity)
        .set({ mergedIntoId: c })
        .where(eq(entity.id, held))
      locked()
      await released
    })
    await isLocked

    let settled = false
    const merge = mergeEntities({ winnerId: b, loserId: a, mergedBy: actor.id })
    const outcome = merge.then(
      () => ({ ok: true as const }),
      (e: unknown) => ({ ok: false as const, error: e }),
    )
    void outcome.then(() => (settled = true))

    // An observed state, not a timing guess: some backend is waiting on a
    // lock (only the merge can be), or the merge already finished.
    let waiting = 0
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- set from a callback while the loop awaits
    for (let i = 0; i < 20_000 && waiting === 0 && !settled; i++) {
      const rows = await db
        .execute<{ n: number }>(
          sql`select count(*)::int as n from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`,
        )
        .then((r) => r.rows)
      waiting = rows.at(0)?.n ?? 0
    }
    expect(settled).toBe(false)
    expect(waiting).toBeGreaterThanOrEqual(1)

    release()
    await t
    const result = await outcome
    expect(result.ok).toBe(false)
    if (!result.ok)
      expect(String(result.error)).toMatch(/One side is already merged/)

    const [aRow] = await db
      .select({ mergedIntoId: entity.mergedIntoId })
      .from(entity)
      .where(eq(entity.id, a))
    const [bRow] = await db
      .select({ mergedIntoId: entity.mergedIntoId })
      .from(entity)
      .where(eq(entity.id, b))
    expect(aRow.mergedIntoId).toBe(heldSide === 'loser' ? c : null)
    expect(bRow.mergedIntoId).toBe(heldSide === 'winner' ? c : null)
    expect(
      await db
        .select({ id: mergeEvent.id })
        .from(mergeEvent)
        .where(eq(mergeEvent.loserId, a)),
    ).toEqual([])
    // Nothing of A's moved onto B: A's aliases are where T left them.
    if (heldSide === 'winner') expect(await aliasesOf(a)).toEqual(aAliases)
    else expect(await aliasesOf(b)).toEqual(bAliases)
    expect(await aliasesOf(c)).toEqual(
      expect.arrayContaining(heldSide === 'winner' ? bAliases : aAliases),
    )

    // No reference the merge executor moves is left on a merged record.
    const gone = (
      await db
        .select({ id: entity.id })
        .from(entity)
        .where(
          and(inArray(entity.id, [a, b, c]), isNotNull(entity.mergedIntoId)),
        )
    ).map((r) => r.id)
    expect(gone).toEqual([held])
    const stranded: Array<string> = []
    for (const ref of ENTITY_REFS) {
      if (ref.merge.kind === 'none') continue
      const rows = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(ref.table)
        .where(inArray(ref.column, gone))
      const n = rows.at(0)?.n ?? 0
      if (n > 0) stranded.push(`${ref.key}: ${n}`)
    }
    expect(stranded).toEqual([])
  }

  it('refuses when the winner is merged away by a transaction that committed first', async () => {
    await scenario('winner')
  })

  it('refuses when the loser is merged away by a transaction that committed first', async () => {
    await scenario('loser')
  })
})

/**
 * Two real merges started together, over every pairing that shares a
 * record. Whichever commits first, the other either waits and refuses or
 * runs on the committed state; never a record merged into a gone record,
 * never a reference left on a merged one, never a deadlock.
 */
describe('mergeEntities: two merges at once', () => {
  const run = async (
    pairs: ReadonlyArray<readonly [number, number]>,
  ): Promise<void> => {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { db } = await import('@spaces/db')
    const { ENTITY_REFS } = await import('@spaces/db/entity-refs')
    const { entity } = await import('@spaces/db/schema')
    const { activity } = await import('@spaces/db/schema/activity')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, inArray, ne, sql } = await import('drizzle-orm')

    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const words = ['Quillbrook', 'Zentropa', 'Harrowgate']
    const ids: Array<string> = []
    for (const w of words)
      ids.push(
        (
          await resolveEntity({
            kind: 'company',
            name: `${w} ${randomUUID().slice(0, 8)}`,
            source: { class: 'manual' },
          })
        ).entityId,
      )
    const results = await Promise.allSettled(
      pairs.map(([l, w]) =>
        mergeEntities({
          winnerId: ids[w],
          loserId: ids[l],
          mergedBy: actor.id,
        }),
      ),
    )
    for (const r of results)
      if (r.status === 'rejected')
        expect(String(r.reason)).toMatch(/One side is already merged/)
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true)

    const rows = await db
      .select({ id: entity.id, mergedIntoId: entity.mergedIntoId })
      .from(entity)
      .where(inArray(entity.id, ids))
    const byId = new Map(rows.map((r) => [r.id, r.mergedIntoId]))
    // Every redirect lands on a live record: the chain is flat.
    for (const r of rows)
      if (r.mergedIntoId) expect(byId.get(r.mergedIntoId)).toBeNull()
    const gone = rows.filter((r) => r.mergedIntoId).map((r) => r.id)
    const stranded: Array<string> = []
    for (const ref of ENTITY_REFS) {
      if (ref.merge.kind === 'none' || gone.length === 0) continue
      const n =
        (
          await db
            .select({ n: sql<number>`count(*)::int` })
            .from(ref.table)
            .where(
              and(
                inArray(ref.column, gone),
                // A merge's own activity row names its loser: that is the
                // record of the merge, written after the repoint.
                ref.table === activity
                  ? ne(activity.verb, 'entity.merged')
                  : undefined,
              ),
            )
        ).at(0)?.n ?? 0
      if (n > 0) stranded.push(`${ref.key}: ${n}`)
    }
    expect(stranded).toEqual([])
  }

  it('A into B beside B into C', async () => {
    for (let i = 0; i < 4; i++)
      await run([
        [0, 1],
        [1, 2],
      ])
  })

  it('A into B beside B into A', async () => {
    for (let i = 0; i < 4; i++)
      await run([
        [0, 1],
        [1, 0],
      ])
  })

  it('A into C beside B into A', async () => {
    for (let i = 0; i < 4; i++)
      await run([
        [0, 2],
        [1, 0],
      ])
  })
})

/**
 * Two merges of different pairs that share a row: a link from A to C, with
 * A merged into B beside C merged into D. Each merge moves the shared link
 * from the row it read, so the two must not run at once or one move is lost.
 */
describe('mergeEntities: two pairs sharing a row', () => {
  it('leaves the shared link on both survivors', async () => {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { db } = await import('@spaces/db')
    const { link } = await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { or, inArray } = await import('drizzle-orm')

    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const words = ['Quillbrook', 'Zentropa', 'Harrowgate', 'Mistlevane']
    for (let round = 0; round < 4; round++) {
      const [a, b, c, d] = await Promise.all(
        words.map(
          async (w) =>
            (
              await resolveEntity({
                kind: 'company',
                name: `${w} ${randomUUID().slice(0, 8)}`,
                source: { class: 'manual' },
              })
            ).entityId,
        ),
      )
      await db.insert(link).values({
        fromEntityId: a,
        toEntityId: c,
        relation: 'mentions',
        source: 'extracted',
      })
      await Promise.all([
        mergeEntities({ winnerId: b, loserId: a, mergedBy: actor.id }),
        mergeEntities({ winnerId: d, loserId: c, mergedBy: actor.id }),
      ])
      const left = await db
        .select({ from: link.fromEntityId, to: link.toEntityId })
        .from(link)
        .where(
          or(
            inArray(link.fromEntityId, [a, c]),
            inArray(link.toEntityId, [a, c]),
          ),
        )
      expect(left).toEqual([])
      const moved = await db
        .select({ from: link.fromEntityId, to: link.toEntityId })
        .from(link)
        .where(inArray(link.fromEntityId, [b]))
      expect(moved).toContainEqual({ from: b, to: d })
    }
  })
})

/**
 * A custom object's identity attribute holds one element. The loser's
 * claim moves with its alias, so the merge must leave the survivor claiming
 * exactly what it shows: the key it does not keep is free for another record.
 */
describe('mergeEntities: a single-valued identity key', () => {
  const setup = async (winnerDomain: string | null) => {
    const { Effect } = await import('effect')
    const { mergeEntities } = await import('./merge')
    const { createObjectProgram, createRecordProgram } =
      await import('../attributes/object-registry')
    const { db } = await import('@spaces/db')
    const { entity, entityAlias, duplicateCandidate } =
      await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq, or } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)
    const pools = await Effect.runPromise(
      createObjectProgram({
        singular: `Pool ${tag}`,
        plural: `Pools ${tag}`,
        identityKeys: ['domain'],
        createdBy: actor.id,
      }),
    )
    const make = (name: string, domain: string | null) =>
      Effect.runPromise(
        createRecordProgram({
          objectId: pools.id,
          name,
          ...(domain === null ? {} : { values: { domain } }),
          actor: { type: 'user', id: actor.id },
          source: 'manual',
        }),
      )
    const loserDomain = `ombudsquill-${tag}.com`
    const winner = await make(`Larkspur ${tag}`, winnerDomain)
    const loser = await make(`Ombudsquill ${tag}`, loserDomain)
    await mergeEntities({
      winnerId: winner.id,
      loserId: loser.id,
      mergedBy: actor.id,
    })
    const shown = (
      await db
        .select({ values: entity.values })
        .from(entity)
        .where(eq(entity.id, winner.id))
    ).at(0)?.values.domain
    const claims = (
      await db
        .select({ v: entityAlias.valueNorm })
        .from(entityAlias)
        .where(
          and(
            eq(entityAlias.entityId, winner.id),
            eq(entityAlias.kind, 'domain'),
            eq(entityAlias.isIdentity, true),
          ),
        )
    )
      .map((r) => r.v)
      .sort()
    const pairsWith = async (id: string) =>
      db
        .select({ id: duplicateCandidate.id })
        .from(duplicateCandidate)
        .where(
          or(
            eq(duplicateCandidate.entityA, id),
            eq(duplicateCandidate.entityB, id),
          ),
        )
    return {
      make,
      loserDomain,
      shown,
      claims,
      pairsWith,
      tag,
      survivorId: winner.id,
    }
  }

  it('gives up the claim the survivor does not show, so another record takes the key', async () => {
    const winnerDomain = `larkspur-${randomUUID().slice(0, 8)}.com`
    const { make, loserDomain, shown, claims, pairsWith, tag } =
      await setup(winnerDomain)
    expect(shown).toBe(winnerDomain)
    expect(claims).toEqual([winnerDomain])
    const next = await make(`Brindlemoor ${tag}`, loserDomain)
    expect(await pairsWith(next.id)).toEqual([])
  })

  it('a later claim on a key given up wins over the survivor’s history row', async () => {
    const { setValuesInTx } = await import('../attributes/values')
    const { mergeEntities } = await import('./merge')
    const { db } = await import('@spaces/db')
    const { entity, entityAlias } = await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { and, eq } = await import('drizzle-orm')
    const [actor] = await db.select({ id: user.id }).from(user).limit(1)

    const { make, loserDomain, survivorId, pairsWith, tag } = await setup(
      `larkspur-${randomUUID().slice(0, 8)}.com`,
    )
    await db.transaction((tx) =>
      setValuesInTx(tx, {
        entityId: survivorId,
        actor: { type: 'user', id: actor.id },
        patch: { domain: null },
      }),
    )
    const later = await make(`Brindlemoor ${tag}`, loserDomain)
    expect(await pairsWith(later.id)).toEqual([])
    await mergeEntities({
      winnerId: survivorId,
      loserId: later.id,
      mergedBy: actor.id,
    })

    const shown = (
      await db
        .select({ values: entity.values })
        .from(entity)
        .where(eq(entity.id, survivorId))
    ).at(0)?.values.domain
    expect(shown).toBe(loserDomain)
    const claims = await db
      .select({ v: entityAlias.valueNorm })
      .from(entityAlias)
      .where(
        and(
          eq(entityAlias.entityId, survivorId),
          eq(entityAlias.kind, 'domain'),
          eq(entityAlias.isIdentity, true),
        ),
      )
    expect(claims.map((c) => c.v)).toEqual([loserDomain])
  })

  it('keeps the claim when the loser fills the survivor’s blank', async () => {
    const { loserDomain, shown, claims } = await setup(null)
    expect(shown).toBe(loserDomain)
    expect(claims).toEqual([loserDomain])
  })
})

describe('mergeEntities and a filing in one space', () => {
  it('keeps the loser’s pin over the survivor’s placement, and snapshots the placement', async () => {
    const { resolveEntity } = await import('./resolve')
    const { mergeEntities } = await import('./merge')
    const { db } = await import('@spaces/db')
    const { entity, entitySpace, mergeEvent, space } =
      await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { eq } = await import('drizzle-orm')

    const tag = randomUUID().slice(0, 8)
    const actor = (await db.select({ id: user.id }).from(user).limit(1)).at(0)
    if (!actor) throw new Error('no user')
    const winner = await resolveEntity({
      kind: 'company',
      name: `PinCo ${tag} W`,
      keys: { domain: `pinco-w-${tag}.com` },
      source: { class: 'manual' },
    })
    const loser = await resolveEntity({
      kind: 'company',
      name: `PinCo ${tag} L`,
      keys: { domain: `pinco-l-${tag}.com` },
      source: { class: 'manual' },
    })
    const spc = (
      await db
        .insert(entity)
        .values({ kind: 'space', canonicalName: `PinSpace ${tag}` })
        .returning({ id: entity.id })
    ).at(0)
    if (!spc) throw new Error('no space')
    await db.insert(space).values({
      entityId: spc.id,
      slug: `pinspace_${tag}`,
      path: `pinspace_${tag}`,
    })
    const placedAt = new Date('2026-11-01T09:00:00Z')
    await db.insert(entitySpace).values([
      {
        entityId: winner.entityId,
        spaceId: spc.id,
        source: 'ai',
        createdBy: null,
        strength: 'adjacent',
        reason: { model: 'stand-in' },
      },
      {
        entityId: loser.entityId,
        spaceId: spc.id,
        source: 'manual',
        createdBy: actor.id,
        isExample: true,
        placedAt,
      },
    ])

    const { mergeEventId } = await mergeEntities({
      winnerId: winner.entityId,
      loserId: loser.entityId,
      mergedBy: actor.id,
    })

    const rows = await db
      .select()
      .from(entitySpace)
      .where(eq(entitySpace.spaceId, spc.id))
    expect(rows).toEqual([
      expect.objectContaining({
        entityId: winner.entityId,
        source: 'manual',
        createdBy: actor.id,
        strength: 'does',
        reason: null,
        isExample: true,
        placedAt,
      }),
    ])
    const snap = (
      await db
        .select({ snapshot: mergeEvent.snapshot })
        .from(mergeEvent)
        .where(eq(mergeEvent.id, mergeEventId))
    ).at(0)?.snapshot
    expect(
      snap?.filter((s) => s.table === 'entity_space').map((s) => s.action),
    ).toEqual(['field_filled', 'dropped'])
    expect(snap?.find((s) => s.action === 'field_filled')?.old).toMatchObject({
      source: 'ai',
      createdBy: null,
      strength: 'adjacent',
    })
  })
})
