import { createHash, hkdfSync } from 'node:crypto'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { admin } from 'better-auth/plugins'
import { tanstackStartCookies } from 'better-auth/tanstack-start'
import { and, count, eq, gt, isNull } from 'drizzle-orm'
// eslint-disable-next-line effect/io-is-effect -- better-auth's configuration, not a program: its database hooks are callbacks better-auth runs and awaits.
import { db } from '@spaces/db'
import { invite, user } from '@spaces/db/schema/auth'
import { CLIENT_IP_HEADER } from '#/lib/client-ip'
import { clearSetupToken, verifySetupToken } from '#/lib/setup-token'
import { loadMasterKey } from '@spaces/core/writes/vault/key'

/**
 * Session-signing secret is derived from the master key (HKDF, distinct
 * info label) so the operator manages exactly one secret. BETTER_AUTH_SECRET
 * env still overrides for anyone who wants separate rotation.
 */
function authSecret(): string {
  if (process.env.BETTER_AUTH_SECRET) return process.env.BETTER_AUTH_SECRET
  return Buffer.from(
    // FROZEN: this HKDF info label is a key-derivation input — renaming it
    // re-derives the session secret and signs every user out.
    hkdfSync('sha256', loadMasterKey(), '', 'dealos:better-auth-secret', 32),
  ).toString('base64')
}

/**
 * Auth:
 * - DB-backed revocable sessions, httpOnly cookies.
 * - Roles: admin (settings, integrations, keys, user mgmt) and member.
 * - First run: signup open only while count(user) == 0, guarded server-side,
 *   not by config flag. After that, users arrive via invites only.
 * - APP_URL drives baseURL, cookie security, and OAuth redirect URIs —
 *   the reverse-proxy trap (proxy terminates TLS, app sees http) is solved
 *   by trusting APP_URL, not the request.
 * - Sign-in is rate limited per client address, counted in Postgres so every
 *   app process shares the count. The address is the one `/api/auth/$`
 *   writes into `CLIENT_IP_HEADER`: whether a forwarded header is believed is
 *   the same trap, answered by `TRUST_PROXY`, not by the request.
 */
export const auth = betterAuth({
  baseURL: process.env.APP_URL ?? 'http://localhost:3000',
  secret: authSecret(),
  database: drizzleAdapter(db, { provider: 'pg' }),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 12,
    // A reset link is admin-issued only (`createResetLinkProgram`): leaving
    // `sendResetPassword` unset keeps `/request-password-reset` refusing, so
    // nobody can start a reset for someone else's address.
    revokeSessionsOnPasswordReset: true,
  },
  rateLimit: {
    // On everywhere, not only under NODE_ENV=production: a self-hosted box's
    // NODE_ENV is not a security switch.
    enabled: true,
    storage: 'database',
    // Only email-and-password sign-in gets its own rule; every other path
    // keeps Better Auth's defaults.
    customRules: { '/sign-in/email': { window: 60, max: 5 } },
  },
  advanced: {
    ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
  },
  verification: {
    // A reset row stores only the hash of `reset-password:<token>`, as an
    // invite stores only its token's hash.
    storeIdentifier: {
      default: 'plain',
      overrides: { 'reset-password': 'hashed' },
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (newUser, ctx) => {
          const header = (name: string) =>
            ctx?.request?.headers.get(name) ?? ctx?.headers?.get(name) ?? null

          const [{ value: existing }] = await db
            .select({ value: count() })
            .from(user)

          if (existing === 0) {
            // First run. The /setup one-time token is required here, in the
            // hook, because the public signup endpoint would happily bypass
            // any route-level check.
            const token = header('x-setup-token')
            if (!token || !verifySetupToken(token)) {
              throw new Error(
                'Setup token required. It is printed in the server logs.',
              )
            }
            // Consume the token NOW, not in the after-hook: two concurrent
            // first-run signups both pass the count()==0 check, but only
            // the first finds the file — the second fails verification.
            clearSetupToken()
            return { data: { ...newUser, role: 'admin' } }
          }

          // Signup is permanently closed; the only way in is an invite.
          const raw = header('x-invite-token')
          if (!raw) {
            throw new Error('Signup is closed. Ask an admin for an invitation.')
          }
          const hash = createHash('sha256').update(raw.trim()).digest('hex')
          // Atomic consume: UPDATE ... WHERE usedAt IS NULL ... RETURNING
          // makes single-use a database fact — two concurrent redemptions
          // of the same open invite race the row, and exactly one wins.
          // (usedBy is filled in the after-hook once the user id exists.)
          const inv = (
            await db
              .update(invite)
              .set({ usedAt: new Date() })
              .where(
                and(
                  eq(invite.tokenHash, hash),
                  isNull(invite.usedAt),
                  gt(invite.expiresAt, new Date()),
                ),
              )
              .returning({ role: invite.role, email: invite.email })
          ).at(0)
          if (!inv) {
            throw new Error('This invitation is invalid or has expired.')
          }
          if (
            inv.email &&
            inv.email.toLowerCase() !== newUser.email.toLowerCase()
          ) {
            // Wrong email: hand the invite back — the rightful recipient
            // must still be able to use it.
            await db
              .update(invite)
              .set({ usedAt: null })
              .where(eq(invite.tokenHash, hash))
            throw new Error('This invitation is for a different email address.')
          }
          return { data: { ...newUser, role: inv.role } }
        },
        after: async (created, ctx) => {
          // First admin exists → the front door closes for good.
          clearSetupToken()
          const raw =
            ctx?.request?.headers.get('x-invite-token') ??
            ctx?.headers?.get('x-invite-token') ??
            null
          if (raw) {
            const hash = createHash('sha256').update(raw.trim()).digest('hex')
            await db
              .update(invite)
              .set({ usedAt: new Date(), usedBy: created.id })
              .where(eq(invite.tokenHash, hash))
          }
        },
      },
    },
  },
  plugins: [banCheckOnly(), tanstackStartCookies()],
})

/**
 * The admin plugin for its schema and its refusal of a banned user's session,
 * with every endpoint it defines dropped. Those endpoints (impersonate, set a
 * password, set a role, list a user's sessions, ...) would bypass the guards
 * in the app's own member server fns, so none exists over HTTP or on
 * `auth.api`; an endpoint a later version adds is dropped with the rest.
 */
function banCheckOnly() {
  return {
    ...admin({ defaultRole: 'member', adminRoles: ['admin'] }),
    endpoints: {},
  }
}
