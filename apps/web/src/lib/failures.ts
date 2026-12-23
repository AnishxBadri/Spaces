/**
 * What a failure says to the reader, and what the server keeps of it.
 * - The reader sees one standard line for the area, never the driver's text,
 *   which can carry SQL, table names or values.
 * - The cause stays on the failure for the server log, and is dropped from
 *   the copy a server fn sends to the client.
 * - Pure, so the error states and the server read the one list.
 */

/** The line a failure class carries as its `message`, by area. */
export const FAILURE_LINES = {
  ai: "Couldn't run the AI.",
  aiSettings: "Couldn't load the AI settings.",
  aiUsage: "Couldn't load AI usage.",
  ask: "Couldn't load Ask.",
  attributes: "Couldn't load the attributes.",
  saveAttribute: "Couldn't save the attribute.",
  companies: "Couldn't load companies.",
  saveCompany: "Couldn't save the company.",
  connections: "Couldn't load connections.",
  deals: "Couldn't load deals.",
  saveDeal: "Couldn't save the deal.",
  saveDraft: "Couldn't save the draft.",
  drafts: "Couldn't load drafts.",
  emails: "Couldn't load emails.",
  saveEmail: "Couldn't save the email.",
  export: "Couldn't load the export.",
  files: "Couldn't load files.",
  saveFile: "Couldn't save the file.",
  headlines: "Couldn't load headlines.",
  import: "Couldn't load the import.",
  saveImport: "Couldn't save the import.",
  inbox: "Couldn't load the inbox.",
  integrations: "Couldn't load integrations.",
  saveIntegration: "Couldn't save the integration.",
  saveInteraction: "Couldn't save the interaction.",
  saveMail: "Couldn't save the mail.",
  mandate: "Couldn't load the mandate.",
  saveMandate: "Couldn't save the mandate.",
  meetings: "Couldn't load meetings.",
  saveMeeting: "Couldn't save the meeting.",
  members: "Couldn't load members.",
  saveMember: "Couldn't save the member.",
  notes: "Couldn't load notes.",
  saveNote: "Couldn't save the note.",
  people: "Couldn't load people.",
  savePerson: "Couldn't save the person.",
  portfolio: "Couldn't load the portfolio.",
  savePortfolio: "Couldn't save the portfolio entry.",
  records: "Couldn't load records.",
  saveRecord: "Couldn't save the record.",
  search: "Couldn't load search results.",
  settings: "Couldn't load settings.",
  sources: "Couldn't load sources.",
  saveSettings: "Couldn't save the settings.",
  spaces: "Couldn't load spaces.",
  saveSpace: "Couldn't save the space.",
  tasks: "Couldn't load tasks.",
  saveTask: "Couldn't save the task.",
  templates: "Couldn't load templates.",
  saveTemplate: "Couldn't save the template.",
  terms: "Couldn't load terms.",
  saveTerm: "Couldn't save the term.",
  timeline: "Couldn't load the timeline.",
  tokens: "Couldn't load API tokens.",
  mcpCalls: "Couldn't read the assistant's call log.",
  views: "Couldn't load views.",
  saveView: "Couldn't save the view.",
  saveWatch: "Couldn't save the watch.",
  saveWorkspace: "Couldn't save the workspace.",
} as const

export type FailureArea = keyof typeof FAILURE_LINES

/** Said only when the database could not be reached at all. */
const UNREACHABLE_LINE = 'The database did not answer.'

/** A failure that names no area: a bug, or a cause with no class. */
const FALLBACK_LINE = "Couldn't load this page."

/** The tag the client copy carries when the database could not be reached. */
const UNREACHABLE_TAG = 'DatabaseUnreachable'

/** A record page's line, from the kind its route passes to the error screen. */
const KIND_LINES: Readonly<Record<string, string>> = {
  Company: "Couldn't load the company.",
  Deal: "Couldn't load the deal.",
  File: "Couldn't load the file.",
  Holding: "Couldn't load the holding.",
  Note: "Couldn't load the note.",
  Person: "Couldn't load the person.",
  Record: "Couldn't load the record.",
  Space: "Couldn't load the space.",
  Term: "Couldn't load the term.",
}

// Node's socket errors and Postgres's admin-shutdown and connection classes.
const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  '57P01',
  '57P02',
  '57P03',
])
// pg and pg-pool throw these without a code.
const UNREACHABLE_SAID = [
  'Connection terminated',
  'timeout exceeded when trying to connect',
]

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null && key in value
    ? Reflect.get(value, key)
    : undefined

