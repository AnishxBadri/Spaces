import { Effect, Exit, Schema } from 'effect'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import {
  entity,
  entitySpace,
  feed,
  feedItem,
  feedSpace,
  integration,
  signal,
  space,
  spaceWatch,
} from '@spaces/db/schema'
import { defineManifest, toManifestJson } from '@spaces/sdk'
import { jsonRecord, toJson } from '@spaces/core/json'
import { setSpaceCriteriaLine } from '@spaces/core/writes/standing/write'
import {
  addSpaceWatchProgram,
  spaceMovingProgram,
  spaceWatchingProgram,
} from './watching'
import type { SpaceMoving } from './watching'

/**
 * The space page's watching reads and Add watch's write, against this
 * worker's test database (truncated before the file).
 */

const manifest = (id: string, name: string, watch: boolean) =>
  jsonRecord(
    toJson(
      toManifestJson(
        defineManifest({
          manifestVersion: 1,
          id,
          version: '0.1.0',
          sdk: '^1.5',
          name,
          description: 'A test engine.',
          settings: Schema.Struct({}),
          jobs: watch
            ? {
                watch: {
                  trigger: 'watch',
                  uses: ['Spaces'],
                  settings: Schema.Struct({
                    criteria: Schema.optionalKey(Schema.String),
                    cap: Schema.Int.check(
                      Schema.isBetween({ minimum: 1, maximum: 100 }),
                    ).pipe(Schema.withDecodingDefaultKey(Effect.succeed(10))),
                  }),
                },
              }
            : {
                tick: {
                  trigger: 'schedule',
                  schedule: '0 * * * *',
                  uses: ['Log'],
                },
              },
        }),
      ),
    ),
  )

const anIntegration = async (
  id: string,
  name: string,
  values: {
    watch?: boolean
    enabled?: boolean
    status?: 'enabled' | 'degraded' | 'disabled'
    lastError?: string
  } = {},
) => {
  const row = (
    await db
      .insert(integration)
      .values({
        capabilityId: id,
        version: '0.1.0',
        enabled: values.enabled ?? true,
        status: values.status ?? 'enabled',
        lastError: values.lastError ?? null,
        manifest: manifest(id, name, values.watch ?? true),
      })
      .returning({ id: integration.id })
  ).at(0)
  if (!row) throw new Error('no integration')
  return row.id
}

let n = 0
const aSpace = async (
  name: string,
  parent?: { id: string; path: string },
  criteria: string | null = null,
) => {
  n += 1
  const slug = `w${n}`
  const ent = (
    await db
      .insert(entity)
      .values({ kind: 'space', canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!ent) throw new Error('no space')
  const path = parent === undefined ? slug : `${parent.path}.${slug}`
  await db.insert(space).values({
    entityId: ent.id,
    parentId: parent?.id ?? null,
    slug,
    path,
  })
  if (criteria !== null)
    await db.transaction((tx) =>
      setSpaceCriteriaLine(tx, null, ent.id, criteria),
    )
  return { id: ent.id, path }
}

const aCompany = async (name: string, spaceIds: Array<string>) => {
  const ent = (
    await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!ent) throw new Error('no company')
  for (const spaceId of spaceIds)
    await db.insert(entitySpace).values({ entityId: ent.id, spaceId })
  return ent.id
}

const user = async () =>
  (await db.execute<{ id: string }>('select id from "user" limit 1')).rows[0].id

const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) throw new Error('expected a refusal')
  const reason = exit.cause.reasons.find((r) => r._tag === 'Fail')
  if (reason?._tag !== 'Fail') throw new Error('expected a typed failure')
  return reason.error
}

