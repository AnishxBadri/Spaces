import { Cause, Clock, Effect, Exit, Option, Result } from 'effect'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { authenticateBearerProgram } from '#/lib/tokens/store'
import type { TokenUser } from '#/lib/tokens/store'
import type { McpCallOutcome } from '@spaces/db/schema'
import { toolRegistry } from './registry'
import type { ToolAnswer, ToolCaller } from './registry'
import {
  READ_ONLY_SENTENCE,
  callLimitRefusalProgram,
  readMcpLimitsProgram,
  recordMcpCallProgram,
  writeLimitRefusalProgram,
} from './call-log'
import type { McpCallLogFailed } from './call-log'

/**
 * The MCP server: the tool table in
 * `toolRegistry` as a surface a person's own assistant connects to. Ask is
 * the other client of the same table.
 *
 * - Transport: the SDK's web-standard Streamable HTTP transport, stateless —
 *   a fresh server and transport per request, JSON responses, no session.
 * - A per-user bearer token from the token store; no token, a bad one or a
 *   revoked one is a 401 before the MCP layer sees the request, so an
 *   unauthenticated client never learns the tool list.
 * - Every tool runs as the token's user: canRead is theirs.
 * - `tools/list` and `tools/call` are answered on the SDK's underlying
 *   server, from the registry's own JSON Schema and decode, so the SDK never
 *   reads a tool's schema; the answers are the ones its `registerTool` gave.
 * - A read-only token is never listed, and is refused, a tool that writes.
 * - Every `tools/call` is held to the token's limits and logged, refusals
 *   included, without its input or its answer (`call-log`).
 */

const SERVER_INFO = { name: 'spaces', version: '0.1.0' }

const text = (body: string, isError = false): CallToolResult =>
  isError
    ? { content: [{ type: 'text', text: body }], isError: true }
    : { content: [{ type: 'text', text: body }] }

/** How one call ended: the answer, and what its log row says. */
type Settled = {
  result: CallToolResult
  outcome: McpCallOutcome
  touches: ReadonlyArray<string>
  wrote: ToolAnswer['wrote']
}

const ended = (
  outcome: 'refused' | 'limited' | 'failed',
  result: CallToolResult,
): Settled => ({ result, outcome, touches: [], wrote: null })

const FAILED_ON_SERVER = 'The tool failed on the server'

/** A refusal in the words and code the SDK's own tool handler used. */
const invalidParams = (message: string) =>
  text(new McpError(ErrorCode.InvalidParams, message).message, true)

/**
 * One `tools/call`, through the limits, the read-only rule and the tool's
 * decode, to the registry. A typed refusal is the assistant's to read
 * (`isError` with the message); a defect is logged and answered
 * generically, so a stack never leaves the box.
 */
const settleCall = Effect.fn('settleMcpCall')(function* (
  reader: TokenUser,
  caller: ToolCaller,
  name: string,
  args: unknown,
  now: number,
): Effect.fn.Return<Settled, McpCallLogFailed> {
  const limits = yield* readMcpLimitsProgram()
  const slow = yield* callLimitRefusalProgram(reader.tokenId, limits, now)
  if (slow !== null) return ended('limited', text(slow, true))
  const tool = toolRegistry.tools.find((t) => t.name === name)
  if (tool === undefined)
    return ended('refused', invalidParams(`Tool ${name} not found`))
  if (reader.readOnly && tool.writes !== null)
    return ended('refused', text(READ_ONLY_SENTENCE, true))
  const input = tool.decode(args)
  if (Result.isFailure(input))
    return ended(
      'refused',
      invalidParams(
        `Input validation error: Invalid arguments for tool ${name}: ${input.failure}`,
      ),
    )
  if (tool.writes !== null) {
    const full = yield* writeLimitRefusalProgram(reader.tokenId, limits, now)
    if (full !== null) return ended('limited', text(full, true))
  }
  const exit = yield* Effect.exit(
    toolRegistry.call(name, caller, input.success),
  )
  if (Exit.isSuccess(exit))
    return {
      result: text(JSON.stringify(exit.value.value)),
      outcome: 'answered',
      touches: exit.value.touches,
      wrote: exit.value.wrote,
    }
  const failure = Cause.findErrorOption(exit.cause)
  if (Option.isSome(failure) && failure.value.message)
    return ended('refused', text(failure.value.message, true))
  console.error('[mcp] tool failed', Cause.pretty(exit.cause))
  return ended('failed', text(FAILED_ON_SERVER, true))
})

