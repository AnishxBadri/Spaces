import { eq, or, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { entity, entitySpace, link, note, suggestion } from '@spaces/db/schema'
import type {
  NotesFacet,
  NotesFilters,
  NotesHas,
  NotesVisible,
} from './notes-filter'

/**
 * The Notes page's filters and search as SQL over the bare `note` table,
 * which every caller selects unaliased. The rules mirror what a row prints:
 * `Unfiled` as its filed lane says it, `Action items` as its pending mark
 * counts them, so a chip's count is the rows it then shows.
 */

/** Filed directly under the record or space `id`. */
export function underSql(id: string): SQL {
  return sql`(exists (select 1 from ${link} where ${link.fromEntityId} = ${note.entityId} and ${link.relation} = 'tagged_in' and ${link.toEntityId} = ${id})
    or exists (select 1 from ${entitySpace} where ${entitySpace.entityId} = ${note.entityId} and ${entitySpace.spaceId} = ${id}))`
}

/**
 * Filed under nothing: no live record and no space, as the filed lane
 * reads it (a merged-away record is not a filing the row prints).
 */
export const unfiledSql: SQL = sql`(not exists (select 1 from ${link} join ${entity} on ${entity.id} = ${link.toEntityId} where ${link.fromEntityId} = ${note.entityId} and ${link.relation} = 'tagged_in' and ${entity.mergedIntoId} is null)
  and not exists (select 1 from ${entitySpace} where ${entitySpace.entityId} = ${note.entityId}))`

export function visibleSql(visible: NotesVisible): SQL {
  return visible === 'workspace'
    ? sql`${note.visibility} = 'shared'`
    : sql`${note.visibility} = 'private'`
}

/**
 * The reader's own person record: the one live person (not merged away, not
 * archived) whose emails hold the reader's sign-in email, ignoring case.
 * Null when no person does, or when more than one does, since then which
 * one is the reader is a guess. Uncorrelated, so read once per query.
 */
export function myPersonSql(viewer: {
  readonly id: string
}): SQL<string | null> {
  return sql<
    string | null
  >`(select (array_agg(p.id))[1] from entity p join "user" me on me.id = ${viewer.id}
    where p.kind = 'person' and p.merged_into_id is null and p.archived_at is null
      and exists (select 1 from jsonb_array_elements_text(case when jsonb_typeof(p.values -> 'emails') = 'array' then p.values -> 'emails' else '[]'::jsonb end) e(email)
        where lower(e.email) = lower(me.email))
    having count(*) = 1)`
}

/**
 * `Action items`: an open `task` suggestion that cites the note beside its
 * meeting, on a record not archived, as the row's pending mark counts
 * them. `Files`: its text mentions a file. `Mentions of me`: its text
 * mentions the reader's own person record, so none when they have none.
 */
export function hasSql(has: NotesHas, viewer: { readonly id: string }): SQL {
  if (has === 'mentions')
    return sql`exists (select 1 from ${link} where ${link.fromEntityId} = ${note.entityId} and ${link.relation} = 'mentions' and ${link.toEntityId} = ${myPersonSql(viewer)})`
  return has === 'items'
    ? sql`exists (select 1 from ${suggestion} where ${suggestion.kind} = 'task' and ${suggestion.status} = 'open'
        and ${suggestion.refs} @> array['note:' || ${note.entityId}::text]::text[]
        and exists (select 1 from unnest(${suggestion.refs}) r where r like 'interaction:%')
        and not exists (select 1 from entity ae where ae.id = ${suggestion.entityId} and ae.archived_at is not null))`
    : sql`exists (select 1 from ${link} join ${entity} on ${entity.id} = ${link.toEntityId} where ${link.fromEntityId} = ${note.entityId} and ${link.relation} = 'mentions' and ${entity.kind} = 'document' and ${entity.mergedIntoId} is null)`
}

/**
 * The filters that are on as conditions to AND, leaving out the facet
 * `except` names: a chip's count is read with every other facet on and its
 * own facet off, so it says what the list shows once it is pressed.
 */
export function notesFilterConditions(
  f: NotesFilters,
  viewer: { readonly id: string },
  except: NotesFacet | null = null,
): Array<SQL> {
  const out: Array<SQL> = []
  const any = (conditions: ReadonlyArray<SQL>) => {
    const joined = or(...conditions)
    if (joined !== undefined) out.push(joined)
  }
  if (except !== 'under')
    any([
      ...(f.under === null ? [] : [underSql(f.under)]),
      ...(f.unfiled ? [unfiledSql] : []),
    ])
  if (except !== 'by')
    any([
      ...(f.by === null ? [] : [eq(note.authorId, f.by)]),
      ...(f.mine ? [eq(note.authorId, viewer.id)] : []),
    ])
  if (except !== 'visible') any(f.visible.map(visibleSql))
  if (except !== 'has') any(f.has.map((h) => hasSql(h, viewer)))
  return out
}

/**
 * The search as a prefix query over `note.tsv` (the title and the text):
 * every word must be there, each read as the start of a word, so `gimb`
 * finds `gimbal` while it is still being typed. Only letters and digits
 * reach `to_tsquery`, so nothing typed can break its syntax; null when
 * nothing searchable was typed.
 */
export function notesSearchSql(q: string): SQL | null {
  const words = q.match(/[\p{L}\p{N}]+/gu) ?? []
  if (words.length === 0) return null
  const query = words.map((w) => `${w}:*`).join(' & ')
  return sql`${note.tsv} @@ to_tsquery('english', ${query})`
}