describe('Add watch', () => {
  it('saves a manual watch, blanks a setting equal to the criteria, and refuses the same lens twice', async () => {
    const s = await aSpace('Manufacturing', undefined, 'Factories in orbit.')
    const exa = await anIntegration('exa', 'Exa')
    const me = await user()
    const saved = await Effect.runPromise(
      addSpaceWatchProgram(me, {
        spaceId: s.id,
        integrationId: exa,
        values: { criteria: 'Factories in orbit.', cap: '7' },
        cadenceMinutes: null,
      }),
    )
    const row = (
      await db.select().from(spaceWatch).where(eq(spaceWatch.id, saved.id))
    ).at(0)
    expect(row).toMatchObject({
      spaceId: s.id,
      integrationId: exa,
      settings: { cap: 7 },
      cadenceMinutes: null,
      createdBy: me,
    })
    const again = await Effect.runPromiseExit(
      addSpaceWatchProgram(me, {
        spaceId: s.id,
        integrationId: exa,
        values: { criteria: '', cap: '7' },
        cadenceMinutes: 1440,
      }),
    )
    expect(failureOf(again)).toMatchObject({
      message: 'Already watching this',
      watchId: saved.id,
    })
  })

  it('refuses an engine that is not running, one with no watch, and a setting its schema refuses', async () => {
    const s = await aSpace('Refusals')
    const me = await user()
    const degraded = await anIntegration('degraded', 'Degraded', {
      status: 'degraded',
      lastError: 'Exa key removed',
    })
    const plain = await anIntegration('plain', 'Plain', { watch: false })
    const exa = await anIntegration('exa2', 'Exa')
    const add = (integrationId: string, cap: string) =>
      Effect.runPromiseExit(
        addSpaceWatchProgram(me, {
          spaceId: s.id,
          integrationId,
          values: { cap },
          cadenceMinutes: null,
        }),
      )
    expect(failureOf(await add(degraded, '5'))).toMatchObject({
      message: 'Degraded is not running — Exa key removed',
    })
    expect(failureOf(await add(plain, '5'))).toMatchObject({
      message: 'That plugin offers no watch',
    })
    expect(failureOf(await add(exa, '500'))).toMatchObject({
      errors: { cap: 'must be between 1 and 100' },
    })
    expect(
      await db.select().from(spaceWatch).where(eq(spaceWatch.spaceId, s.id)),
    ).toEqual([])
  })
})

describe('spaceWatchingProgram', () => {
  it('reads the watches and why a stopped engine cannot run, the engines to add with, and the installed ones', async () => {
    const s = await aSpace('Watched')
    const exa = await anIntegration('exa3', 'Exa')
    const harmonic = await anIntegration('harmonic', 'Harmonic', {
      status: 'degraded',
      lastError: 'Harmonic key removed',
    })
    await anIntegration('plain2', 'Plain', { watch: false })
    const insertWatch = async (
      integrationId: string,
      settings: { [k: string]: string | number },
    ) => {
      const row = (
        await db
          .insert(spaceWatch)
          .values({ spaceId: s.id, integrationId, settings })
          .returning({ id: spaceWatch.id })
      ).at(0)
      if (!row) throw new Error('no watch')
      return row.id
    }
    const fabs = await insertWatch(exa, { criteria: 'Orbital fabs', cap: 5 })
    const tugs = await insertWatch(harmonic, { cap: 3 })

    // No run yet: `job_run` is runJob's alone to write, so none is seeded.
    const watching = await Effect.runPromise(spaceWatchingProgram(s.id))
    expect(
      watching.watches.map((w) => ({
        id: w.id,
        engine: w.engine,
        label: w.label,
        run: w.run,
        stopped: w.stopped,
      })),
    ).toEqual([
      {
        id: fabs,
        engine: 'Exa',
        label: 'Orbital fabs',
        run: null,
        stopped: null,
      },
      {
        id: tugs,
        engine: 'Harmonic',
        label: 'Harmonic',
        run: null,
        stopped: 'Harmonic key removed',
      },
    ])
    // Earlier tests in this file left their engines behind; read only ours.
    const ids = watching.engines.map((e) => e.integrationId)
    expect(ids).toContain(exa)
    expect(ids).not.toContain(harmonic)
    expect(
      watching.engines.find((e) => e.integrationId === exa)?.form,
    ).toMatchObject({
      ok: true,
      // Declaration order, though jsonb keeps keys shortest first.
      fields: [{ key: 'criteria' }, { key: 'cap' }],
    })
    expect(watching.installed).toContain('Harmonic')
    expect(watching.installed).not.toContain('Plain')
  })
})

describe('spaceMovingProgram', () => {
  it("lists signals on the space's members and its subspaces' newest first, with the subspace they came via and their source", async () => {
    const root = await aSpace('In-space manufacturing')
    const sub = await aSpace('Pharma in orbit', root)
    const exa = await anIntegration('exa4', 'Exa')
    const varda = await aCompany('Varda', [sub.id])
    const both = await aCompany('Both', [root.id, sub.id])
    const outsider = await aCompany('Outsider', [])
    const emit = (
      entityId: string,
      title: string,
      at: string,
      fromExa: boolean,
    ) => ({
      entityId,
      source: fromExa ? 'exa4' : 'manual',
      payload: {
        kind: 'web',
        title,
        url: 'https://news.example/varda',
        refs: ['event:00000000-0000-4000-8000-000000000009'],
      },
      sourceClass: fromExa ? ('integration' as const) : ('manual' as const),
      sourceRef: fromExa ? exa : null,
      observedAt: new Date(at),
    })
    await db
      .insert(signal)
      .values([
        emit(varda, 'Varda raised', '2026-10-08T09:00:00Z', true),
        emit(varda, 'Varda landed', '2026-10-10T09:00:00Z', true),
        emit(both, 'Both hired', '2026-10-09T09:00:00Z', false),
        emit(outsider, 'Not here', '2026-10-10T10:00:00Z', true),
      ])

    const moving = await Effect.runPromise(spaceMovingProgram(root.id))
    expect(
      moving.map((m) => ({
        record: m.recordName,
        title: m.title,
        via: m.via?.name ?? null,
        source: m.source,
      })),
    ).toEqual([
      {
        record: 'Varda',
        title: 'Varda landed',
        via: 'Pharma in orbit',
        source: 'Exa',
      },
      { record: 'Both', title: 'Both hired', via: null, source: 'manual' },
      {
        record: 'Varda',
        title: 'Varda raised',
        via: 'Pharma in orbit',
        source: 'Exa',
      },
    ])
    expect(moving.at(0)).toMatchObject({
      url: 'https://news.example/varda',
      refs: ['event:00000000-0000-4000-8000-000000000009'],
    })
  })
})

