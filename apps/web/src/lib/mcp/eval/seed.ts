import { Effect } from 'effect'
import { asc } from 'drizzle-orm'
import { db } from '@spaces/db'
import { user } from '@spaces/db/schema/auth'
import { seedSystemAttributes } from '@spaces/core/writes/attributes/seed'
import { seedStarterTaxonomy } from '@spaces/core/writes/seeds/taxonomy'
import { seedDemoData } from '#/lib/seeds/demo'

/**
 * The demo workspace the eval's own set runs on: what first boot seeds (the
 * system attributes and the starter taxonomy), one member, and the demo data
 * in that member's name — the same records a person who ticks "demo data" at
 * setup gets.
 */

/** The member whose token answers the demo set; `.test` is never a real address. */
export const EVAL_OWNER = {
  id: 'mcp-eval-owner',
  name: 'Dana Okafor',
  email: 'eval-owner@spaces.test',
  emailVerified: true,
  role: 'admin',
}

/** Insert-if-absent throughout; the demo itself only seeds a workspace with no companies. */
export const seedEvalDatabaseProgram = Effect.fn('seedEvalDatabase')(
  function* () {
    yield* Effect.promise(() => seedSystemAttributes())
    yield* Effect.promise(() =>
      db.insert(user).values(EVAL_OWNER).onConflictDoNothing(),
    )
    yield* Effect.promise(() => seedStarterTaxonomy())
    return yield* Effect.promise(() => seedDemoData(EVAL_OWNER.id))
  },
)

/**
 * Whose token answers a set run on someone's own database: the first admin,
 * else the first member, as `pnpm db:seed` picks; null on an empty one.
 */
export const workspaceOwnerProgram = Effect.fn('workspaceOwner')(function* () {
  const rows = yield* Effect.promise(() =>
    db
      .select({ id: user.id, email: user.email, role: user.role })
      .from(user)
      .orderBy(asc(user.createdAt)),
  )
  return rows.find((r) => r.role === 'admin') ?? rows.at(0) ?? null
})
