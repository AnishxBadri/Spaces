import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

/**
 * A stand-in model and embedding server on loopback, so the AI features run
 * with no key and answer the same way every time. It speaks the wire formats
 * the app's adapters send, at the paths they send them to once a
 * credential's base URL points here:
 *
 * - Anthropic Messages, `POST /v1/messages` (base URL `<url>/v1`), plain and
 *   streamed as the real SSE sequence. A structured answer goes back as JSON
 *   text when the request carries `output_config.format`, or as a `json`
 *   tool call when the SDK falls back to its forced `json` tool.
 * - OpenAI Chat Completions, `POST /v1/chat/completions` (base URL
 *   `<url>/v1`), plain and streamed as `data:` chunks ending `[DONE]`;
 *   `response_format` is answered with JSON content.
 * - `POST /v1/embeddings`, OpenAI's shape, `dimensions` honoured.
 * - Ollama (base URL `<url>`): `POST /api/embed`, `POST /api/embeddings`,
 *   `POST /api/chat` (plain and NDJSON-streamed, `format` answered with JSON
 *   content) and `GET /api/tags`.
 *
 * Embeddings feature-hash each lower-cased word into the width asked for
 * (default 768), L2-normalised, so texts sharing words sit near each other.
 * Chat answers come from an ordered rule list, first match wins; with none,
 * a structured request gets the smallest object its schema describes and a
 * plain one the fixed default text. After a tool result comes back, a tool
 * rule answers with its `then` text, so a tool loop ends after one call.
 *
 * Control routes: `POST /__rules` replaces the rules, `GET /__requests`
 * returns every model request received (API keys redacted), `POST /__reset`
 * clears both.
 *
 * From the repo root:
 *
 *   pnpm exec tsx apps/web/src/test/stand-in-model-server.ts --port 4010 [--dims 768] [--rules rules.json]
 */

/** Substrings, case-insensitive; every one given must match. */
export type StandInMatch = { user?: string; system?: string }

export type StandInReply =
  | { text: string }
  | {
      tool: { name: string; input: Record<string, unknown> }
      /** The text once the tool's result is sent back; the default text otherwise. */
      then?: string
    }
  | { object: unknown }

export type StandInRule = { match: StandInMatch; reply: StandInReply }

export type StandInRequest = {
  method: string
  path: string
  headers: Record<string, string>
  body: unknown
}

export type StandInOptions = {
  /** 0 (the default) picks a free port. */
  port?: number
  host?: string
  /** The embedding width when a request names none; 768 by default. */
  dims?: number
  rules?: ReadonlyArray<StandInRule>
  defaultText?: string
}

export type StandInServer = {
  url: string
  port: number
  setRules: (rules: ReadonlyArray<StandInRule>) => void
  requests: () => ReadonlyArray<StandInRequest>
  reset: () => void
  close: () => Promise<void>
}

export const STAND_IN_DEFAULT_TEXT = 'This is the stand-in model answering.'

const STAND_IN_MODELS = ['llama3.2', 'nomic-embed-text']

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const field = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined

const str = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

// ---------------------------------------------------------------- embeddings

/** FNV-1a, 32-bit: stable across runs and platforms. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

/** One text's vector: each word adds ±1 at its hashed slot, then L2-normalised. */
export function standInEmbedding(text: string, dims: number): Array<number> {
  const v = new Array<number>(dims).fill(0)
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const h = fnv1a(word)
    v[h % dims] += fnv1a(`sign:${word}`) & 1 ? 1 : -1
  }
  const norm = Math.hypot(...v)
  // A text with no words still gets a unit vector, so no NaN reaches a cosine.
  if (norm === 0) return v.map((_, i) => (i === 0 ? 1 : 0))
  return v.map((x) => x / norm)
}

const embedTexts = (input: unknown): Array<string> =>
  typeof input === 'string'
    ? [input]
    : Array.isArray(input)
      ? input.filter((t): t is string => typeof t === 'string')
      : []