/** Settle a call, then log it; neither a limit's store nor the log fails it. */
const callTool = Effect.fn('callMcpTool')(function* (
  reader: TokenUser,
  caller: ToolCaller,
  name: string,
  args: unknown,
): Effect.fn.Return<CallToolResult> {
  const now = yield* Clock.currentTimeMillis
  const settled = yield* settleCall(reader, caller, name, args, now).pipe(
    Effect.catch((failed) =>
      Effect.sync(() => {
        console.error('[mcp] call limits could not be read', failed.cause)
        return ended('failed', text(FAILED_ON_SERVER, true))
      }),
    ),
  )
  yield* recordMcpCallProgram({
    tokenId: reader.tokenId,
    userId: reader.id,
    tool: name,
    touches: settled.touches,
    outcome: settled.outcome,
    wrote: settled.wrote,
    at: new Date(now),
    durationMs: (yield* Clock.currentTimeMillis) - now,
  })
  return settled.result
})

export function buildMcpServer(reader: TokenUser): McpServer {
  const mcp = new McpServer(SERVER_INFO)
  const caller: ToolCaller = {
    userId: reader.id,
    proposer: { kind: 'token', tokenId: reader.tokenId },
  }
  mcp.server.registerCapabilities({ tools: { listChanged: true } })
  mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: toolRegistry.tools
      .filter((tool) => !(reader.readOnly && tool.writes !== null))
      .map((tool) => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
        execution: { taskSupport: 'forbidden' as const },
      })),
  }))
  // Called through the registry at request time, never captured here, so
  // the external client and Ask share one door.
  mcp.server.setRequestHandler(CallToolRequestSchema, (request) =>
    Effect.runPromise(
      callTool(reader, caller, request.params.name, request.params.arguments),
    ),
  )
  return mcp
}

const unauthorized = () =>
  Response.json(
    { error: 'unauthorized' },
    {
      status: 401,
      headers: { 'www-authenticate': 'Bearer realm="spaces"' },
    },
  )

/**
 * One HTTP request to `/api/mcp`. The token is checked first; only a live
 * one reaches the transport.
 */
export async function handleMcpRequest(request: Request): Promise<Response> {
  // The same store the /api/v1 door authenticates against, but scopes are
  // not consulted: they gate the HttpApi procedures, not the MCP tools. A
  // token with no scopes ('{}') works over MCP; every tool runs as the
  // token's user, so this widens nothing canRead does not already allow.
  const auth = await Effect.runPromiseExit(
    authenticateBearerProgram(request.headers.get('authorization')),
  )
  if (Exit.isFailure(auth)) {
    const failure = Cause.findErrorOption(auth.cause)
    if (Option.isSome(failure) && failure.value._tag === 'ApiTokenUnauthorized')
      return unauthorized()
    // The store could not answer: not the caller's fault, and not a pass.
    console.error('[mcp] token check failed', Cause.pretty(auth.cause))
    return Response.json({ error: 'unavailable' }, { status: 503 })
  }
  // Stateless: no session to DELETE and no standalone stream to GET — the
  // spec's answer for a server that offers neither is 405.
  if (request.method !== 'POST')
    return new Response(null, { status: 405, headers: { allow: 'POST' } })
  const server = buildMcpServer(auth.value)
  // No `sessionIdGenerator`: its absence is what makes the transport
  // stateless, one per request.
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  })
  try {
    await server.connect(transport)
    return await transport.handleRequest(request)
  } finally {
    await server.close()
  }
}
