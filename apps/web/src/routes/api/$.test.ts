import { QueryClient } from '@tanstack/react-query'
import { createRouter } from '@tanstack/react-router'
import { describe, expect, it } from 'vitest'
import { routeTree } from '#/routeTree.gen'
import { unknownApiPath } from './$'

/**
 * A mistyped `/api` path answers a 404 a client can read, not the app's
 * catch-all page and its sign-in redirect.
 */
describe('an unknown /api path', () => {
  it('is claimed by the /api splat, outside the shell’s sign-in guard', () => {
    // The guard is the `_app` layout's, so a path the splat claims answers
    // the same signed in or not.
    const router = createRouter({
      routeTree,
      context: { queryClient: new QueryClient() },
    })
    expect(router.getMatchedRoutes('/api/nope').foundRoute?.id).toBe('/api/$')
    expect(router.getMatchedRoutes('/nope').foundRoute?.id).toBe('/_app/$')
    expect(router.getMatchedRoutes('/api/health').foundRoute?.id).toBe(
      '/api/health',
    )
  })

  it('answers 404 JSON, the one handler for every verb, reading no session', async () => {
    const res = unknownApiPath()
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual({ error: 'not_found' })
  })
})
