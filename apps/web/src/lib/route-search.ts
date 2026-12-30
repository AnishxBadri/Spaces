import { Option, Schema } from 'effect'
import { uuidString } from '@spaces/core/attributes/registry'
import { PROVIDER_TABS } from '#/lib/connections/provider-view'
import { EMAIL_TABS, THREAD_FILTERS } from '#/lib/email/threads'
import { MONTH } from '#/lib/meetings/filter'
import { WHOSE } from '#/lib/list/whose'
import { MEETINGS_TABS } from '#/lib/meetings/list'
import { TASKS_TABS } from '#/lib/tasks/bands'
import { TASK_GROUPS, TASK_SORTS } from '#/lib/tasks/filter'
import { composeSearchShape, modalSearchShape } from '#/lib/modal-search'
import { caught, fallback, searchValidator } from '#/lib/search-validator'

/**
 * The searches of the routes that keep no schema of their own module. A
 * route file may not import Effect, so its `validateSearch` is built here.
 * Where a key is caught, a hand-typed bad value lands on the page rather
 * than an error boundary; an uncaught bad value is refused.
 */

const ListSearch = Schema.Struct({ view: Schema.optional(Schema.String) })

/** An object list's `?view=`: the saved view it opens on. */
export const listSearch = searchValidator(ListSearch)

const decodeView = Schema.decodeUnknownOption(
  Schema.Struct({ view: Schema.String }),
)

/** A location's `?view=`, read without trusting its type; else null. */
export function listViewOf(search: unknown): string | null {
  return Option.match(decodeView(search), {
    onNone: () => null,
    onSome: ({ view }) => view,
  })
}

/** `/ask?thread=`: the thread read full width. */
export const askSearch = searchValidator(
  Schema.Struct({ thread: caught(uuidString) }),
)

/** `/import?object=`: the object the wizard has picked already. */
export const importSearch = searchValidator(
  Schema.Struct({
    object: Schema.optional(Schema.String.check(Schema.isMaxLength(80))),
  }),
)

/** An import batch's ledger filter (`show`) and step 4's (`outcome`). */
export const importBatchSearch = searchValidator(
  Schema.Struct({
    show: fallback(
      Schema.Literals(['all', 'create', 'attach', 'decide', 'noland']),
      'all',
    ),
    /** Step 4's filter: every row, the failed ones, or how their companies were placed. */
    outcome: fallback(
      Schema.Literals(['all', 'failed', 'placed', 'no_match', 'no_material']),
      'all',
    ),
  }),
)

/**
 * `/meetings`: the tab, whose meetings, and the open meeting by `id` (a
 * copied `modal=meeting&id=` link opens the same one); a file's window over
 * the page takes `modal=file&id=`.
 * - The search is `q`; the filters are `with` (a record's id), `member` (a
 *   member's id), `kind` and `wu` (comma lists), and `cancelled`; `month`
 *   is Past's `Jump to`. Each is absent at its default and read by
 *   `meetingFiltersOf`, which drops what it does not know.
 */
export const meetingsSearch = searchValidator(
  Schema.Struct({
    ...modalSearchShape,
    tab: caught(Schema.Literals(MEETINGS_TABS)),
    whose: caught(Schema.Literals(WHOSE)),
    q: caught(Schema.String.check(Schema.isMaxLength(200))),
    with: caught(Schema.String.check(Schema.isMaxLength(100))),
    member: caught(Schema.String.check(Schema.isMaxLength(100))),
    kind: caught(Schema.String.check(Schema.isMaxLength(100))),
    wu: caught(Schema.String.check(Schema.isMaxLength(100))),
    cancelled: caught(Schema.Boolean),
    month: caught(Schema.String.check(Schema.isPattern(MONTH))),
  }),
)

/**
 * `/email`: the tab, the thread or draft open in the pane (by the newest
 * message's id, or the draft's), Threads' filter and its search, a new
 * email's window over the page (`modal=email&new=1&draft=`), and a file's
 * (`modal=file&id=`), whose `id` is the file's while it is open.
 */
export const emailSearch = searchValidator(
  Schema.Struct({
    modal: caught(Schema.Literals(['email', 'file'])),
    ...composeSearchShape,
    tab: caught(Schema.Literals(EMAIL_TABS)),
    id: caught(uuidString),
    filter: caught(Schema.Literals(THREAD_FILTERS)),
    q: caught(Schema.String.check(Schema.isMaxLength(200))),
  }),
)

/** `/review`: the record, source and space it is scoped to, and its lane. */
export const reviewSearch = searchValidator(
  Schema.Struct({
    record: caught(uuidString),
    source: caught(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    ),
    space: caught(uuidString),
    lane: caught(Schema.Literals(['all', 'suggestions', 'duplicates'])),
  }),
)

/** A provider page's tab. */
export const providerSearch = searchValidator(
  Schema.Struct({ tab: Schema.optional(Schema.Literals(PROVIDER_TABS)) }),
)

/** `/settings/members?invite=true` opens the Invite window. */
export const membersSearch = searchValidator(
  Schema.Struct({ invite: caught(Schema.Boolean) }),
)

/** `/settings/usage`: one run's detail, or one integration's runs. */
export const usageSearch = searchValidator(
  Schema.Struct({
    run: Schema.optional(uuidString),
    integration: Schema.optional(uuidString),
  }),
)

/**
 * `/tasks`: the tab (`done`, else Open), `Mine · Everyone`, the record the
 * list is about (`about`; an older link's `record` reads the same), the row
 * a hit lands on (`task`), the search (`q`), the Filter panel's `norecord`,
 * `assigned`, `due` (a comma list) and `by`, and the arrange menu's `group`
 * and `sort`. A malformed value catches to undefined: the page renders at
 * its defaults, with no error.
 */
export const tasksSearch = searchValidator(
  Schema.Struct({
    tab: caught(Schema.Literals(TASKS_TABS)),
    whose: caught(Schema.Literals(WHOSE)),
    about: caught(uuidString),
    record: caught(uuidString),
    task: caught(uuidString),
    q: caught(Schema.String.check(Schema.isMaxLength(200))),
    norecord: caught(Schema.Boolean),
    assigned: caught(Schema.String.check(Schema.isMaxLength(100))),
    due: caught(Schema.String.check(Schema.isMaxLength(100))),
    by: caught(Schema.String.check(Schema.isMaxLength(100))),
    writeup: caught(Schema.Boolean),
    group: caught(Schema.Literals(TASK_GROUPS)),
    sort: caught(Schema.Literals(TASK_SORTS)),
    // A task's write-up, opened in the note window over the list.
    modal: caught(Schema.Literal('note')),
    id: caught(uuidString),
  }),
)

/**
 * `/join` and `/reset`: the raw token the link carries. None, a blank one or
 * one longer than the preview fns accept reads as `''`, which the page draws
 * as its invalid link rather than asking the server or hitting an error.
 */
export const tokenSearch = searchValidator(
  Schema.Struct({
    token: fallback(Schema.Trim.check(Schema.isMaxLength(200)), ''),
  }),
)

/** `/login`: where the reader came from (`reset=done`, `from=setup`). */
export const loginSearch = searchValidator(
  Schema.Struct({
    reset: Schema.optional(Schema.String),
    from: Schema.optional(Schema.String),
  }),
)
