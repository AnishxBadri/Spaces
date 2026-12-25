import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ChildProcess } from 'node:child_process'

/**
 * The stand-in model server beside the simulation: the app's AI calls go to
 * it once a Settings credential's base URL points here, and it answers from
 * the rules a spec sets. Started as a process, as the worker is, because this
 * package imports nothing from the workspace: apps/web's own tsx runs the
 * file, which needs nothing but Node's builtins.
 */

const REPO = fileURLToPath(new URL('../../../', import.meta.url))
const WEB = join(REPO, 'apps/web')
const TSX = join(WEB, 'node_modules/.bin/tsx')
const SERVER = join(WEB, 'src/test/stand-in-model-server.ts')

/** Every vector the stand-in hands back is this wide unless a request asks otherwise: the pin's width. */
export const SIM_MODEL_DIMS = 768

/** Substrings, case-insensitive; every one given must match. */
export type ModelMatch = { readonly user?: string; readonly system?: string }

export type ModelReply =
  | { readonly text: string }
  | {
      readonly tool: {
        readonly name: string
        readonly input: Record<string, unknown>
      }
      readonly then?: string
    }
  | { readonly object: unknown }

/** One rule, first match wins; the server's own `StandInRule`, restated. */
export type ModelRule = {
  readonly match: ModelMatch
  readonly reply: ModelReply
}

/** One model request the stand-in received, API keys redacted. */
export type ModelRequest = {
  readonly method: string
  readonly path: string
  readonly headers: Record<string, string>
  readonly body: unknown
}

export type SimModel = {
  /** `http://127.0.0.1:<port>`, no trailing slash. */
  readonly url: string
  readonly stop: () => Promise<void>
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => {
        if (address === null || typeof address === 'string')
          reject(new Error('[sim] could not pick a free port'))
        else resolve(address.port)
      })
    })
  })
}

function running(proc: ChildProcess): boolean {
  return proc.exitCode === null && proc.signalCode === null
}

/**
 * Start the stand-in on a free loopback port, its output appended to
 * `logFile`, and wait until its control route answers.
 */
export async function startSimModel(logFile: string): Promise<SimModel> {
  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const log = createWriteStream(logFile, { flags: 'a' })
  const child = spawn(
    TSX,
    [SERVER, '--port', String(port), '--dims', String(SIM_MODEL_DIMS)],
    { cwd: WEB, stdio: 'pipe' },
  )
  child.stdout.pipe(log, { end: false })
  child.stderr.pipe(log, { end: false })

  const stop = async () => {
    if (running(child)) {
      const exited = new Promise((r) => child.once('exit', r))
      child.kill('SIGTERM')
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))])
      if (running(child)) child.kill('SIGKILL')
    }
    log.end()
  }

  const deadline = Date.now() + 30_000
  for (;;) {
    if (!running(child)) {
      await stop()
      throw new Error(
        `[sim] the stand-in model server exited on boot (${child.exitCode ?? child.signalCode}) — see ${logFile}`,
      )
    }
    try {
      if ((await fetch(`${url}/__requests`)).ok) break
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      await stop()
      throw new Error(
        `[sim] the stand-in model server did not answer within 30s`,
      )
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  return { url, stop }
}

/** One control route: a GET, or a POST of `body` as JSON. */
async function control(url: string, path: string, body?: unknown) {
  const res = await fetch(
    `${url}${path}`,
    body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
  )
  if (!res.ok)
    throw new Error(
      `[sim] stand-in ${path} answered ${res.status}: ${await res.text()}`,
    )
  const answer: unknown = await res.json()
  return answer
}

/** Replace the stand-in's rules. */
export async function setModelRules(
  url: string,
  rules: ReadonlyArray<ModelRule>,
): Promise<void> {
  await control(url, '/__rules', rules)
}

const isRequest = (value: unknown): value is ModelRequest =>
  typeof value === 'object' &&
  value !== null &&
  typeof Reflect.get(value, 'method') === 'string' &&
  typeof Reflect.get(value, 'path') === 'string' &&
  typeof Reflect.get(value, 'headers') === 'object'

/** Every model request the stand-in has received since its start or last reset. */
export async function modelRequests(url: string): Promise<Array<ModelRequest>> {
  const answer = await control(url, '/__requests')
  if (!Array.isArray(answer))
    throw new Error('[sim] stand-in /__requests answered no list')
  return answer.filter(isRequest)
}

/** Clear the rules and the request log. */
export async function resetModel(url: string): Promise<void> {
  await control(url, '/__reset', {})
}