const widthOf = (body: unknown, fallback: number): number => {
  const asked = field(body, 'dimensions')
  return typeof asked === 'number' && Number.isInteger(asked) && asked > 0
    ? asked
    : fallback
}

const tokensOf = (text: string): number =>
  Math.max(1, Math.ceil(text.length / 4))

const base64Floats = (v: Array<number>): string =>
  Buffer.from(new Float32Array(v).buffer).toString('base64')

// ---------------------------------------------------------------- the rules

function decodeRule(value: unknown): StandInRule | null {
  const match = field(value, 'match') ?? {}
  const reply = field(value, 'reply')
  if (!isRecord(match)) return null
  const user = match.user
  const system = match.system
  if (user !== undefined && typeof user !== 'string') return null
  if (system !== undefined && typeof system !== 'string') return null
  const decodedMatch: StandInMatch = {
    ...(user === undefined ? {} : { user }),
    ...(system === undefined ? {} : { system }),
  }
  if (!isRecord(reply)) return null
  if (typeof reply.text === 'string')
    return { match: decodedMatch, reply: { text: reply.text } }
  if ('object' in reply)
    return { match: decodedMatch, reply: { object: reply.object } }
  const tool = reply.tool
  const name = field(tool, 'name')
  const input = field(tool, 'input') ?? {}
  if (typeof name === 'string' && isRecord(input)) {
    const then = reply.then
    if (then !== undefined && typeof then !== 'string') return null
    return {
      match: decodedMatch,
      reply: { tool: { name, input }, ...(then === undefined ? {} : { then }) },
    }
  }
  return null
}

/** `POST /__rules` takes a bare array or `{rules: [...]}`; null if any rule is malformed. */
export function decodeRules(value: unknown): Array<StandInRule> | null {
  const list = Array.isArray(value) ? value : field(value, 'rules')
  if (!Array.isArray(list)) return null
  const rules: Array<StandInRule> = []
  for (const item of list) {
    const rule = decodeRule(item)
    if (rule === null) return null
    rules.push(rule)
  }
  return rules
}

/** What a chat request says, read the same way whichever provider sent it. */
type ChatView = {
  system: string
  lastUser: string
  /** The conversation ends in a tool's result, so the model owes its answer. */
  afterTool: boolean
  /** The JSON schema of a structured request, `{}` for schemaless JSON; null for plain. */
  schema: unknown
}

type Answer =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; input: Record<string, unknown> }
  | { kind: 'object'; object: unknown }

const contains = (haystack: string, needle: string | undefined): boolean =>
  needle === undefined || haystack.toLowerCase().includes(needle.toLowerCase())

function decide(
  view: ChatView,
  rules: ReadonlyArray<StandInRule>,
  defaultText: string,
): Answer {
  const rule = rules.find(
    (r) =>
      contains(view.lastUser, r.match.user) &&
      contains(view.system, r.match.system),
  )
  if (rule !== undefined) {
    const reply = rule.reply
    if ('text' in reply) return { kind: 'text', text: reply.text }
    if ('object' in reply) return { kind: 'object', object: reply.object }
    if (view.afterTool) return { kind: 'text', text: reply.then ?? defaultText }
    return { kind: 'tool', name: reply.tool.name, input: reply.tool.input }
  }
  if (view.schema !== null)
    return { kind: 'object', object: objectFromSchema(view.schema, 0) }
  return { kind: 'text', text: defaultText }
}

