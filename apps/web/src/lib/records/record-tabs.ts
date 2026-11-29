import { Schema } from 'effect'
import { modalSearchShape } from '#/lib/modal-search'
import { caught, searchValidator } from '#/lib/search-validator'
import { recordNotesCount } from '#/lib/notes/record-groups'
import type { NoteLanes } from '#/lib/notes/record-groups'
import { threadCount } from '#/lib/timeline/threads'

/**
 * A record body's static tabs: Overview · Notes · Interactions · Files ·
 * History. The relationship tabs (`relationTabDefs`) sit between
 * Interactions and Files. There is no Context tab: Ask's answer card
 * carries the sources.
 */
export const RECORD_TABS = [
  'overview',
  'notes',
  'interactions',
  'files',
  'history',
] as const
export type RecordTab = (typeof RECORD_TABS)[number]

/**
 * Any tab a record can open: a static one, or a relationship's id
 * (`relationTabId`). Only the page knows which relationships it has, so a
 * link's id is checked against them there (`openRecordTab`).
 */
export type RecordTabId = string

/** The tabs that carry a count: every one but Overview. */
export type CountedRecordTab = Exclude<RecordTab, 'overview'>

/** A record opens on Overview, every time: no tab is remembered per kind. */
export const DEFAULT_RECORD_TAB: RecordTab = 'overview'

/** Whether an id names one of the static tabs. */
export function isStaticRecordTab(id: string): id is RecordTab {
  return RECORD_TABS.some((t) => t === id)
}

/**
 * A relationship's tab id: its attribute's slug, or `rel:<slug>` when the
 * slug is a static tab's own word, which keeps the bare word.
 */
export function relationTabId(slug: string): RecordTabId {
  return isStaticRecordTab(slug) ? `rel:${slug}` : slug
}

/**
 * What `?tab=` holds: a static tab or a relationship id, slug-shaped. A
 * slug no relationship of this record has still decodes; the page opens
 * Overview for it.
 */
export const recordTabParam = Schema.String.check(
  Schema.isPattern(/^(rel:)?[a-z0-9_]{1,64}$/),
)

/** `recordTabParam` as a guard, for a link read outside the router. */
export const isRecordTabParam = Schema.is(recordTabParam)

/**
 * `?tab=` deep-links a tab; anything not slug-shaped reads as no tab.
 * `?modal=` opens a window over the record (`linkedRecordTab` picks the tab
 * behind it).
 */
export const recordSearch = searchValidator(
  Schema.Struct({
    tab: caught(recordTabParam),
    ...modalSearchShape,
  }),
)

/**
 * The tab a link asks for: its own, else Notes under a note's window, Files
 * under a file's and Interactions under any other.
 */
export function linkedRecordTab(search: {
  tab?: RecordTabId | undefined
  modal?: string | undefined
}): RecordTabId | undefined {
  if (search.tab !== undefined) return search.tab
  if (search.modal === undefined) return undefined
  if (search.modal === 'note') return 'notes'
  return search.modal === 'file' ? 'files' : 'interactions'
}

/**
 * The tab to show: the link's when it is a static tab or one of this
 * record's relationship tabs (`relations`, their ids), else Overview.
 */
export function openRecordTab(
  linked: RecordTabId | undefined,
  relations: ReadonlyArray<RecordTabId> = [],
): RecordTabId {
  if (linked === undefined) return DEFAULT_RECORD_TAB
  return isStaticRecordTab(linked) || relations.includes(linked)
    ? linked
    : DEFAULT_RECORD_TAB
}

type TimelineRow =
  | { type: 'interaction'; id: string; threadId: string | null }
  | { type: 'macro' | 'attrs' | 'ledger' }

/**
 * Each tab's count: what the tab lists, so an empty one reads 0. Notes
 * counts each note once, Interactions each thread once. Files leaves out
 * the folded `From email` band, which carries its own count.
 */
export function recordTabCounts({
  notes,
  timeline,
  documents,
}: {
  notes: NoteLanes<{ id: string }>
  timeline: ReadonlyArray<TimelineRow>
  documents: ReadonlyArray<{ readonly fromEmail: boolean }>
}): Record<CountedRecordTab, number> {
  const interactions = timeline.filter(
    (i): i is Extract<TimelineRow, { type: 'interaction' }> =>
      i.type === 'interaction',
  )
  return {
    notes: recordNotesCount(notes),
    interactions: threadCount(interactions),
    files: documents.filter((d) => !d.fromEmail).length,
    history: timeline.length - interactions.length,
  }
}
