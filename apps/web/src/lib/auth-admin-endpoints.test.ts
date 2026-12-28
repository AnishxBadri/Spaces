import { eq, isNotNull } from 'drizzle-orm'
import { admin } from 'better-auth/plugins'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { account, session, user } from '@spaces/db/schema/auth'

/**
 * Better Auth's admin plugin is mounted for its sign-in ban check alone; its
 * `/admin/*` endpoints would let an admin impersonate a member, read their
 * session tokens or set their password, around the app's own guarded paths.
 * Against the real handler with a real admin session, every endpoint the
 * plugin defines must be absent while the ban keeps refusing sign-in.
 */

vi.hoisted(() => {
  // A fixed secret keeps the auth module off the master-key file in CI.
  process.env.BETTER_AUTH_SECRET ??=
    'admin-endpoints-test-secret-admin-endpoints-test'
})

const { auth } = await import('#/lib/auth')

const ADMIN = { id: 'gate-admin', email: 'gate-admin@spaces.test' }
const MEMBER = { id: 'gate-member', email: 'gate-member@spaces.test' }
const BYSTANDER = { id: 'gate-bystander', email: 'gate-bystander@spaces.test' }
const BANNED = { id: 'gate-banned', email: 'gate-banned@spaces.test' }
const PASSWORD = 'correct horse battery'
const OTHER_PASSWORD = 'staple battery horse correct'

const ORIGIN = new URL(auth.options.baseURL).origin
const url = (path: string) => `${ORIGIN}/api/auth${path}`

/** Every path the plugin defines, read from a fresh instance so an upgrade's new endpoint is covered. */
const pluginPaths = Object.values(
  admin({ defaultRole: 'member', adminRoles: ['admin'] }).endpoints,
).map((endpoint) => endpoint.path)

async function withPassword(id: string, password: string) {
  const ctx = await auth.$context
  await db.insert(account).values({
    id: `${id}-credential`,
    accountId: id,
    providerId: 'credential',
    userId: id,
    password: await ctx.password.hash(password),
  })
}

async function signIn(email: string, password: string): Promise<string> {
  const { headers } = await auth.api.signInEmail({
    body: { email, password },
    returnHeaders: true,
  })
  return headers
    .getSetCookie()
    .map((c) => c.split(';').at(0) ?? '')
    .join('; ')
}

const passwordOf = async (userId: string) =>
  (
    await db
      .select({ password: account.password })
      .from(account)
      .where(eq(account.userId, userId))
  ).at(0)?.password

const userRow = async (id: string) =>
  (
    await db
      .select({ role: user.role, banned: user.banned })
      .from(user)
      .where(eq(user.id, id))
  ).at(0)

let cookie = ''

beforeAll(async () => {
  await db.insert(user).values([
    { ...ADMIN, name: 'Admin', role: 'admin' },
    { ...MEMBER, name: 'Member', role: 'member' },
    { ...BYSTANDER, name: 'Bystander', role: 'member' },
    { ...BANNED, name: 'Banned', role: 'member', banned: true },
  ])
  await withPassword(ADMIN.id, PASSWORD)
  await withPassword(MEMBER.id, PASSWORD)
  await withPassword(BYSTANDER.id, PASSWORD)
  await withPassword(BANNED.id, PASSWORD)
  cookie = await signIn(ADMIN.email, PASSWORD)
})

describe('Better Auth admin endpoints', () => {
  it('enumerates the plugin endpoints', () => {
    expect(pluginPaths.length).toBeGreaterThan(0)
    expect(pluginPaths).toContain('/admin/impersonate-user')
    expect(pluginPaths.every((p) => p.startsWith('/admin/'))).toBe(true)
  })

  it('answers 404 to an admin on every one, GET and POST, and changes nothing', async () => {
    const memberHash = await passwordOf(MEMBER.id)
    const statuses: Record<string, number> = {}
    for (const path of pluginPaths) {
      const get = await auth.handler(
        new Request(`${url(path)}?userId=${MEMBER.id}`, {
          headers: { cookie, origin: ORIGIN },
        }),
      )
      statuses[`GET ${path}`] = get.status
      const post = await auth.handler(
        new Request(url(path), {
          method: 'POST',
          headers: {
            cookie,
            origin: ORIGIN,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            userId: MEMBER.id,
            role: 'admin',
            newPassword: OTHER_PASSWORD,
          }),
        }),
      )
      statuses[`POST ${path}`] = post.status
    }
    const expected = Object.fromEntries(
      Object.keys(statuses).map((key) => [key, 404]),
    )
    expect(statuses).toEqual(expected)

    const impersonations = await db
      .select({ id: session.id })
      .from(session)
      .where(isNotNull(session.impersonatedBy))
    expect(impersonations).toEqual([])
    expect(await userRow(MEMBER.id)).toEqual({ role: 'member', banned: false })
    expect(await userRow(ADMIN.id)).toEqual({ role: 'admin', banned: false })
    // Compared as a boolean so a failure never prints the hash.
    expect((await passwordOf(MEMBER.id)) === memberHash).toBe(true)
  })

  it('removes them from the server API too', () => {
    const exposed = Object.keys(
      admin({ defaultRole: 'member', adminRoles: ['admin'] }).endpoints,
    ).filter((name) => name in auth.api)
    expect(exposed).toEqual([])
  })

  it('still refuses a banned user at sign-in and lets a member in', async () => {
    await expect(signIn(BANNED.email, PASSWORD)).rejects.toThrow()
    const refused = await auth.handler(
      new Request(url('/sign-in/email'), {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ email: BANNED.email, password: PASSWORD }),
      }),
    )
    expect(refused.status).toBe(403)
    expect(refused.headers.getSetCookie()).toEqual([])
    const banned = await db
      .select({ id: session.id })
      .from(session)
      .where(eq(session.userId, BANNED.id))
    expect(banned).toEqual([])

    expect(await signIn(BYSTANDER.email, PASSWORD)).toContain('session_token')
  })

  it('still answers sign-in and get-session over HTTP', async () => {
    const signedIn = await auth.handler(
      new Request(url('/sign-in/email'), {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ email: ADMIN.email, password: PASSWORD }),
      }),
    )
    expect(signedIn.status).toBe(200)
    const fresh = signedIn.headers
      .getSetCookie()
      .map((c) => c.split(';').at(0) ?? '')
      .join('; ')
    expect(fresh).toContain('session_token')

    const current = await auth.handler(
      new Request(url('/get-session'), {
        headers: { cookie: fresh, origin: ORIGIN },
      }),
    )
    expect(current.status).toBe(200)
    const body: unknown = await current.json()
    expect(body).toMatchObject({ user: { id: ADMIN.id, role: 'admin' } })
  })
})