/** The smallest value a JSON schema accepts, deterministic: what an unruled structured request gets. */
export function objectFromSchema(schema: unknown, depth: number): unknown {
  if (!isRecord(schema) || depth > 8) return {}
  if ('const' in schema) return schema.const
  if (Array.isArray(schema.enum) && schema.enum.length > 0)
    return schema.enum[0]
  if ('default' in schema) return schema.default
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const options = schema[key]
    if (Array.isArray(options) && options.length > 0)
      return objectFromSchema(options[0], depth + 1)
  }
  const declared = schema.type
  const type = Array.isArray(declared)
    ? declared.find((t) => t !== 'null')
    : declared
  switch (type) {
    case 'object': {
      const out: Json = {}
      const properties = schema.properties
      if (isRecord(properties))
        for (const [key, sub] of Object.entries(properties))
          out[key] = objectFromSchema(sub, depth + 1)
      return out
    }
    case 'array': {
      const min = typeof schema.minItems === 'number' ? schema.minItems : 0
      return Array.from({ length: min }, () =>
        objectFromSchema(schema.items, depth + 1),
      )
    }
    case 'string':
      switch (schema.format) {
        case 'date':
          return new Date(0).toISOString().slice(0, 10)
        case 'date-time':
          return new Date(0).toISOString()
        case 'email':
          return 'stand-in@model.example'
        case 'uri':
        case 'url':
          return 'https://model.example/'
        default:
          return 'stand-in'
      }
    case 'number':
    case 'integer':
      return typeof schema.minimum === 'number' ? schema.minimum : 0
    case 'boolean':
      return false
    case 'null':
      return null
    default:
      return isRecord(schema.properties)
        ? objectFromSchema({ ...schema, type: 'object' }, depth)
        : {}
  }
}

/** The text of a message's `content`: a string, or the `text` of its parts. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => str(field(part, 'text')) ?? '')
    .filter((t) => t !== '')
    .join('\n')
}

const messagesOf = (body: unknown): Array<unknown> => {
  const messages = field(body, 'messages')
  return Array.isArray(messages) ? messages : []
}

const lastUserText = (messages: Array<unknown>): string => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (field(m, 'role') !== 'user') continue
    const text = textOf(field(m, 'content'))
    if (text !== '') return text
  }
  return ''
}

function anthropicView(body: unknown): ChatView & { jsonTool: boolean } {
  const messages = messagesOf(body)
  const last = messages.at(-1)
  const lastContent = field(last, 'content')
  const afterTool =
    field(last, 'role') === 'user' &&
    Array.isArray(lastContent) &&
    lastContent.some((p) => field(p, 'type') === 'tool_result')
  const tools = field(body, 'tools')
  const jsonTool = Array.isArray(tools)
    ? tools.find((t) => field(t, 'name') === 'json')
    : undefined
  const format = field(field(body, 'output_config'), 'format')
  const schema =
    format !== undefined
      ? (field(format, 'schema') ?? {})
      : jsonTool !== undefined
        ? (field(jsonTool, 'input_schema') ?? {})
        : null
  return {
    system: textOf(field(body, 'system')),
    lastUser: lastUserText(messages),
    afterTool,
    schema,
    jsonTool: format === undefined && jsonTool !== undefined,
  }
}

/** OpenAI Chat Completions and Ollama `/api/chat` share a message shape. */
function chatView(body: unknown, schema: unknown): ChatView {
  const messages = messagesOf(body)
  return {
    system: messages
      .filter((m) => {
        const role = field(m, 'role')
        return role === 'system' || role === 'developer'
      })
      .map((m) => textOf(field(m, 'content')))
      .join('\n'),
    lastUser: lastUserText(messages),
    afterTool: field(messages.at(-1), 'role') === 'tool',
    schema,
  }
}

function openaiSchema(body: unknown): unknown {
  const format = field(body, 'response_format')
  const type = field(format, 'type')
  if (type === 'json_schema')
    return field(field(format, 'json_schema'), 'schema') ?? {}
  return type === 'json_object' ? {} : null
}

function ollamaSchema(body: unknown): unknown {
  const format = field(body, 'format')
  if (format === undefined || format === null || format === '') return null
  return isRecord(format) ? format : {}
}

/** Word-sized pieces for a streamed answer: the same split every time. */
const pieces = (text: string): Array<string> =>
  text.match(/\S+\s*|\s+/g) ?? [text]

const digest = (raw: string): string =>
  createHash('sha256').update(raw).digest('hex').slice(0, 24)

// ---------------------------------------------------------------- responses

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

