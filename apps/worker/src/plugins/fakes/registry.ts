import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  WORLD_DRIVE_ROOT,
  makeFakeBoxApi,
  makeFakeCalendarApi,
  makeFakeDriveApi,
  makeFakeFathomApi,
  makeFakeGmailApi,
  makeFakeGranolaApi,
  worldAccountKey,
} from '@spaces/sdk/testing'
import type {
  FakeBoxApi,
  FakeCalendarApi,
  FakeDriveApi,
  FakeFathomApi,
  FakeGmailApi,
  FakeGranolaApi,
  WorldFeed,
  WorldProvider,
} from '@spaces/sdk/testing'
import { workspaceRoot } from '@spaces/core/writes/vault/key'
import { loadCassette } from './cassette'
import { makeFakeProvider } from './provider'
import type { FakeProvider } from './provider'
import type { FetchLike } from '@spaces/core/writes/ports/http'
import type { FakeProviders, StandIn } from './switch'

/**
 * The fakes `SPACES_FAKE_PROVIDERS=1` stands in with, found in the
 * workspace: a cassette for each plugin that commits
 * `plugins/<id>/fixtures/cassette/cassette.json`, and a stateful fake API
 * for each plugin in `STATEFUL`, `BOXES`, `CALENDARS`, `MAILBOXES`,
 * `RECORDERS` or `MEETING_RECORDERS` whose
 * package is there. Outside a
 * workspace (the image) there are none, so every plugin runs live.
 * - A mailbox and a calendar are one per account — the connection's address
 *   — once a world file names its owner, so each member's sync reads their
 *   own; without one, every account shares the one.
 */

/** The key `Secrets` hands a faked plugin with no credential bound. Not a key. */
export const fakeKeyFor = (pluginId: string): string => `fake-${pluginId}-key`

/** The access token a cassette-faked plugin is handed. Not a token. */
export const fakeTokenFor = (pluginId: string): string =>
  `fake-${pluginId}-token`

/**
 * Providers with state — a tree, a change feed — faked by an API rather than
 * a cassette. `world` is true when a world file fills the fake: it then
 * starts empty, since the file is all that happened.
 */
const STATEFUL: {
  readonly [pluginId: string]: (world: boolean) => FakeDriveApi
} = {
  'google-drive': (world) =>
    world ? makeFakeDriveApi({ seed: [WORLD_DRIVE_ROOT] }) : makeFakeDriveApi(),
}

/** Box's tree, events stream and downloads: the second storage source. */
const BOXES: { readonly [pluginId: string]: () => FakeBoxApi } = {
  box: () => makeFakeBoxApi(),
}

/** The calendar a syncer reads, laid out around the moment it is first asked for. */
const CALENDARS: {
  readonly [pluginId: string]: (world: boolean) => FakeCalendarApi
} = {
  'google-calendar': (world) =>
    world ? makeFakeCalendarApi({ seed: [] }) : makeFakeCalendarApi(),
}

/**
 * The mailbox a mail syncer reads, laid out around the moment it is first
 * asked for. A send's files are the host's own blob URLs, which the fake
 * hands to the real `fetch`: they never leave this deployment.
 */
const MAILBOXES: {
  readonly [pluginId: string]: (
    world: boolean,
    account: string | null,
  ) => FakeGmailApi
} = {
  gmail: (world, account) =>
    makeFakeGmailApi({
      others: (url, init) => fetch(url, init),
      ...(world ? { seed: [] } : {}),
      ...(account === null ? {} : { owner: account }),
    }),
}

/** A keyed recorder's notes and folders, laid out around the moment it is first asked for. */
const RECORDERS: {
  readonly [pluginId: string]: (world: boolean) => FakeGranolaApi
} = {
  granola: (world) =>
    world ? makeFakeGranolaApi({ seed: [] }) : makeFakeGranolaApi(),
}

/** A keyed recorder with no folders: the member's meetings, newest first. */
const MEETING_RECORDERS: {
  readonly [pluginId: string]: (world: boolean) => FakeFathomApi
} = {
  fathom: (world) =>
    world ? makeFakeFathomApi({ seed: [] }) : makeFakeFathomApi(),
}

