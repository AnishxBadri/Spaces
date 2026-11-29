import { act } from 'react'
import type { JSX } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import './join'

/**
 * The invitation page as a link opens it: the search decoded, the loader
 * run, the page mounted in happy-dom with the router and server fns
 * stubbed. A link with no usable token is the invalid page with no form,
 * and the server is never asked about it.
 */

await vi.hoisted(async () => {
  const { installHappyGlobals } = await import('#/test/happy-globals')
  installHappyGlobals('http://localhost/join')
})

type JoinOptions = {
  validateSearch: { parse: (raw: unknown) => { token: string } }
  loaderDeps: (a: { search: { token: string } }) => { token: string }
  loader: (a: { deps: { token: string } }) => Promise<unknown>
  component: () => JSX.Element
}

const route = vi.hoisted(() => {
  const state: {
    options: JoinOptions | null
    data: unknown
    search: { token: string }
  } = { options: null, data: null, search: { token: '' } }
  return state
})

const server = vi.hoisted(() => ({
  getInvitePreview: vi.fn(),
}))

vi.mock('#/lib/auth-client', () => ({ authClient: {} }))
vi.mock('#/lib/server-fns', () => ({
  getSession: vi.fn(() => Promise.resolve(null)),
  getInvitePreview: server.getInvitePreview,
}))
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: JoinOptions) => {
    route.options = options
    return {
      options,
      useLoaderData: () => route.data,
      useSearch: () => route.search,
    }
  },
  redirect: vi.fn(),
  useNavigate: () => vi.fn(),
}))

let root: Root | null = null

afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.replaceChildren()
  server.getInvitePreview.mockReset()
})

async function open(raw: Record<string, unknown>): Promise<void> {
  const options = route.options
  if (options === null) throw new Error('no join route')
  const search = options.validateSearch.parse(raw)
  route.search = search
  route.data = await options.loader({ deps: options.loaderDeps({ search }) })
  const Join = options.component
  const host = document.createElement('div')
  document.body.append(host)
  const r = createRoot(host)
  root = r
  act(() => r.render(<Join />))
}

describe('the invitation page', () => {
  it.each([
    ['no token', {}],
    ['an empty token', { token: '' }],
    ['a blank token', { token: '   ' }],
    ['a token too long to be one', { token: 'x'.repeat(201) }],
  ])('with %s says the link is invalid, with no form', async (_, raw) => {
    await open(raw)
    expect(document.querySelector('h1')?.textContent).toBe(
      'This invitation isn’t valid',
    )
    expect(document.querySelector('form')).toBeNull()
    expect(server.getInvitePreview).not.toHaveBeenCalled()
  })

  it('with a valid token draws the form', async () => {
    server.getInvitePreview.mockResolvedValue({
      valid: true,
      email: 'priya@fund.example',
      role: 'member',
      workspaceName: 'Acme Ventures',
    })
    await open({ token: 'tok_abc' })
    expect(server.getInvitePreview).toHaveBeenCalledWith({
      data: { token: 'tok_abc' },
    })
    expect(document.querySelector('h1')?.textContent).toBe('Join Acme Ventures')
    expect(document.querySelector('form')).not.toBeNull()
  })
})
