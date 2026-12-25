import { Schema } from 'effect'
import type { FakeCalendarApi } from './fake-calendar-api.ts'
import type { FakeDriveSeedItem } from './fake-drive.ts'
import type { FakeDriveApi } from './fake-drive-api.ts'
import type { FakeGmailApi } from './fake-gmail-api.ts'
import type { FakeFathomApi } from './fake-fathom-api.ts'
import type { FakeGranolaApi } from './fake-granola-api.ts'

/**
 * A world file: what the outside does to a workspace, one JSON object per
 * line. Each line is one thing a provider does — mail arrives, an event is
 * put on the calendar, a recorder finishes a note, a file lands in a folder —
 * and the provider fakes apply the lines as they come due.
 *
 * - A line with `at` is due once the clock reaches it; a line without is due
 *   at once. Moving the clock forward is what delivers.
 * - The file only grows: a line is known by its position, so a test appends
 *   and never rewrites. Each process that reads the file applies the same
 *   lines to its own fakes and so holds the same state.
 * - Blank lines and lines starting `//` are skipped.
 * - A mailbox or calendar line may name its `account`: the address of the
 *   member whose mailbox or calendar it happens in. A `world`/`owner` line
 *   names the account a line naming none belongs to. With no owner line,
 *   every account holds every line: one mailbox and one calendar, shared.
 */

const nonEmpty = Schema.NonEmptyString
const text = Schema.String
const textList = Schema.Array(Schema.String)

const gmailMessage = Schema.Struct({
  id: nonEmpty,
  threadId: Schema.optionalKey(nonEmpty),
  labelIds: Schema.Array(nonEmpty),
  /** Epoch ms; the line's `at`, or the moment it is applied, when absent. */
  receivedAt: Schema.optionalKey(Schema.Finite),
  messageId: Schema.optionalKey(nonEmpty),
  from: nonEmpty,
  to: Schema.Array(nonEmpty),
  cc: Schema.optionalKey(Schema.Array(nonEmpty)),
  subject: text,
  body: text,
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  attachments: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ filename: nonEmpty, mime: nonEmpty, content: text }),
    ),
  ),
})

const calendarTime = Schema.Union([
  Schema.Struct({ dateTime: nonEmpty }),
  Schema.Struct({ date: nonEmpty }),
])

const calendarEvent = Schema.Struct({
  id: nonEmpty,
  iCalUID: nonEmpty,
  status: Schema.Literals(['confirmed', 'tentative', 'cancelled']),
  summary: Schema.optionalKey(text),
  start: calendarTime,
  end: calendarTime,
  attendees: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        email: nonEmpty,
        displayName: Schema.optionalKey(text),
        responseStatus: Schema.Literals([
          'accepted',
          'declined',
          'tentative',
          'needsAction',
        ]),
        self: Schema.optionalKey(Schema.Boolean),
        organizer: Schema.optionalKey(Schema.Boolean),
        resource: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
  organizer: Schema.optionalKey(
    Schema.Struct({
      email: nonEmpty,
      self: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  hangoutLink: Schema.optionalKey(nonEmpty),
  recurringEventId: Schema.optionalKey(nonEmpty),
  originalStartTime: Schema.optionalKey(calendarTime),
})

const granolaNote = Schema.Struct({
  id: nonEmpty,
  title: text,
  createdAt: nonEmpty,
  updatedAt: nonEmpty,
  deletedAt: Schema.NullOr(nonEmpty),
  processing: Schema.optionalKey(Schema.Boolean),
  folderIds: textList,
  calendarEvent: Schema.NullOr(
    Schema.Struct({
      calendarEventId: nonEmpty,
      start: nonEmpty,
      end: nonEmpty,
    }),
  ),
  attendees: Schema.Array(
    Schema.Struct({ email: nonEmpty, name: Schema.optionalKey(text) }),
  ),
  summary: text,
  privateNotes: text,
  transcript: Schema.Array(Schema.Struct({ speaker: text, text })),
})

const fathomPerson = Schema.Struct({ name: text, email: nonEmpty })

const fathomMeeting = Schema.Struct({
  recordingId: Schema.Int,
  title: text,
  meetingTitle: Schema.optionalKey(text),
  createdAt: nonEmpty,
  scheduledStart: nonEmpty,
  scheduledEnd: nonEmpty,
  recordingStart: nonEmpty,
  recordingEnd: nonEmpty,
  invitees: Schema.Array(fathomPerson),
  recordedBy: Schema.Struct({
    name: text,
    email: nonEmpty,
    team: Schema.NullOr(text),
  }),
  transcriptLanguage: Schema.optionalKey(nonEmpty),
  transcript: Schema.Array(
    Schema.Struct({
      speaker: text,
      email: Schema.optionalKey(nonEmpty),
      text,
      timestamp: nonEmpty,
    }),
  ),
  summary: text,
  actionItems: Schema.Array(
    Schema.Struct({
      description: text,
      timestamp: nonEmpty,
      assignee: Schema.optionalKey(fathomPerson),
    }),
  ),
  highlights: Schema.Array(Schema.Struct({ text, timestamp: nonEmpty })),
  crmCompanies: Schema.optionalKey(textList),
})

const driveItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('folder'),
    id: nonEmpty,
    name: nonEmpty,
    parentId: nonEmpty,
  }),
  Schema.Struct({
    kind: Schema.Literal('file'),
    id: nonEmpty,
    name: nonEmpty,
    parentId: nonEmpty,
    mime: nonEmpty,
    content: text,
  }),
  Schema.Struct({
    kind: Schema.Literal('native'),
    id: nonEmpty,
    name: nonEmpty,
    parentId: nonEmpty,
    content: text,
  }),
])

