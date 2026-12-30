import { describe, expect, it } from 'vitest'
import * as queue from '#/lib/queue'

/**
 * The setup file stands the queue in for every test file, this one among
 * them though it mocks nothing: a file that forgot the mock would start a
 * real pg-boss sender per file and leak its pool.
 */
describe('the queue in a test file that mocks nothing', () => {
  it('is the stub', () => {
    expect('enqueued' in queue).toBe(true)
  })
})