/** The world file's name for the provider each faked plugin talks to. */
const WORLD_PROVIDER: { readonly [pluginId: string]: WorldProvider } = {
  'google-drive': 'drive',
  'google-calendar': 'calendar',
  gmail: 'gmail',
  granola: 'granola',
  fathom: 'fathom',
}

const PLUGIN_ID = /^[a-z0-9][a-z0-9-]*$/

export const cassetteProviders = (
  root: string | null = workspaceRoot(),
  options: {
    /** A world file's reader: the stateful fakes start empty and take its lines as they come due. */
    readonly world?: WorldFeed | null
  } = {},
): FakeProviders & {
  /** The fake behind a stand-in, for a test to drive; null when there is none. */
  readonly provider: (pluginId: string) => FakeProvider | null
  /** The stateful fake behind a stand-in; null when there is none. */
  readonly api: (pluginId: string) => FakeDriveApi | null
  /** The fake Box behind a stand-in; null when there is none. */
  readonly box: (pluginId: string) => FakeBoxApi | null
  /** The fake calendar behind a stand-in, the owner's when `account` is absent; null when there is none. */
  readonly calendar: (
    pluginId: string,
    account?: string | null,
  ) => FakeCalendarApi | null
  /** The fake mailbox behind a stand-in, the owner's when `account` is absent; null when there is none. */
  readonly gmail: (
    pluginId: string,
    account?: string | null,
  ) => FakeGmailApi | null
  /** The fake recorder behind a stand-in; null when there is none. */
  readonly granola: (pluginId: string) => FakeGranolaApi | null
  /** The fake Fathom behind a stand-in; null when there is none. */
  readonly fathom: (pluginId: string) => FakeFathomApi | null
} => {
  const world = options.world ?? null
  const filled = world !== null
  const made = new Map<string, FakeProvider | null>()
  const apis = new Map<string, FakeDriveApi | null>()
  const boxes = new Map<string, FakeBoxApi | null>()
  const calendars = new Map<string, FakeCalendarApi | null>()
  const mailboxes = new Map<string, FakeGmailApi | null>()
  const recorders = new Map<string, FakeGranolaApi | null>()
  const meetingRecorders = new Map<string, FakeFathomApi | null>()
  const inWorkspace = (pluginId: string) =>
    root !== null && PLUGIN_ID.test(pluginId)
      ? path.join(root, 'plugins', pluginId)
      : null
  const provider = (pluginId: string): FakeProvider | null => {
    const cached = made.get(pluginId)
    if (cached !== undefined) return cached
    let fake: FakeProvider | null = null
    const dir = inWorkspace(pluginId)
    if (dir !== null) {
      const fixtures = path.join(dir, 'fixtures')
      if (existsSync(path.join(fixtures, 'cassette', 'cassette.json')))
        fake = makeFakeProvider(loadCassette(fixtures))
    }
    made.set(pluginId, fake)
    return fake
  }
  const api = (pluginId: string): FakeDriveApi | null => {
    const cached = apis.get(pluginId)
    if (cached !== undefined) return cached
    const make = Object.hasOwn(STATEFUL, pluginId)
      ? STATEFUL[pluginId]
      : undefined
    const dir = inWorkspace(pluginId)
    const fake =
      make !== undefined && dir !== null && existsSync(dir)
        ? make(filled)
        : null
    apis.set(pluginId, fake)
    return fake
  }
  const box = (pluginId: string): FakeBoxApi | null => {
    const cached = boxes.get(pluginId)
    if (cached !== undefined) return cached
    const make = Object.hasOwn(BOXES, pluginId) ? BOXES[pluginId] : undefined
    const dir = inWorkspace(pluginId)
    const fake =
      make !== undefined && dir !== null && existsSync(dir) ? make() : null
    boxes.set(pluginId, fake)
    return fake
  }
  /** The key an account's mailbox or calendar is held under. */
  const held = (pluginId: string, account: string | null | undefined) =>
    `${pluginId} ${worldAccountKey(world?.owner() ?? null, account ?? null)}`
  const calendar = (
    pluginId: string,
    account?: string | null,
  ): FakeCalendarApi | null => {
    const at = held(pluginId, account)
    const cached = calendars.get(at)
    if (cached !== undefined) return cached
    const make = Object.hasOwn(CALENDARS, pluginId)
      ? CALENDARS[pluginId]
      : undefined
    const dir = inWorkspace(pluginId)
    const fake =
      make !== undefined && dir !== null && existsSync(dir)
        ? make(filled)
        : null
    calendars.set(at, fake)
    return fake
  }
  const gmail = (
    pluginId: string,
    account?: string | null,
  ): FakeGmailApi | null => {
    const at = held(pluginId, account)
    const cached = mailboxes.get(at)
    if (cached !== undefined) return cached
    const make = Object.hasOwn(MAILBOXES, pluginId)
      ? MAILBOXES[pluginId]
      : undefined
    const dir = inWorkspace(pluginId)
    const fake =
      make !== undefined && dir !== null && existsSync(dir)
        ? make(filled, account ?? null)
        : null
    mailboxes.set(at, fake)
    return fake
  }
  const granola = (pluginId: string): FakeGranolaApi | null => {
    const cached = recorders.get(pluginId)
    if (cached !== undefined) return cached
    const make = Object.hasOwn(RECORDERS, pluginId)
      ? RECORDERS[pluginId]
      : undefined
    const dir = inWorkspace(pluginId)
    const fake =
      make !== undefined && dir !== null && existsSync(dir)
        ? make(filled)
        : null
    recorders.set(pluginId, fake)
    return fake
  }
  const fathom = (pluginId: string): FakeFathomApi | null => {
    const cached = meetingRecorders.get(pluginId)
    if (cached !== undefined) return cached
    const make = Object.hasOwn(MEETING_RECORDERS, pluginId)
      ? MEETING_RECORDERS[pluginId]
      : undefined
    const dir = inWorkspace(pluginId)
    const fake =
      make !== undefined && dir !== null && existsSync(dir)
        ? make(filled)
        : null
    meetingRecorders.set(pluginId, fake)
    return fake
  }
  /** The fakes a world line for this plugin's provider is applied to. */
  const targets = (pluginId: string, account: string | null) => {
    const drive = api(pluginId)
    const events = calendar(pluginId, account)
    const mailbox = gmail(pluginId, account)
    const recorder = granola(pluginId)
    const meetings = fathom(pluginId)
    return {
      ...(drive === null ? {} : { drive }),
      ...(events === null ? {} : { calendar: events }),
      ...(mailbox === null ? {} : { gmail: mailbox }),
      ...(recorder === null ? {} : { granola: recorder }),
      ...(meetings === null ? {} : { fathom: meetings }),
    }
  }
  return {
    provider,
    api,
    box,
    calendar,
    gmail,
    granola,
    fathom,
    standIn: (pluginId, account = null): StandIn | null => {
      const stateful =
        api(pluginId) ??
        box(pluginId) ??
        calendar(pluginId, account) ??
        gmail(pluginId, account) ??
        granola(pluginId) ??
        fathom(pluginId)
      if (stateful !== null) {
        const feedName = Object.hasOwn(WORLD_PROVIDER, pluginId)
          ? WORLD_PROVIDER[pluginId]
          : undefined
        // Before every answer, so a line that came due since the last request
        // is in the fake by the time the plugin reads it.
        const caughtUp: FetchLike =
          world === null || feedName === undefined
            ? stateful.fetch
            : (url, init) => {
                world.catchUp(feedName, targets(pluginId, account), account)
                return stateful.fetch(url, init)
              }
        return {
          fetch: caughtUp,
          secret: fakeKeyFor(pluginId),
          accessToken: stateful.accessToken,
        }
      }
      const fake = provider(pluginId)
      if (fake === null) return null
      // What the world says this provider answers comes before its
      // cassette, so a run gives each company its own profile.
      const answered: FetchLike =
        world === null
          ? fake.fetch
          : (url, init) => {
              const said = world.httpAnswer(pluginId, {
                method: init.method,
                url,
                ...(typeof init.body === 'string' ? { body: init.body } : {}),
              })
              return said === null
                ? fake.fetch(url, init)
                : Promise.resolve(
                    new Response(said.body, {
                      status: said.status,
                      headers: { 'content-type': 'application/json' },
                    }),
                  )
            }
      return {
        fetch: answered,
        secret: fakeKeyFor(pluginId),
        accessToken: fakeTokenFor(pluginId),
      }
    },
  }
}
