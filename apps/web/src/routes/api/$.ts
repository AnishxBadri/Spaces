import { createFileRoute } from '@tanstack/react-router'

/**
 * Any `/api` path no other route claims, for every verb, signed in or not.
 * Without it the path falls to the app's catch-all page and its sign-in
 * redirect, which a client calling a mistyped endpoint cannot tell from an
 * answer.
 */
export const unknownApiPath = () =>
  Response.json({ error: 'not_found' }, { status: 404 })

export const Route = createFileRoute('/api/$')({
  server: {
    handlers: {
      ANY: unknownApiPath,
    },
  },
})