/** When the line comes due, ISO 8601; due at once when absent. */
const at = { at: Schema.optionalKey(nonEmpty) }

const on = <const TProvider extends string, const TOp extends string>(
  provider: TProvider,
  op: TOp,
) => ({ ...at, provider: Schema.Literal(provider), op: Schema.Literal(op) })

/** A mailbox or calendar line, which may name whose it is. */
const onAccount = <const TProvider extends string, const TOp extends string>(
  provider: TProvider,
  op: TOp,
) => ({
  ...on(provider, op),
  /** The member's address whose mailbox or calendar this is; the owner's when absent. */
  account: Schema.optionalKey(nonEmpty),
})

const worldOp = Schema.Union([
  // The account a line that names none belongs to: the workspace owner's.
  Schema.Struct({ ...on('world', 'owner'), account: nonEmpty }),
  Schema.Struct({ ...onAccount('gmail', 'deliver'), message: gmailMessage }),
  Schema.Struct(onAccount('gmail', 'expireHistory')),
  Schema.Struct(onAccount('gmail', 'revoke')),
  Schema.Struct({ ...onAccount('calendar', 'put'), event: calendarEvent }),
  Schema.Struct({ ...onAccount('calendar', 'cancel'), eventId: nonEmpty }),
  Schema.Struct(onAccount('calendar', 'expireSyncTokens')),
  Schema.Struct(onAccount('calendar', 'revoke')),
  Schema.Struct({ ...on('granola', 'put'), note: granolaNote }),
  Schema.Struct({ ...on('granola', 'finish'), noteId: nonEmpty }),
  Schema.Struct({ ...on('granola', 'remove'), noteId: nonEmpty }),
  Schema.Struct(on('granola', 'revoke')),
  Schema.Struct({ ...on('fathom', 'put'), meeting: fathomMeeting }),
  Schema.Struct({ ...on('fathom', 'remove'), recordingId: Schema.Int }),
  Schema.Struct({ ...on('fathom', 'rateLimit'), on: Schema.Boolean }),
  Schema.Struct(on('fathom', 'revoke')),
  Schema.Struct({ ...on('drive', 'add'), item: driveItem }),
  Schema.Struct({ ...on('drive', 'remove'), id: nonEmpty }),
  Schema.Struct({ ...on('drive', 'rename'), id: nonEmpty, name: nonEmpty }),
  Schema.Struct({ ...on('drive', 'move'), id: nonEmpty, parentId: nonEmpty }),
  Schema.Struct({ ...on('drive', 'edit'), id: nonEmpty, content: text }),
  Schema.Struct(on('drive', 'evictCursors')),
  Schema.Struct(on('drive', 'revoke')),
  Schema.Struct(on('drive', 'restore')),
  // A page of the simulated web: what the address serves from now on. The
  // newest line that is due wins, so a later line is how a feed gains an
  // item or a company's site changes.
  Schema.Struct({
    ...on('web', 'page'),
    /** Matched whole; its query in any order. */
    url: nonEmpty,
    /** 200 when absent. */
    status: Schema.optionalKey(Schema.Int),
    /** `text/html; charset=utf-8` when absent. */
    contentType: Schema.optionalKey(nonEmpty),
    /** Further response headers: a feed's `etag`, a redirect's `location`. */
    headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    body: text,
  }),
  // What a keyed provider (an enricher, a search) answers one request from
  // now on. The newest matching line that is due wins, so a later line is
  // how a company's profile changes over time.
  Schema.Struct({
    ...on('http', 'answer'),
    /** The plugin whose provider answers: `apollo`, `exa`. */
    plugin: nonEmpty,
    method: Schema.Literals(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    /** Matched whole; its query in any order. */
    url: nonEmpty,
    /** For a request told apart by its body: text the body must contain. */
    bodyIncludes: Schema.optionalKey(nonEmpty),
    /** 200 when absent. */
    status: Schema.optionalKey(Schema.Int),
    json: Schema.Unknown,
  }),
])

/** One line of a world file. */
export type WorldOp = typeof worldOp.Type

export type WorldProvider = WorldOp['provider']

/** The folder every world's Drive starts with; items are added under it. */
export const WORLD_DRIVE_ROOT: FakeDriveSeedItem = {
  kind: 'folder',
  id: 'root',
  name: 'My Drive',
  parentId: null,
}

const decodeOp = Schema.decodeUnknownSync(worldOp)

/** A line's `at` as epoch ms; null for a line due at once. Throws on a date nothing parses. */
const dueAt = (op: WorldOp, line: number): number | null => {
  if (op.at === undefined) return null
  const ms = Date.parse(op.at)
  if (Number.isNaN(ms))
    throw new Error(`world line ${line}: "at" is not a date: ${op.at}`)
  return ms
}

type Line = {
  /** The line's position in the file, from 1: its identity. */
  readonly line: number
  readonly due: number | null
  readonly op: WorldOp
}

const parseLines = (source: string): ReadonlyArray<Line> =>
  source.split('\n').flatMap((raw, index): Array<Line> => {
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('//')) return []
    const line = index + 1
    let json: unknown
    try {
      json = JSON.parse(trimmed)
    } catch {
      throw new Error(`world line ${line}: not JSON`)
    }
    let op: WorldOp
    try {
      op = decodeOp(json)
    } catch (cause) {
      throw new Error(
        `world line ${line}: ${cause instanceof Error ? cause.message : String(cause)}`,
      )
    }
    return [{ line, due: dueAt(op, line), op }]
  })

