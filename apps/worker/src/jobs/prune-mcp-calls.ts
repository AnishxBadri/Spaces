import { Effect } from 'effect'
import { emptyObject, scheduled } from '../job-data'
import { QUEUES } from '@spaces/core/queue/names'
import { pruneMcpCallsProgram } from '@spaces/core/writes/mcp/prune-calls'
import { JobRetryable } from '../run-job'
import type { JobDef } from '../run-job'

const pruneMcpCallsData = scheduled(emptyObject, {})

/** mcp-call.prune: every MCP call log row past its 90 days, deleted. */
export const pruneMcpCalls: JobDef<typeof pruneMcpCallsData.Type> = {
  name: QUEUES.mcpCallPrune,
  schema: pruneMcpCallsData,
  run: () =>
    pruneMcpCallsProgram().pipe(
      Effect.map(({ deleted }) => `deleted ${String(deleted)}`),
      // A delete by cutoff re-runs as a no-op, so every failure is retryable.
      Effect.catchTag(
        'McpCallPruneFailed',
        (err) =>
          new JobRetryable({
            reason: `mcp call prune failed: ${err.cause instanceof Error ? err.cause.message : String(err.cause)}`,
          }),
      ),
    ),
}
