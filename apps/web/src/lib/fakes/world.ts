import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { workspaceRoot } from '@spaces/core/writes/vault/key'
import type {
  FakeDriveSeedItem,
  FakeFathomApi,
  FakeGmailApi,
  FakeGranolaApi,
  WorldFeed,
} from '@spaces/sdk/testing'

/**
 * The provider fakes the host itself answers from under
 * `SPACES_FAKE_PROVIDERS=1`: the mailboxes an attachment is fetched back from,
 * the recorder a pasted key is checked against, the Drive a pick list shows.
 *
 * - `SPACES_FAKE_WORLD=<file>` names a world file. With one, the fakes start
 *   empty and take its lines as each comes due, so this process and the
 *   worker, which reads the same file, hold the same mailbox and tree.
 *   Without one they hold the fakes' built-in demo data.
 * - With a world file, the web a guarded fetch reads is the file's too: a
 *   page it names is served, any other address is a 404, and nothing
 *   leaves the machine. Without one the real web is read, as in dev.
 * - Nothing here is imported unless the flag is on: the fakes ship with the
 *   SDK's test support, which a live process never loads.
 */

const FAKE_PROVIDERS_ENV = 'SPACES_FAKE_PROVIDERS'
const FAKE_WORLD_ENV = 'SPACES_FAKE_WORLD'

export const fakeProvidersOn = (): boolean =>
  process.env[FAKE_PROVIDERS_ENV] === '1'

const PLUGIN_ID = /^[a-z0-9][a-z0-9-]*$/

/**
 * Whether the worker hands `pluginId` a stand-in key, so a missing key is not
 * missing: the flag is on and the plugin commits a cassette in this
 * workspace. Only a plugin that requires a key is asked, and a keyed
 * plugin's fake is its cassette. Off, always false, and the disk is not read.
 */
export const fakeKeyStandsIn = (pluginId: string): boolean => {
  if (!fakeProvidersOn()) return false
  const root = workspaceRoot()
  return (
    root !== null &&
    PLUGIN_ID.test(pluginId) &&
    existsSync(
      join(root, 'plugins', pluginId, 'fixtures', 'cassette', 'cassette.json'),
    )
  )
}

/**
 * The reader over the world file at `file`. A file that is not there yet
 * reads as empty, so a run may start before its first line is written.
 */
export const worldFeedFrom = async (file: string): Promise<WorldFeed> => {
  const { makeWorldFeed } = await import('@spaces/sdk/testing')
  return makeWorldFeed({
    version: () => {
      const stat = statSync(file, { throwIfNoEntry: false })
      return stat === undefined ? 'absent' : `${stat.size}:${stat.mtimeMs}`
    },
    text: () =>
      statSync(file, { throwIfNoEntry: false }) === undefined
        ? ''
        : readFileSync(file, 'utf8'),
  })
}

let feed: Promise<WorldFeed | null> | null = null

/** This process's reader over the named world file; null when none is named. */
const worldFeed = (): Promise<WorldFeed | null> => {
  if (feed === null) {
    const file = process.env[FAKE_WORLD_ENV]
    feed =
      file === undefined || file === ''
        ? Promise.resolve(null)
        : worldFeedFrom(file)
  }
  return feed
}

const mailboxes = new Map<string, Promise<FakeGmailApi>>()

/**
 * The fake mailbox of `account` (a connection's address; the owner's when
 * null), holding every world line of its that is due. One per account once
 * the world names its owner, as the worker's fakes hold them.
 */
export const fakeMailbox = async (
  account: string | null = null,
): Promise<FakeGmailApi> => {
  const world = await worldFeed()
  const { makeFakeGmailApi, worldAccountKey } =
    await import('@spaces/sdk/testing')
  const key = worldAccountKey(world?.owner() ?? null, account)
  let mailbox = mailboxes.get(key)
  if (mailbox === undefined) {
    mailbox = Promise.resolve(
      makeFakeGmailApi(world === null ? {} : { seed: [] }),
    )
    mailboxes.set(key, mailbox)
  }
  const api = await mailbox
  world?.catchUp('gmail', { gmail: api }, account)
  return api
}

let recorder: Promise<FakeGranolaApi> | null = null

/** The fake recorder, holding every world line that is due. */
export const fakeRecorder = async (): Promise<FakeGranolaApi> => {
  const world = await worldFeed()
  if (recorder === null)
    recorder = import('@spaces/sdk/testing').then(({ makeFakeGranolaApi }) =>
      makeFakeGranolaApi(world === null ? {} : { seed: [] }),
    )
  const api = await recorder
  world?.catchUp('granola', { granola: api })
  return api
}

/** Where the fake Fathom answers: a recorder request under it is Fathom's. */
export const FAKE_FATHOM_BASE = 'https://api.fathom.ai/'

let fathom: Promise<FakeFathomApi> | null = null

/** The fake Fathom, holding every world line that is due. */
export const fakeFathom = async (): Promise<FakeFathomApi> => {
  const world = await worldFeed()
  if (fathom === null)
    fathom = import('@spaces/sdk/testing').then(({ makeFakeFathomApi }) =>
      makeFakeFathomApi(world === null ? {} : { seed: [] }),
    )
  const api = await fathom
  world?.catchUp('fathom', { fathom: api })
  return api
}

/** The fake Drive's tree as it stands now, root first: what a pick list shows. */
export const fakeDriveItems = async (): Promise<
  ReadonlyArray<FakeDriveSeedItem>
> => {
  const world = await worldFeed()
  const { FAKE_DRIVE_SEED, worldDriveItems } =
    await import('@spaces/sdk/testing')
  return world === null ? FAKE_DRIVE_SEED : worldDriveItems(world.due())
}

/** A fetch over the simulated web, shaped as the guard calls the real one. */
export type FakeWeb = (
  url: string,
  init: { readonly headers: Readonly<Record<string, string>> },
) => Response

/**
 * The simulated web, when a world file is named; null when the real one is
 * to be read. A page with an `etag` answers 304 to a request that carries it,
 * as a feed's host does.
 */
export const fakeWeb = async (): Promise<FakeWeb | null> => {
  const world = await worldFeed()
  if (world === null) return null
  return (url, init) => {
    const page = world.webPage(url)
    if (page === null) return new Response(null, { status: 404 })
    const headers = { 'content-type': page.contentType, ...page.headers }
    if (
      Object.hasOwn(page.headers, 'etag') &&
      init.headers['if-none-match'] === page.headers.etag
    )
      return new Response(null, { status: 304, headers })
    const empty = page.status === 204 || page.status === 304
    return new Response(empty ? null : page.body, {
      status: page.status,
      headers,
    })
  }
}
