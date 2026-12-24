import { expect } from '@playwright/test'
import type { Browser, BrowserContext, Page } from '@playwright/test'
import type { Client } from 'pg'

/** Someone the admin invites: who they are and the password they choose. */
export type Invitee = {
  readonly name: string
  readonly email: string
  readonly password: string
}

/**
 * A teammate joins as a real one does: the admin creates an invite on
 * Settings › Members and reads the link off the dialog, and the invited
 * person opens it in a browser of their own and chooses a password. Answers
 * with that person's signed-in browser; the caller closes it.
 */
export async function joinByInvite(input: {
  readonly admin: Page
  readonly browser: Browser
  readonly url: string
  readonly db: <T>(run: (client: Client) => Promise<T>) => Promise<T>
  readonly who: Invitee
}): Promise<BrowserContext> {
  const { admin, who } = input
  await admin.goto(`${input.url}/settings/members`)
  await admin.getByRole('button', { name: 'Invite', exact: true }).click()
  await admin.getByLabel('Email').fill(who.email)
  await admin.getByRole('button', { name: 'Create invite' }).click()
  const link = await admin.getByRole('dialog').locator('code').innerText()
  await admin.getByRole('button', { name: 'Done' }).click()

  const theirs = await input.browser.newContext()
  const join = await theirs.newPage()
  await join.goto(link)
  await join.getByLabel('Your name').fill(who.name)
  await join.getByLabel('Password', { exact: true }).fill(who.password)
  await join.locator('button[type="submit"]').click()
  await expect(join).toHaveURL(/\/spaces/)
  await join.close()

  // People do not sign up within ten seconds of each other, and the sign-up
  // limiter would refuse the third: let its window pass.
  await input.db((client) =>
    client.query(`delete from rate_limit where key like '%/sign-up/%'`),
  )
  return theirs
}
