import { Clock, Effect, Schema } from 'effect'
import { lt } from 'drizzle-orm'
import { db } from '@spaces/db'
import { mcpCall } from '@spaces/db/schema'

/** How long an MCP call's log row is kept before the daily sweep deletes it. */
export const MCP_CALL_RETENTION_DAYS = 90

const DAY_MS = 24 * 60 * 60 * 1000

export class McpCallPruneFailed extends Schema.TaggedError<McpCallPruneFailed>()(
  'McpCallPruneFailed',
  { cause: Schema.Defect() },
) {}

/** Deletes every `mcp_call` row made more than `retentionDays` ago. */
export const pruneMcpCallsProgram = Effect.fn('pruneMcpCallsProgram')(
  function* (
    retentionDays: number = MCP_CALL_RETENTION_DAYS,
  ): Effect.fn.Return<{ readonly deleted: number }, McpCallPruneFailed> {
    const cutoff = new Date(
      (yield* Clock.currentTimeMillis) - retentionDays * DAY_MS,
    )
    const deleted = yield* Effect.tryPromise({
      try: () =>
        db
          .delete(mcpCall)
          .where(lt(mcpCall.at, cutoff))
          .returning({ id: mcpCall.id }),
      catch: (cause) => new McpCallPruneFailed({ cause }),
    })
    return { deleted: deleted.length }
  },
)
