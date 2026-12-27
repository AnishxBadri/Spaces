import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { dataDir } from '../vault/key'
import { LocalStorage } from './local'

/**
 * `put` is all-or-nothing under a content-addressed key: intake asks
 * `exists(sha)` and skips the write on a yes, so a key that exists must
 * already hold every byte whose digest it is.
 */

const digestOf = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex')

/** A fresh payload per call, so no test meets another's blob. */
let serial = 0
const payload = (label: string): Buffer =>
  Buffer.from(`invented ${label} ${String(serial++)} `.repeat(40))

/** `parts` in order, then a failure when `failAfter` of them were sent. */
function sourceOf(parts: ReadonlyArray<Buffer>, failAfter: number | null) {
  return Readable.from(
    (async function* () {
      for (const [i, part] of parts.entries()) {
        if (failAfter === i) throw new Error('source dropped')
        yield part
      }
      if (failAfter === parts.length) throw new Error('source dropped')
    })(),
  )
}

describe('LocalStorage.put', () => {
  it('leaves nothing under the key when the source breaks mid-stream', async () => {
    const store = new LocalStorage()
    const bytes = payload('broken deck')
    const sha = digestOf(bytes)
    const half = Math.floor(bytes.length / 2)
    await expect(
      store.put(sha, sourceOf([bytes.subarray(0, half)], 1), {}),
    ).rejects.toThrow('source dropped')
    expect(await store.exists(sha)).toBe(false)
  })

  it('shows no blob under the key while its bytes are still arriving', async () => {
    const store = new LocalStorage()
    // Each part is past the write stream's buffer, so the source is asked
    // for a later part only once earlier ones are on disk.
    const parts = Array.from({ length: 8 }, (_, i) =>
      Buffer.alloc(
        64 * 1024,
        `slow deck ${String(serial++)} part ${String(i)}`,
      ),
    )
    const sha = digestOf(Buffer.concat(parts))
    let askedForLast = (): void => undefined
    const waiting = new Promise<void>((resolve) => (askedForLast = resolve))
    let sendLast = (): void => undefined
    const gate = new Promise<void>((resolve) => (sendLast = resolve))
    const source = Readable.from(
      (async function* () {
        yield* parts.slice(0, -1)
        askedForLast()
        await gate
        yield* parts.slice(-1)
      })(),
    )
    const put = store.put(sha, source, {})
    await waiting
    expect(await store.exists(sha)).toBe(false)
    sendLast()
    await put
    expect(digestOf(Buffer.from(await store.getBytes(sha)))).toBe(sha)
  })

  it('takes two puts of one key at once and holds the whole file', async () => {
    const store = new LocalStorage()
    const bytes = payload('sent twice at once')
    const sha = digestOf(bytes)
    const half = Math.floor(bytes.length / 2)
    const halves = [bytes.subarray(0, half), bytes.subarray(half)]
    await Promise.all([
      store.put(sha, sourceOf(halves, null), {}),
      store.put(sha, sourceOf(halves, null), {}),
    ])
    expect(digestOf(Buffer.from(await store.getBytes(sha)))).toBe(sha)
  })

  it('holds the whole file or no file, for every split and every break point', async () => {
    const store = new LocalStorage()
    for (const cuts of [[], [1], [7], [1, 2], [3, 200], [100, 101, 500]]) {
      for (let failAfter = 0; failAfter <= cuts.length + 2; failAfter++) {
        const bytes = payload(`split ${cuts.join('-')} break ${failAfter}`)
        const sha = digestOf(bytes)
        const edges = [0, ...cuts, bytes.length]
        const parts = edges
          .slice(1)
          .map((end, i) => bytes.subarray(edges[i], end))
        const breaks = failAfter <= parts.length ? failAfter : null
        const outcome = await store.put(sha, sourceOf(parts, breaks), {}).then(
          () => 'stored' as const,
          () => 'broke' as const,
        )
        expect(outcome).toBe(breaks === null ? 'stored' : 'broke')
        expect(await store.exists(sha)).toBe(outcome === 'stored')
        if (outcome === 'stored')
          expect(digestOf(Buffer.from(await store.getBytes(sha)))).toBe(sha)
      }
    }
    // A broken put leaves no half-written file behind either.
    expect(await readdir(join(dataDir(), 'blobs', '.incoming'))).toEqual([])
  })

  it('keeps a stored blob whole when a second put of it breaks', async () => {
    const store = new LocalStorage()
    const bytes = payload('twice')
    const sha = digestOf(bytes)
    await store.put(sha, bytes, {})
    await expect(
      store.put(sha, sourceOf([bytes.subarray(0, 3)], 1), {}),
    ).rejects.toThrow('source dropped')
    expect(digestOf(Buffer.from(await store.getBytes(sha)))).toBe(sha)
  })
})