const writeEvent = (res: ServerResponse, type: string, data: Json): void => {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
}

function anthropicMessages(
  res: ServerResponse,
  body: unknown,
  raw: string,
  rules: ReadonlyArray<StandInRule>,
  defaultText: string,
): void {
  const view = anthropicView(body)
  const answer = decide(view, rules, defaultText)
  const id = digest(raw)
  const model = str(field(body, 'model')) ?? 'stand-in'
  const block:
    | { type: 'text'; text: string }
    | {
        type: 'tool_use'
        id: string
        name: string
        input: unknown
      } =
    answer.kind === 'tool'
      ? {
          type: 'tool_use',
          id: `toolu_${id}`,
          name: answer.name,
          input: answer.input,
        }
      : answer.kind === 'object' && view.jsonTool
        ? {
            type: 'tool_use',
            id: `toolu_${id}`,
            name: 'json',
            input: answer.object,
          }
        : {
            type: 'text',
            text:
              answer.kind === 'text'
                ? answer.text
                : JSON.stringify(answer.object),
          }
  const stopReason = block.type === 'tool_use' ? 'tool_use' : 'end_turn'
  const inputTokens = tokensOf(raw)
  const outputText =
    block.type === 'text' ? block.text : JSON.stringify(block.input)
  const outputTokens = tokensOf(outputText)
  const usage = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  }
  if (field(body, 'stream') !== true) {
    sendJson(res, 200, {
      id: `msg_${id}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [block],
      stop_reason: stopReason,
      stop_sequence: null,
      usage,
    })
    return
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
  })
  writeEvent(res, 'message_start', {
    message: {
      id: `msg_${id}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { ...usage, output_tokens: 1 },
    },
  })
  if (block.type === 'text') {
    writeEvent(res, 'content_block_start', {
      index: 0,
      content_block: { type: 'text', text: '' },
    })
    for (const piece of pieces(block.text))
      writeEvent(res, 'content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: piece },
      })
  } else {
    writeEvent(res, 'content_block_start', {
      index: 0,
      content_block: { ...block, input: {} },
    })
    writeEvent(res, 'content_block_delta', {
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify(block.input),
      },
    })
  }
  writeEvent(res, 'content_block_stop', { index: 0 })
  writeEvent(res, 'message_delta', {
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: outputTokens },
  })
  writeEvent(res, 'message_stop', {})
  res.end()
}