/**
 * Whether a failure, or anything in its cause chain, is the database being
 * unreachable rather than a query going wrong.
 */
function isDatabaseUnreachable(failure: unknown): boolean {
  let current = failure
  for (let depth = 0; depth < 6 && current !== undefined; depth++) {
    if (field(current, '_tag') === UNREACHABLE_TAG) return true
    const code = field(current, 'code')
    if (
      typeof code === 'string' &&
      (UNREACHABLE_CODES.has(code) || code.startsWith('08'))
    )
      return true
    const said = field(current, 'message')
    if (
      typeof said === 'string' &&
      UNREACHABLE_SAID.some((line) => said.startsWith(line))
    )
      return true
    current = field(current, 'cause')
  }
  return false
}

/** A failure's tag, when it is a tagged failure. */
function tagOf(failure: unknown): string | null {
  const tag = field(failure, '_tag')
  return typeof tag === 'string' ? tag : null
}

/** What drizzle or the Postgres driver threw, untagged: its text is SQL. */
function isDriverError(failure: unknown): boolean {
  if (!(failure instanceof Error)) return false
  if (failure.name === 'DrizzleQueryError') return true
  const code = field(failure, 'code')
  return (
    typeof code === 'string' &&
    /^[0-9A-Z]{5}$/.test(code) &&
    field(failure, 'severity') !== undefined
  )
}

/**
 * The one line an error screen prints: the database being unreachable, else
 * the record kind's or the list's area's line, else the tagged failure's own
 * line, which is its area's. An untagged error is a bug's vocabulary and is
 * never printed.
 */
export function failureLine(
  error: unknown,
  kind?: string | { area: FailureArea },
): string {
  if (isDatabaseUnreachable(error)) return UNREACHABLE_LINE
  if (typeof kind === 'object') return FAILURE_LINES[kind.area]
  if (kind !== undefined)
    return kind in KIND_LINES ? KIND_LINES[kind] : KIND_LINES.Record
  const said = field(error, 'message')
  return tagOf(error) !== null && typeof said === 'string' && said !== ''
    ? said
    : FALLBACK_LINE
}

/**
 * What a server fn's failure becomes on its way to the client: its tag, its
 * line and its reader-facing fields, never its `cause`. A driver's own error
 * is replaced whole, since its message is the SQL.
 */
function clientCopy(error: unknown): unknown {
  if (!(error instanceof Error)) return error
  if (isDatabaseUnreachable(error))
    return Object.assign(new Error(UNREACHABLE_LINE), {
      _tag: UNREACHABLE_TAG,
    })
  if (tagOf(error) === null && isDriverError(error))
    return new Error(FALLBACK_LINE)
  if (tagOf(error) === null && field(error, 'cause') === undefined) return error
  const copy = new Error(error.message === '' ? FALLBACK_LINE : error.message)
  copy.name = error.name
  return Object.assign(
    copy,
    Object.fromEntries(
      Object.entries(error).filter(
        ([key]) => key !== 'cause' && key !== 'stack' && key !== 'message',
      ),
    ),
  )
}

const logged = new WeakSet<object>()

/**
 * Logs a failure's cause in full with its tag and line, once per failure, for
 * the server log. A refusal, which carries no cause and says its own message
 * to the reader, is not an error and is not logged.
 */
export function logFailure(failure: unknown): void {
  if (typeof failure !== 'object' || failure === null) return
  if (logged.has(failure)) return
  const cause = field(failure, 'cause')
  const tag = tagOf(failure)
  const untaggedDriver = tag === null && isDriverError(failure)
  if (cause === undefined && !untaggedDriver) return
  logged.add(failure)
  const said = field(failure, 'message')
  const name = tag ?? field(failure, 'name')
  console.error(
    `[${typeof name === 'string' ? name : 'Error'}] ${typeof said === 'string' && !untaggedDriver ? said : FALLBACK_LINE}`,
    untaggedDriver ? failure : cause,
  )
}

/**
 * A server fn's failure as it leaves for the client: logged once, then
 * copied without its cause. A redirect (a `Response`) and a not-found (a
 * plain object) are not errors and pass as they are, for the router.
 */
export function towardClient(error: unknown): unknown {
  logFailure(error)
  return clientCopy(error)
}