describe("What's moving with feeds", () => {
  const aFeedWith = async (
    name: string,
    spaceId: string,
    stories: ReadonlyArray<{ title: string; at: string }>,
  ) => {
    const row = (
      await db
        .insert(feed)
        .values({ name, url: `https://${name}.example/feed`, lastStatus: 'ok' })
        .returning({ id: feed.id })
    ).at(0)
    if (!row) throw new Error('no feed')
    await db.insert(feedSpace).values({ feedId: row.id, spaceId })
    await db.insert(feedItem).values(
      stories.map((s) => ({
        feedId: row.id,
        key: s.title,
        title: s.title,
        url: `https://${name}.example/${s.title}`,
        publishedAt: new Date(s.at),
      })),
    )
    return row.id
  }

  const signalOn = (entityId: string, title: string, at: string) => ({
    entityId,
    source: 'manual',
    payload: { kind: 'web', title },
    sourceClass: 'manual' as const,
    observedAt: new Date(at),
  })

  const kinds = (moving: ReadonlyArray<SpaceMoving>) =>
    moving.map((m) =>
      m.kind === 'signal'
        ? `signal:${m.signal.title ?? ''}`
        : `headline:${m.headline.title}`,
    )

  it('merges a feed’s headlines among three signals, newest first, at most two of them', async () => {
    const s = await aSpace('Launch vehicles')
    const skyroot = await aCompany('Skyroot', [s.id])
    await db
      .insert(signal)
      .values([
        signalOn(skyroot, 'Fired', '2026-11-16T10:00:00Z'),
        signalOn(skyroot, 'Hired', '2026-11-14T10:00:00Z'),
        signalOn(skyroot, 'Raised', '2026-11-12T10:00:00Z'),
      ])
    await aFeedWith('spacenews', s.id, [
      { title: 'Newest', at: '2026-11-16T12:00:00Z' },
      { title: 'Second', at: '2026-11-15T12:00:00Z' },
      { title: 'Third', at: '2026-11-13T12:00:00Z' },
    ])
    const watching = await Effect.runPromise(spaceWatchingProgram(s.id))
    expect(watching.feeds.map((f) => f.name)).toEqual(['spacenews'])
    expect(kinds(watching.moving)).toEqual([
      'headline:Newest',
      'signal:Fired',
      'headline:Second',
      'signal:Hired',
      'signal:Raised',
    ])
  })

  it('holds ten fresh headlines and no signals to two', async () => {
    const s = await aSpace('Busy feed')
    await aFeedWith(
      'firehose',
      s.id,
      Array.from({ length: 10 }, (_, i) => ({
        title: `Story ${String(i)}`,
        at: new Date(Date.UTC(2026, 10, 16, 12, i)).toISOString(),
      })),
    )
    const watching = await Effect.runPromise(spaceWatchingProgram(s.id))
    expect(kinds(watching.moving)).toEqual([
      'headline:Story 9',
      'headline:Story 8',
    ])
  })

  it('holds two headlines from each feed, not two in all', async () => {
    const s = await aSpace('Two feeds')
    await aFeedWith('launchwire', s.id, [
      { title: 'Skyroot fires', at: '2026-11-16T12:00:00Z' },
      { title: 'Agnikul pad', at: '2026-11-16T10:00:00Z' },
      { title: 'Older', at: '2026-11-10T10:00:00Z' },
    ])
    await aFeedWith('orbitdesk', s.id, [
      { title: 'Licences', at: '2026-11-15T12:00:00Z' },
      { title: 'Bridge', at: '2026-11-09T12:00:00Z' },
    ])
    const watching = await Effect.runPromise(spaceWatchingProgram(s.id))
    expect(kinds(watching.moving)).toEqual([
      'headline:Skyroot fires',
      'headline:Agnikul pad',
      'headline:Licences',
      'headline:Bridge',
    ])
  })
})
