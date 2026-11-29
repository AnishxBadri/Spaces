import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { ServerQueryFailed, serverQuery, serverQueryIn } from './query'

/**
 * A client reads a rejected call's `message`, so a failed query says its
 * area's line there and keeps what the driver said on `cause`, for the log.
 */
describe('serverQuery', () => {
  it('answers what the call answers', async () => {
    await expect(
      Effect.runPromise(serverQuery(() => Promise.resolve(3), 'notes')),
    ).resolves.toBe(3)
  })

  it('rejects with the area’s line, the driver’s text on `cause`', async () => {
    const cause = new Error('Failed query: select 1')
    const refused = Effect.runPromise(
      serverQuery(() => Promise.reject(cause), 'notes'),
    )
    await expect(refused).rejects.toBeInstanceOf(ServerQueryFailed)
    await expect(refused).rejects.toMatchObject({
      message: "Couldn't load notes.",
      cause,
    })
  })

  it('reads as the module’s area unless a write names its own', async () => {
    const query = serverQueryIn('companies')
    const boom = () => Promise.reject(new Error('boom'))
    await expect(Effect.runPromise(query(boom))).rejects.toThrow(
      "Couldn't load companies.",
    )
    await expect(Effect.runPromise(query(boom, 'saveCompany'))).rejects.toThrow(
      "Couldn't save the company.",
    )
  })
})