/** Every line of a world file, in file order. Throws naming the first line that is wrong. */
export const parseWorld = (source: string): ReadonlyArray<WorldOp> =>
  parseLines(source).map((entry) => entry.op)

/** The fake behind each provider a world can address; an absent one skips its lines. */
export type WorldTargets = {
  readonly gmail?: FakeGmailApi
  readonly calendar?: FakeCalendarApi
  readonly granola?: FakeGranolaApi
  readonly fathom?: FakeFathomApi
  readonly drive?: FakeDriveApi
}

const apply = (targets: WorldTargets, entry: Line, now: number): void => {
  const op = entry.op
  switch (op.provider) {
    case 'gmail': {
      const api = targets.gmail
      if (api === undefined) return
      if (op.op === 'deliver')
        api.deliver({
          ...op.message,
          receivedAt: op.message.receivedAt ?? entry.due ?? now,
        })
      else if (op.op === 'expireHistory') api.expireHistory()
      else api.revoke()
      return
    }
    case 'calendar': {
      const api = targets.calendar
      if (api === undefined) return
      if (op.op === 'put') api.put(op.event)
      else if (op.op === 'cancel') api.cancel(op.eventId)
      else if (op.op === 'expireSyncTokens') api.expireSyncTokens()
      else api.revoke()
      return
    }
    case 'granola': {
      const api = targets.granola
      if (api === undefined) return
      if (op.op === 'put') api.put(op.note)
      else if (op.op === 'finish') api.finish(op.noteId)
      else if (op.op === 'remove') api.remove(op.noteId)
      else api.revoke()
      return
    }
    case 'http':
    case 'web':
    case 'world':
      // Read at request time (`httpAnswer`, `webPage`, `owner`), never
      // applied to a fake.
      return
    case 'fathom': {
      const api = targets.fathom
      if (api === undefined) return
      if (op.op === 'put') api.put(op.meeting)
      else if (op.op === 'remove') api.remove(op.recordingId)
      else if (op.op === 'rateLimit') api.rateLimit(op.on)
      else api.revoke()
      return
    }
    case 'drive': {
      const drive = targets.drive?.drive
      if (drive === undefined) return
      if (op.op === 'add') drive.add(op.item)
      else if (op.op === 'remove') drive.remove(op.id)
      else if (op.op === 'rename') drive.rename(op.id, op.name)
      else if (op.op === 'move') drive.move(op.id, op.parentId)
      else if (op.op === 'edit') drive.edit(op.id, op.content)
      else if (op.op === 'evictCursors') drive.evictCursors()
      else if (op.op === 'revoke') drive.revoke()
      else drive.restore()
      return
    }
  }
}

