import { Effect, Exit } from 'effect'
import { describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { mcpCall } from '@spaces/db/schema'
import { createApiTokenProgram } from '#web/lib/tokens/store'
import { FIXTURE_ACTOR } from '../../vitest.seed'
import { JobContext } from '../run-job'
import { pruneMcpCalls } from './prune-mcp-calls'

const DAY_MS = 24 * 60 * 60 * 1000

describe('mcp-call.prune', () => {
  it('deletes a row 91 days old and keeps one 89 days old', async () => {
    const token = await Effect.runPromise(
      createApiTokenProgram({ userId: FIXTURE_ACTOR.id, name: 'swept' }),
    )
    const row = (daysAgo: number, tool: string) => ({
      tokenId: token.id,
      userId: FIXTURE_ACTOR.id,
      tool,
      outcome: 'answered' as const,
      at: new Date(Date.now() - daysAgo * DAY_MS),
      durationMs: 3,
    })
    await db.insert(mcpCall).values([row(91, 'old'), row(89, 'kept')])

    const exit = await Effect.runPromiseExit(
      pruneMcpCalls.run({}).pipe(
        Effect.provideService(
          JobContext,
          JobContext.of({
            queue: pruneMcpCalls.name,
            jobId: 'test',
            attempt: 1,
            isFinalAttempt: true,
          }),
        ),
      ),
    )
    expect(exit).toEqual(Exit.succeed('deleted 1'))
    const left = await db.select({ tool: mcpCall.tool }).from(mcpCall)
    expect(left).toEqual([{ tool: 'kept' }])
  })
})
