import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { and, count, desc, eq, gt, isNotNull, ne } from 'drizzle-orm'
import { db } from '@spaces/db'
import {
  MCP_CALLS_PER_MINUTE,
  MCP_WRITES_PER_DAY,
  mcpCall,
  workspace,
} from '@spaces/db/schema'
import type { McpCallOutcome, McpWriteKind } from '@spaces/db/schema'

/**
 * The MCP call log and the two per-token limits it carries.
 * - One row per `tools/call`, written after the tool has answered: the
 *   token, its owner, the tool, the record ids the answer touched, how it
 *   ended, what it wrote, when and how long. Never the input or the answer.
 * - The limits count the log: calls in the last minute, and writes in the
 *   last 24 hours. A `limited` row counts toward neither, so an assistant
 *   that keeps knocking past a limit does not push it further away.
 * - Ask's calls go to its own run log, never here.
 */

export class McpCallLogFailed extends Schema.TaggedError<McpCallLogFailed>()(
  'McpCallLogFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.mcpCalls
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new McpCallLogFailed({ cause }),
  })

const MINUTE_MS = 60 * 1000
const DAY_MS = 24 * 60 * MINUTE_MS

export type McpLimits = { callsPerMinute: number; writesPerDay: number }

/** The workspace's limits; the defaults when there is no workspace row yet. */
export const readMcpLimitsProgram = Effect.fn('readMcpLimitsProgram')(
  function* (): Effect.fn.Return<McpLimits, McpCallLogFailed> {
    const row = (yield* query(() =>
      db
        .select({
          callsPerMinute: workspace.mcpCallsPerMinute,
          writesPerDay: workspace.mcpWritesPerDay,
        })
        .from(workspace)
        .where(eq(workspace.id, 1)),
    )).at(0)
    return (
      row ?? {
        callsPerMinute: MCP_CALLS_PER_MINUTE,
        writesPerDay: MCP_WRITES_PER_DAY,
      }
    )
  },
)

/** The refusal past the call limit, with the wait until a call is free. */
export function slowDownSentence(perMinute: number, waitMs: number): string {
  const seconds = Math.max(1, Math.ceil(waitMs / 1000))
  return `Slow down: this token may make ${String(perMinute)} calls a minute. Try again in ${String(seconds)} ${seconds === 1 ? 'second' : 'seconds'}.`
}

/** The refusal past the write limit; reads go on being answered. */
export function writesUsedSentence(perDay: number): string {
  return `This token has made its ${String(perDay)} writes for today. Reads still work.`
}

export const READ_ONLY_SENTENCE = 'This token is read-only.'

/**
 * The refusal for a call past the token's minute, or null. The wait is
 * until the call that fills the window ages out of it.
 */
export const callLimitRefusalProgram = Effect.fn('callLimitRefusalProgram')(
  function* (
    tokenId: string,
    limits: McpLimits,
    now: number,
  ): Effect.fn.Return<string | null, McpCallLogFailed> {
    const perMinute = limits.callsPerMinute
    // The perMinute-th newest counted call: while it is inside the window,
    // the window is full.
    const filling = (yield* query(() =>
      db
        .select({ at: mcpCall.at })
        .from(mcpCall)
        .where(
          and(
            eq(mcpCall.tokenId, tokenId),
            ne(mcpCall.outcome, 'limited'),
            gt(mcpCall.at, new Date(now - MINUTE_MS)),
          ),
        )
        .orderBy(desc(mcpCall.at))
        .offset(Math.max(0, perMinute - 1))
        .limit(1),
    )).at(0)
    if (filling === undefined) return null
    return slowDownSentence(perMinute, filling.at.getTime() + MINUTE_MS - now)
  },
)

/** The refusal for a write past the token's last 24 hours, or null. */
export const writeLimitRefusalProgram = Effect.fn('writeLimitRefusalProgram')(
  function* (
    tokenId: string,
    limits: McpLimits,
    now: number,
  ): Effect.fn.Return<string | null, McpCallLogFailed> {
    const written =
      (yield* query(() =>
        db
          .select({ value: count() })
          .from(mcpCall)
          .where(
            and(
              eq(mcpCall.tokenId, tokenId),
              isNotNull(mcpCall.wroteKind),
              gt(mcpCall.at, new Date(now - DAY_MS)),
            ),
          ),
      )).at(0)?.value ?? 0
    return written >= limits.writesPerDay
      ? writesUsedSentence(limits.writesPerDay)
      : null
  },
)

export type McpCallEntry = {
  tokenId: string
  userId: string
  tool: string
  touches: ReadonlyArray<string>
  outcome: McpCallOutcome
  wrote: { kind: McpWriteKind; id: string } | null
  /** When the call arrived. */
  at: Date
  durationMs: number
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Write one call's row. Never fails: a log that cannot be written is said
 * on the server, and the call's answer stands.
 */
export const recordMcpCallProgram = Effect.fn('recordMcpCallProgram')(
  function* (entry: McpCallEntry): Effect.fn.Return<void> {
    yield* query(() =>
      db.insert(mcpCall).values({
        tokenId: entry.tokenId,
        userId: entry.userId,
        // A name the client made up is bounded; it is never the call's input.
        tool: entry.tool.slice(0, 200),
        // The column is uuid[]: an id of another shape would lose the row.
        touches: entry.touches.filter((id) => UUID.test(id)),
        outcome: entry.outcome,
        wroteKind: entry.wrote?.kind ?? null,
        wroteId: entry.wrote?.id ?? null,
        at: entry.at,
        durationMs: Math.max(0, Math.round(entry.durationMs)),
      }),
    ).pipe(
      Effect.catch((failed) =>
        Effect.sync(() => {
          console.error('[mcp] call log write failed', failed.cause)
        }),
      ),
    )
  },
)