export type WorldSource = {
  /** Changes whenever the file does: its size and modification time. */
  readonly version: () => string
  /** The file's whole text; empty for a file not written yet. */
  readonly text: () => string
}

/** One answer of the simulated web. */
export type WorldPage = {
  readonly status: number
  readonly contentType: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

export type WorldFeed = {
  /**
   * Applies to `provider`'s fake every line of its that is due and not yet
   * applied, in file order, and answers how many. A fake made later catches
   * up on everything due the first time it is asked for.
   * - `account` is whose mailbox or calendar the targets are (the owner's
   *   when null): only that account's lines are applied, and what has been
   *   applied is remembered per account. Any other provider ignores it.
   */
  readonly catchUp: (
    provider: WorldProvider,
    targets: WorldTargets,
    account?: string | null,
  ) => number
  /**
   * The account a line naming none belongs to, from the newest `world`
   * `owner` line; null when there is none, and every account holds every
   * line.
   */
  readonly owner: () => string | null
  /** Every line that is due now, in file order — applied or not. */
  readonly due: () => ReadonlyArray<WorldOp>
  /**
   * What the simulated web serves at `url`: the newest due `web` line for
   * it, or null when the world has no such page.
   */
  readonly webPage: (url: string) => WorldPage | null
  /**
   * What the world says `plugin`'s provider answers this request: the newest
   * due `http` line matching it, or null when the world says nothing.
   */
  readonly httpAnswer: (
    plugin: string,
    request: {
      readonly method: string
      readonly url: string
      readonly body?: string
    },
  ) => { readonly status: number; readonly body: string } | null
}

/** The account a line names; null for one naming none, or a provider with no accounts. */
const accountOf = (op: WorldOp): string | null =>
  (op.provider === 'gmail' || op.provider === 'calendar') &&
  op.account !== undefined
    ? op.account
    : null

/**
 * Which fake an account's lines go to: its address, the owner's for null.
 * With no owner every account is the one key `''`, so they share one fake.
 */
export const worldAccountKey = (
  owner: string | null,
  account: string | null,
): string => (owner === null ? '' : (account ?? owner).trim().toLowerCase())

/** A URL with its query sorted, so two spellings of one request compare equal. */
const canonicalUrl = (url: string): string => {
  try {
    const parsed = new URL(url)
    parsed.searchParams.sort()
    return parsed.toString()
  } catch {
    return url
  }
}

/**
 * A reader over one world file. The file is parsed again only when its
 * `version` changes; what has been applied is remembered by line, per
 * provider, so a re-read never applies a line twice.
 */
export const makeWorldFeed = (
  source: WorldSource,
  options: { readonly now?: () => number } = {},
): WorldFeed => {
  const clock = options.now ?? (() => Date.now())
  let version: string | null = null
  let lines: ReadonlyArray<Line> = []
  const applied = new Map<string, Set<number>>()
  const owner = (): string | null => {
    let found: string | null = null
    for (const entry of current())
      if (entry.op.provider === 'world') found = entry.op.account
    return found
  }

  const current = (): ReadonlyArray<Line> => {
    const next = source.version()
    if (next !== version) {
      lines = parseLines(source.text())
      version = next
    }
    return lines
  }

  return {
    catchUp: (provider, targets, account = null) => {
      const now = clock()
      // Only a mailbox and a calendar are an account's; every other
      // provider's fake is one, whoever's connection asks.
      const who =
        provider === 'gmail' || provider === 'calendar' ? owner() : null
      const key = worldAccountKey(who, account)
      const tally = `${provider} ${key}`
      const done = applied.get(tally) ?? new Set<number>()
      applied.set(tally, done)
      let count = 0
      for (const entry of current()) {
        if (entry.op.provider !== provider || done.has(entry.line)) continue
        if (entry.due !== null && entry.due > now) continue
        if (worldAccountKey(who, accountOf(entry.op)) !== key) continue
        apply(targets, entry, now)
        done.add(entry.line)
        count += 1
      }
      return count
    },
    owner,
    due: () => {
      const now = clock()
      return current()
        .filter((entry) => entry.due === null || entry.due <= now)
        .map((entry) => entry.op)
    },
    webPage: (raw) => {
      const now = clock()
      const url = canonicalUrl(raw)
      let found: WorldPage | null = null
      for (const entry of current()) {
        const op = entry.op
        if (op.provider !== 'web') continue
        if (entry.due !== null && entry.due > now) continue
        if (canonicalUrl(op.url) !== url) continue
        found = {
          status: op.status ?? 200,
          contentType: op.contentType ?? 'text/html; charset=utf-8',
          headers: op.headers ?? {},
          body: op.body,
        }
      }
      return found
    },
    httpAnswer: (plugin, request) => {
      const now = clock()
      const url = canonicalUrl(request.url)
      let found: { status: number; body: string } | null = null
      for (const entry of current()) {
        const op = entry.op
        if (op.provider !== 'http' || op.plugin !== plugin) continue
        if (entry.due !== null && entry.due > now) continue
        if (op.method !== request.method || canonicalUrl(op.url) !== url)
          continue
        if (
          op.bodyIncludes !== undefined &&
          !(request.body ?? '').includes(op.bodyIncludes)
        )
          continue
        found = { status: op.status ?? 200, body: JSON.stringify(op.json) }
      }
      return found
    },
  }
}

/**
 * The Drive tree a list of world lines leaves behind, root first: what a
 * pick list shows without running a fake Drive. Lines that name an item the
 * tree does not hold are skipped, as the fake itself would refuse them.
 */
export const worldDriveItems = (
  ops: ReadonlyArray<WorldOp>,
): ReadonlyArray<FakeDriveSeedItem> => {
  const items = new Map<string, FakeDriveSeedItem>([
    [WORLD_DRIVE_ROOT.id, WORLD_DRIVE_ROOT],
  ])
  const under = (id: string): Array<string> => {
    const found = [id]
    for (const item of items.values())
      if (item.parentId === id) found.push(...under(item.id))
    return found
  }
  for (const op of ops) {
    if (op.provider !== 'drive') continue
    if (op.op === 'add') {
      if (items.has(op.item.parentId)) items.set(op.item.id, op.item)
      continue
    }
    if (op.op === 'remove') {
      if (op.id !== WORLD_DRIVE_ROOT.id)
        for (const id of under(op.id)) items.delete(id)
      continue
    }
    if (op.op !== 'rename' && op.op !== 'move' && op.op !== 'edit') continue
    const item = items.get(op.id)
    if (item === undefined || item.parentId === null) continue
    if (op.op === 'rename') items.set(op.id, { ...item, name: op.name })
    else if (op.op === 'move') {
      if (items.has(op.parentId) && !under(op.id).includes(op.parentId))
        items.set(op.id, { ...item, parentId: op.parentId })
    } else if (item.kind !== 'folder')
      items.set(op.id, { ...item, content: op.content })
  }
  return [...items.values()]
}