function openaiChat(
  res: ServerResponse,
  body: unknown,
  raw: string,
  rules: ReadonlyArray<StandInRule>,
  defaultText: string,
): void {
  const answer = decide(chatView(body, openaiSchema(body)), rules, defaultText)
  const id = `chatcmpl-${digest(raw)}`
  const model = str(field(body, 'model')) ?? 'stand-in'
  const created = 0
  const content =
    answer.kind === 'text'
      ? answer.text
      : answer.kind === 'object'
        ? JSON.stringify(answer.object)
        : null
  const toolCall =
    answer.kind === 'tool'
      ? {
          id: `call_${digest(raw)}`,
          type: 'function',
          function: {
            name: answer.name,
            arguments: JSON.stringify(answer.input),
          },
        }
      : null
  const finish = toolCall === null ? 'stop' : 'tool_calls'
  const promptTokens = tokensOf(raw)
  const completionTokens = tokensOf(
    content ?? toolCall?.function.arguments ?? '',
  )
  const usage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  }
  if (field(body, 'stream') !== true) {
    sendJson(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content,
            ...(toolCall === null ? {} : { tool_calls: [toolCall] }),
          },
          finish_reason: finish,
        },
      ],
      usage,
    })
    return
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
  })
  const chunk = (choices: Array<Json>, extra: Json = {}): void => {
    res.write(
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices, ...extra })}\n\n`,
    )
  }
  chunk([
    {
      index: 0,
      delta: { role: 'assistant', content: '' },
      finish_reason: null,
    },
  ])
  if (toolCall === null)
    for (const piece of pieces(content ?? ''))
      chunk([{ index: 0, delta: { content: piece }, finish_reason: null }])
  else {
    chunk([
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: toolCall.id,
              type: 'function',
              function: { name: toolCall.function.name, arguments: '' },
            },
          ],
        },
        finish_reason: null,
      },
    ])
    chunk([
      {
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, function: { arguments: toolCall.function.arguments } },
          ],
        },
        finish_reason: null,
      },
    ])
  }
  chunk([{ index: 0, delta: {}, finish_reason: finish }])
  if (field(field(body, 'stream_options'), 'include_usage') === true)
    chunk([], { usage })
  res.write('data: [DONE]\n\n')
  res.end()
}

function ollamaChat(
  res: ServerResponse,
  body: unknown,
  raw: string,
  rules: ReadonlyArray<StandInRule>,
  defaultText: string,
): void {
  const answer = decide(chatView(body, ollamaSchema(body)), rules, defaultText)
  const model = str(field(body, 'model')) ?? 'stand-in'
  const createdAt = new Date(0).toISOString()
  const content =
    answer.kind === 'text'
      ? answer.text
      : answer.kind === 'object'
        ? JSON.stringify(answer.object)
        : ''
  const toolCalls =
    answer.kind === 'tool'
      ? [
          {
            id: `call_${digest(raw)}`,
            function: { name: answer.name, arguments: answer.input },
          },
        ]
      : null
  const done = {
    model,
    created_at: createdAt,
    done: true,
    done_reason: 'stop',
    total_duration: 1_000_000,
    load_duration: 1_000,
    prompt_eval_count: tokensOf(raw),
    prompt_eval_duration: 1_000,
    eval_count: tokensOf(content === '' ? JSON.stringify(toolCalls) : content),
    eval_duration: 1_000,
  }
  // Ollama streams unless told `stream: false`.
  if (field(body, 'stream') === false) {
    sendJson(res, 200, {
      ...done,
      message: {
        role: 'assistant',
        content,
        ...(toolCalls === null ? {} : { tool_calls: toolCalls }),
      },
    })
    return
  }
  res.writeHead(200, { 'content-type': 'application/x-ndjson' })
  const line = (value: Json): void => {
    res.write(`${JSON.stringify(value)}\n`)
  }
  if (toolCalls === null)
    for (const piece of pieces(content))
      line({
        model,
        created_at: createdAt,
        done: false,
        message: { role: 'assistant', content: piece },
      })
  else
    line({
      model,
      created_at: createdAt,
      done: false,
      message: { role: 'assistant', content: '', tool_calls: toolCalls },
    })
  line({ ...done, message: { role: 'assistant', content: '' } })
  res.end()
}

// ---------------------------------------------------------------- the server

const SECRET_HEADERS = new Set(['authorization', 'x-api-key', 'x-goog-api-key'])

function recordedHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    out[name] = SECRET_HEADERS.has(name)
      ? '[redacted]'
      : Array.isArray(value)
        ? value.join(', ')
        : value
  }
  return out
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Array<Buffer> = []
  for await (const chunk of req)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  return Buffer.concat(chunks).toString('utf8')
}

export async function startStandInModelServer(
  options: StandInOptions = {},
): Promise<StandInServer> {
  const dims = options.dims ?? 768
  const defaultText = options.defaultText ?? STAND_IN_DEFAULT_TEXT
  let rules: ReadonlyArray<StandInRule> = options.rules ?? []
  const requests: Array<StandInRequest> = []

  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = req.method ?? 'GET'
    const path = new URL(req.url ?? '/', 'http://stand-in').pathname
    const raw = await readBody(req)
    let body: unknown = null
    if (raw !== '') {
      try {
        body = JSON.parse(raw)
      } catch {
        sendJson(res, 400, {
          error: { type: 'invalid_request_error', message: 'body is not JSON' },
        })
        return
      }
    }

    if (path === '/__rules' && method === 'POST') {
      const next = decodeRules(body)
      if (next === null) {
        sendJson(res, 400, {
          error: 'rules must be an array of {match, reply}',
        })
        return
      }
      rules = next
      sendJson(res, 200, { rules: rules.length })
      return
    }
    if (path === '/__requests' && method === 'GET') {
      sendJson(res, 200, requests)
      return
    }
    if (path === '/__reset' && method === 'POST') {
      rules = []
      requests.length = 0
      sendJson(res, 200, { reset: true })
      return
    }

    requests.push({ method, path, headers: recordedHeaders(req), body })
    const route = `${method} ${path}`
    switch (route) {
      case 'POST /v1/messages':
        return anthropicMessages(res, body, raw, rules, defaultText)
      case 'POST /v1/chat/completions':
        return openaiChat(res, body, raw, rules, defaultText)
      case 'POST /v1/embeddings': {
        const texts = embedTexts(field(body, 'input'))
        const width = widthOf(body, dims)
        const base64 = field(body, 'encoding_format') === 'base64'
        sendJson(res, 200, {
          object: 'list',
          data: texts.map((t, index) => {
            const v = standInEmbedding(t, width)
            return {
              object: 'embedding',
              index,
              embedding: base64 ? base64Floats(v) : v,
            }
          }),
          model: str(field(body, 'model')) ?? 'stand-in',
          usage: {
            prompt_tokens: tokensOf(texts.join(' ')),
            total_tokens: tokensOf(texts.join(' ')),
          },
        })
        return
      }
      case 'POST /api/embed': {
        const texts = embedTexts(field(body, 'input'))
        const width = widthOf(body, dims)
        sendJson(res, 200, {
          model: str(field(body, 'model')) ?? 'stand-in',
          embeddings: texts.map((t) => standInEmbedding(t, width)),
          total_duration: 1_000_000,
          load_duration: 1_000,
          prompt_eval_count: tokensOf(texts.join(' ')),
        })
        return
      }
      case 'POST /api/embeddings':
        sendJson(res, 200, {
          embedding: standInEmbedding(str(field(body, 'prompt')) ?? '', dims),
        })
        return
      case 'POST /api/chat':
        return ollamaChat(res, body, raw, rules, defaultText)
      case 'GET /api/tags':
        sendJson(res, 200, {
          models: STAND_IN_MODELS.map((name) => ({
            name: `${name}:latest`,
            model: `${name}:latest`,
            modified_at: new Date(0).toISOString(),
            size: 0,
            digest: digest(name),
            details: { format: 'gguf', family: name },
          })),
        })
        return
      default:
        sendJson(res, 404, {
          error: {
            type: 'not_found_error',
            message: `stand-in has no ${route}`,
          },
        })
    }
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((cause: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { error: String(cause) })
      else res.end()
    })
  })
  const host = options.host ?? '127.0.0.1'
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, host, () => resolve())
  })
  const address = server.address()
  const port =
    typeof address === 'object' && address !== null ? address.port : 0

  return {
    url: `http://${host}:${String(port)}`,
    port,
    setRules: (next) => {
      rules = next
    },
    requests: () => requests,
    reset: () => {
      rules = []
      requests.length = 0
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: '4010' },
      host: { type: 'string', default: '127.0.0.1' },
      dims: { type: 'string', default: '768' },
      rules: { type: 'string' },
    },
  })
  const rules =
    values.rules === undefined
      ? []
      : decodeRules(JSON.parse(readFileSync(values.rules, 'utf8')))
  if (rules === null) throw new Error(`${values.rules ?? ''}: not a rule list`)
  const server = await startStandInModelServer({
    port: Number(values.port),
    host: values.host,
    dims: Number(values.dims),
    rules,
  })
  process.stdout.write(`stand-in model server on ${server.url}\n`)
  const stop = (): void => {
    server.close().then(
      () => process.exit(0),
      () => process.exit(1),
    )
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

const entry = process.argv.at(1)
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href)
  main().catch((cause: unknown) => {
    process.stderr.write(`${String(cause)}\n`)
    process.exit(1)
  })
