import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage, Tool } from '@modelcontextprotocol/sdk/types.js'
import { handleMcpRequest } from '../server'

/**
 * The eval's MCP client: the SDK's own client speaking Streamable HTTP to
 * `handleMcpRequest` through an in-process fetch, so every call takes the
 * door a real assistant takes — the token check, the limits, the call log,
 * the read-only rule — with no server started.
 */

const ENDPOINT = 'http://localhost/api/mcp'

/**
 * The SDK's transport behind a plain `Transport`: its `sessionId` getter
 * reads `string | undefined`, which the interface's optional field refuses
 * under `exactOptionalPropertyTypes`.
 */
function relay(inner: StreamableHTTPClientTransport): Transport {
  const outer: Transport = {
    start: () => inner.start(),
    send: (message, options) => inner.send(message, options),
    close: () => inner.close(),
    setProtocolVersion: (version) => inner.setProtocolVersion(version),
  }
  inner.onmessage = (message: JSONRPCMessage) => outer.onmessage?.(message)
  inner.onerror = (error) => outer.onerror?.(error)
  inner.onclose = () => outer.onclose?.()
  return outer
}

/** What one `tools/call` handed back, as the model reads it. */
export type CallResult = { text: string; isError: boolean }

export type EvalClient = {
  /** The token's tool list, as `tools/list` answers it. */
  tools: ReadonlyArray<Tool>
  /** The server's `initialize` note, or null. */
  instructions: string | null
  call: (name: string, args: unknown) => Promise<CallResult>
  close: () => Promise<void>
}

/** Every text block of a result, joined; what a client hands its model. */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .flatMap((block: unknown) =>
      typeof block === 'object' &&
      block !== null &&
      'type' in block &&
      block.type === 'text' &&
      'text' in block &&
      typeof block.text === 'string'
        ? [block.text]
        : [],
    )
    .join('\n')
}

const isArgs = (value: unknown): value is { [key: string]: unknown } =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export async function connectEvalClient(token: string): Promise<EvalClient> {
  const client = new Client({ name: 'spaces-eval', version: '0.0.0' })
  await client.connect(
    relay(
      new StreamableHTTPClientTransport(new URL(ENDPOINT), {
        fetch: (url, init) => handleMcpRequest(new Request(url, init)),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    ),
  )
  const listed = await client.listTools()
  return {
    tools: listed.tools,
    instructions: client.getInstructions() ?? null,
    call: async (name, args) => {
      const result = await client.callTool({
        name,
        arguments: isArgs(args) ? args : {},
      })
      return { text: textOf(result.content), isError: result.isError === true }
    },
    close: () => client.close(),
  }
}
