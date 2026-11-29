import { createMiddleware, createStart } from '@tanstack/react-start'
import { towardClient } from '#/lib/failures'

/**
 * Every server fn's failure on its way to the client, through
 * `towardClient`: the cause logged here once, and the client given the tag
 * and the area's line, never the driver's text, which the serializer would
 * otherwise send along with every own property of the error.
 */
const failureSeam = createMiddleware({ type: 'function' }).server(
  async ({ next }) => {
    try {
      return await next()
    } catch (error) {
      throw towardClient(error)
    }
  },
)

export const startInstance = createStart(() => ({
  functionMiddleware: [failureSeam],
}))
